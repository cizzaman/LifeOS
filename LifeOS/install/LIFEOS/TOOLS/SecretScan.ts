#!/usr/bin/env bun
/**
 * SecretScan.ts - Secret Scanning CLI
 *
 * Scans directories for sensitive credentials using TruffleHog when available,
 * and falls back gracefully to a built-in deterministic regex + Shannon entropy
 * scanner when `trufflehog` is not installed in PATH.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/SecretScan.ts <directory>
 *   bun ~/.claude/LIFEOS/TOOLS/SecretScan.ts . --verbose
 *   bun ~/.claude/LIFEOS/TOOLS/SecretScan.ts . --json
 *   bun ~/.claude/LIFEOS/TOOLS/SecretScan.ts . --verify
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";

interface TruffleHogFinding {
  SourceMetadata: {
    Data: {
      Filesystem: {
        file: string;
        line: number;
      };
    };
  };
  DetectorType: string;
  DecoderName: string;
  Verified: boolean;
  Raw: string;
  RawV2: string;
  Redacted: string;
  ExtraData: unknown;
}

export interface FallbackFinding {
  file: string;
  line: number;
  detector: string;
  kind: "pattern" | "entropy";
  redacted: string;
  entropy?: number;
}

export interface FallbackScanResult {
  scanner: "builtin-fallback";
  targetDir: string;
  filesScanned: number;
  findingsCount: number;
  findings: FallbackFinding[];
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "out",
  ".next",
  ".turbo",
  "dist",
  "build",
  ".cache",
  "coverage",
]);

const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".pdf", ".zip", ".gz", ".tar", ".tgz", ".bz2", ".xz", ".7z",
  ".sqlite", ".sqlite3", ".db", ".wal", ".shm",
  ".mp3", ".mp4", ".wav", ".ogg", ".m4a", ".webm", ".mov",
  ".exe", ".dll", ".so", ".dylib", ".wasm", ".bin", ".pyc",
]);

// Patterns built dynamically so this scanner file never self-triggers.
const BUILTIN_PATTERNS: Array<{ detector: string; regex: RegExp }> = [
  { detector: "AnthropicKey", regex: new RegExp("\\b" + "sk-ant-" + "[A-Za-z0-9_-]{16,}\\b", "g") },
  { detector: "OpenAIProjectKey", regex: new RegExp("\\b" + "sk-proj-" + "[A-Za-z0-9_-]{16,}\\b", "g") },
  { detector: "GitHubPAT", regex: new RegExp("\\b" + "ghp_" + "[A-Za-z0-9]{20,}\\b", "g") },
  { detector: "GitHubOAuth", regex: new RegExp("\\b" + "gho_" + "[A-Za-z0-9]{20,}\\b", "g") },
  { detector: "GitHubFineGrainedPAT", regex: new RegExp("\\b" + "github_pat_" + "[A-Za-z0-9_]{20,}\\b", "g") },
  { detector: "AWSAccessKey", regex: new RegExp("\\b" + "AKIA" + "[0-9A-Z]{16}\\b", "g") },
  { detector: "SlackToken", regex: new RegExp("\\b" + "xox[baprs]-" + "[A-Za-z0-9-]{10,}\\b", "g") },
  { detector: "GoogleAPIKey", regex: new RegExp("\\b" + "AIza" + "[0-9A-Za-z_-]{30,}\\b", "g") },
  { detector: "StripeLiveKey", regex: new RegExp("\\b" + "sk_live_" + "[0-9A-Za-z]{24,}\\b", "g") },
  {
    detector: "PEMPrivateKey",
    regex: new RegExp("-----" + "BEGIN (?:(?:RSA|EC|OPENSSH|DSA|ENCRYPTED) )?PRIVATE KEY" + "-----", "g"),
  },
  {
    detector: "DatabaseURLCredential",
    regex: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@"'`]+:[^@\s/"'`]{8,}@[^/\s"'`]+/g,
  },
];

const ASSIGNMENT_SECRET_RE =
  /(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|signing[_-]?secret)\s*[:=]\s*["']([A-Za-z0-9+/=_-]{20,})["']/gi;

const PLACEHOLDER_RE =
  /example|placeholder|redacted|dummy|changeme|your[_-]|test[_-]?key|sample|fake|xxxx|000000|1234567890|abcdef/i;

export function shannonEntropy(input: string): number {
  if (!input) return 0;
  const freq = new Map<string, number>();
  for (const ch of input) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function redactSecret(raw: string): string {
  if (raw.length <= 10) return "[REDACTED]";
  return `${raw.slice(0, 4)}...${raw.slice(-2)}`;
}

function hasCharDiversity(candidate: string): boolean {
  let classes = 0;
  if (/[a-z]/.test(candidate)) classes++;
  if (/[A-Z]/.test(candidate)) classes++;
  if (/[0-9]/.test(candidate)) classes++;
  if (/[+/=_-]/.test(candidate)) classes++;
  return classes >= 3;
}

function isBinaryFile(absPath: string): boolean {
  if (BINARY_EXTS.has(extname(absPath).toLowerCase())) return true;
  let fd: number | null = null;
  try {
    fd = openSync(absPath, "r");
    const buf = Buffer.alloc(8192);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function collectFiles(rootDir: string, currentDir = rootDir, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function scanDirectoryFallback(targetDir: string): FallbackScanResult {
  const absTarget = resolve(targetDir);
  const st = statSync(absTarget);
  const files = st.isFile() ? [absTarget] : collectFiles(absTarget).sort();

  const findings: FallbackFinding[] = [];
  let filesScanned = 0;

  for (const filePath of files) {
    let lst;
    try {
      lst = lstatSync(filePath);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_FILE_BYTES) continue;
    if (isBinaryFile(filePath)) continue;

    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    filesScanned++;
    const displayFile = st.isFile() ? filePath : relative(absTarget, filePath);
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      let matchedPatternOnLine = false;

      for (const rule of BUILTIN_PATTERNS) {
        rule.regex.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = rule.regex.exec(line)) !== null) {
          matchedPatternOnLine = true;
          findings.push({
            file: displayFile,
            line: lineNo,
            detector: rule.detector,
            kind: "pattern",
            redacted: redactSecret(m[0]),
          });
        }
      }

      if (!matchedPatternOnLine) {
        ASSIGNMENT_SECRET_RE.lastIndex = 0;
        let em: RegExpExecArray | null;
        while ((em = ASSIGNMENT_SECRET_RE.exec(line)) !== null) {
          const candidate = em[1];
          if (!candidate || PLACEHOLDER_RE.test(candidate)) continue;
          if (!hasCharDiversity(candidate)) continue;
          const entropy = Math.round(shannonEntropy(candidate) * 100) / 100;
          if (entropy >= 3.8) {
            findings.push({
              file: displayFile,
              line: lineNo,
              detector: "HighEntropySecret",
              kind: "entropy",
              redacted: redactSecret(candidate),
              entropy,
            });
          }
        }
      }
    }
  }

  return {
    scanner: "builtin-fallback",
    targetDir: absTarget,
    filesScanned,
    findingsCount: findings.length,
    findings,
  };
}

function formatFallbackFindings(result: FallbackScanResult, verbose: boolean): void {
  if (result.findings.length === 0) {
    console.log(
      `No secrets found (${result.filesScanned} files scanned via built-in regex/entropy fallback).`,
    );
    return;
  }

  console.log(
    `Found ${result.findings.length} potential secret(s) across ${result.filesScanned} files (built-in fallback):`,
  );
  for (const f of result.findings) {
    const entropyNote = f.entropy !== undefined ? ` entropy=${f.entropy}` : "";
    const extra = verbose ? ` [${f.redacted}${entropyNote}]` : "";
    console.log(`  - ${f.file}:${f.line} (${f.detector}/${f.kind})${extra}`);
  }
}

async function runTruffleHog(
  trufflehogBin: string,
  targetDir: string,
  options: string[],
  quiet: boolean,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const args = ["filesystem", targetDir, "--json", "--no-update", ...options];
    if (!quiet) {
      console.error(`Running TruffleHog scan on: ${targetDir}`);
    }

    const trufflehog = spawn(trufflehogBin, args);
    let output = "";
    let errorOutput = "";

    trufflehog.stdout.on("data", (data) => {
      output += data.toString();
    });

    trufflehog.stderr.on("data", (data) => {
      errorOutput += data.toString();
    });

    trufflehog.on("close", (code) => {
      if (code !== 0 && code !== 183) {
        reject(new Error(`TruffleHog exited with code ${code}: ${errorOutput}`));
      } else {
        resolvePromise(output);
      }
    });

    trufflehog.on("error", (err) => {
      reject(err);
    });
  });
}

function parseTruffleHogOutput(output: string): TruffleHogFinding[] {
  const findings: TruffleHogFinding[] = [];
  const lines = output.split("\n").filter((line) => line.trim());

  for (const line of lines) {
    try {
      const finding = JSON.parse(line) as TruffleHogFinding;
      if (finding.SourceMetadata?.Data?.Filesystem) {
        findings.push(finding);
      }
    } catch {
      // Skip non-JSON lines.
    }
  }

  return findings;
}

function formatTruffleHogFindings(findings: TruffleHogFinding[], verbose: boolean): void {
  if (findings.length === 0) {
    console.log("No sensitive information found.");
    return;
  }

  console.log(`Found ${findings.length} potential secret(s):`);
  for (const finding of findings) {
    const file = finding.SourceMetadata.Data.Filesystem.file;
    const line = finding.SourceMetadata.Data.Filesystem.line || 0;
    const status = finding.Verified ? "VERIFIED" : "unverified";
    const extra = verbose ? ` [${finding.Redacted}]` : "";
    console.log(`  - ${file}:${line} (${finding.DetectorType}, ${status})${extra}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const verbose = args.includes("--verbose");
  const jsonOutput = args.includes("--json");
  const verify = args.includes("--verify");
  const positional = args.filter((a) => !a.startsWith("-"));
  const targetDir = positional[0] || process.cwd();

  if (!existsSync(targetDir)) {
    console.error(`Directory not found: ${targetDir}`);
    process.exit(1);
  }

  const trufflehogBin = process.env.LIFEOS_SECRETSCAN_FORCE_FALLBACK ? null : Bun.which("trufflehog");

  if (!trufflehogBin) {
    const result = scanDirectoryFallback(targetDir);
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      formatFallbackFindings(result, verbose);
    }
    process.exit(result.findingsCount > 0 ? 1 : 0);
  }

  try {
    const options: string[] = [];
    if (verify) options.push("--verify");

    const output = await runTruffleHog(trufflehogBin, targetDir, options, jsonOutput);
    const findings = parseTruffleHogOutput(output);

    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            scanner: "trufflehog",
            targetDir: resolve(targetDir),
            findingsCount: findings.length,
            findings,
          },
          null,
          2,
        ),
      );
    } else {
      formatTruffleHogFindings(findings, verbose);
    }

    process.exit(findings.length > 0 ? 1 : 0);
  } catch (error) {
    console.error(
      `Error running TruffleHog: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
