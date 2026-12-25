#!/usr/bin/env bun
/**
 * PublicRepoGuard.ts — deterministic leak & design guard for public LifeOS repos.
 *
 * Scans git-tracked files (or a filtered directory walk in non-git directories) for:
 *   1. Secret / credential tokens (Anthropic, OpenAI, GitHub, AWS, Slack, PEM keys)
 *   2. Optional local private blocklist (~/.config/LIFEOS/USER/CONFIG/repo-guard.json)
 *   3. Disallowed AI attribution markers
 *   4. Design-contract regressions in Observability/src/ (truncate, ellipsis, font-weight >= 600)
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/PublicRepoGuard.ts [--root <dir>] [--json]
 */

import { existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";

export type GuardCategory = "secret" | "private-pattern" | "ai-attribution" | "design-violation";

export interface GuardFinding {
  file: string;
  line: number;
  category: GuardCategory;
  rule: string;
  message: string;
}

export interface ScanOptions {
  /** Override path to optional local repo-guard.json; pass null to skip loading local private config. */
  privateConfigPath?: string | null;
  /** Force directory walk instead of git ls-files when false. */
  useGit?: boolean;
}

export interface ScanReport {
  rootDir: string;
  mode: "git" | "walk";
  filesScanned: number;
  privatePatternsLoaded: number;
  findings: GuardFinding[];
  ok: boolean;
}

interface PrivateGuardConfig {
  forbiddenPatterns: string[];
  allowPaths?: string[];
}

/** Files larger than this are skipped. Exported so scripts/publish-public.sh uses the same limit. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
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

/** Extensions skipped as binary. Exported so scripts/publish-public.sh lists the same files. */
export const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".pdf", ".zip", ".gz", ".tar", ".tgz", ".bz2", ".xz", ".7z",
  ".sqlite", ".sqlite3", ".db", ".wal", ".shm",
  ".mp3", ".mp4", ".wav", ".ogg", ".m4a", ".webm", ".mov",
  ".exe", ".dll", ".so", ".dylib", ".wasm", ".bin", ".pyc",
]);

// Secret patterns constructed dynamically so this file does not self-trigger.
const SECRET_RULES: Array<{ id: string; label: string; regex: RegExp }> = [
  {
    id: "anthropic-key",
    label: "Anthropic API key prefix",
    regex: new RegExp("\\b" + "sk-ant-" + "[A-Za-z0-9_-]{16,}\\b"),
  },
  {
    id: "openai-project-key",
    label: "OpenAI project key prefix",
    regex: new RegExp("\\b" + "sk-proj-" + "[A-Za-z0-9_-]{16,}\\b"),
  },
  {
    id: "github-pat",
    label: "GitHub personal access token",
    regex: new RegExp("\\b" + "ghp_" + "[A-Za-z0-9]{20,}\\b"),
  },
  {
    id: "github-oauth",
    label: "GitHub OAuth token",
    regex: new RegExp("\\b" + "gho_" + "[A-Za-z0-9]{20,}\\b"),
  },
  {
    id: "github-fine-grained-pat",
    label: "GitHub fine-grained PAT",
    regex: new RegExp("\\b" + "github_pat_" + "[A-Za-z0-9_]{20,}\\b"),
  },
  {
    id: "aws-access-key",
    label: "AWS Access Key ID",
    regex: new RegExp("\\b" + "AKIA" + "[0-9A-Z]{16}\\b"),
  },
  {
    id: "pem-private-key",
    label: "PEM private key block",
    regex: new RegExp("-----" + "BEGIN (?:(?:RSA|EC|OPENSSH|DSA|ENCRYPTED) )?PRIVATE KEY" + "-----"),
  },
  {
    id: "slack-token",
    label: "Slack token",
    regex: new RegExp("\\b" + "xox[baprs]-" + "[A-Za-z0-9-]{10,}\\b"),
  },
];

const AI_ATTRIBUTION_RULES: Array<{ id: string; label: string; regex: RegExp }> = [
  {
    id: "co-authored-claude",
    label: "AI Co-Authored-By attribution",
    regex: new RegExp("Co-Authored-By" + ":\\s*Claude", "i"),
  },
  {
    id: "generated-with-claude",
    label: "AI Generated-with attribution",
    regex: new RegExp("Generated\\s+with" + "\\s+Claude", "i"),
  },
];

const DEFAULT_PRIVATE_GUARD_PATH = join(
  process.env.HOME ?? homedir(),
  ".config",
  "LIFEOS",
  "USER",
  "CONFIG",
  "repo-guard.json",
);

function normalizeRel(p: string): string {
  return p.split(sep).join("/");
}

export function isBinaryFile(absPath: string): boolean {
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

function tryGitTrackedFiles(rootDir: string): string[] | null {
  try {
    const top = Bun.spawnSync(["git", "-C", rootDir, "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (top.exitCode !== 0) return null;
    const topDir = new TextDecoder().decode(top.stdout).trim();
    if (!topDir || realpathSync(topDir) !== realpathSync(rootDir)) return null;

    const ls = Bun.spawnSync(["git", "-C", rootDir, "ls-files", "-z"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (ls.exitCode !== 0) return null;
    const raw = new TextDecoder().decode(ls.stdout);
    return raw.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

function walkDirectory(rootDir: string, currentDir = rootDir, out: string[] = []): string[] {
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
      walkDirectory(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(normalizeRel(relative(rootDir, full)));
    }
  }
  return out;
}

function loadPrivateGuardConfig(configPath: string | null): PrivateGuardConfig | null {
  if (!configPath || !existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const rawPatterns = Array.isArray(parsed.forbiddenPatterns) ? parsed.forbiddenPatterns : [];
    const forbiddenPatterns = rawPatterns
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter(Boolean);
    const allowPaths = Array.isArray(parsed.allowPaths)
      ? parsed.allowPaths.map((p) => (typeof p === "string" ? p.trim() : "")).filter(Boolean)
      : [];
    return { forbiddenPatterns, allowPaths };
  } catch {
    return null;
  }
}

function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "i");
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(escaped, "i");
  }
}

function isAllowedByPath(relPath: string, allowPaths: string[]): boolean {
  const norm = normalizeRel(relPath);
  for (const rule of allowPaths) {
    const normRule = normalizeRel(rule);
    if (norm === normRule) return true;
    if (normRule.endsWith("/") && norm.startsWith(normRule)) return true;
    if (normRule.includes("*")) {
      const reStr = "^" + normRule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
      if (new RegExp(reStr).test(norm)) return true;
    }
  }
  return false;
}

/**
 * Loads the optional private blocklist the same way scanRepo does, for tests that check
 * single files. Returns null when the file is missing or invalid (for example in CI).
 */
export function loadPrivatePatterns(
  configPath: string | null = process.env.LIFEOS_REPO_GUARD_CONFIG ?? DEFAULT_PRIVATE_GUARD_PATH,
): { patterns: RegExp[]; isAllowed: (relPath: string) => boolean } | null {
  const cfg = loadPrivateGuardConfig(configPath);
  if (!cfg) return null;
  const allowPaths = cfg.allowPaths ?? [];
  return {
    patterns: cfg.forbiddenPatterns.map(compilePattern),
    isAllowed: (relPath) => isAllowedByPath(relPath, allowPaths),
  };
}

function isObservabilityProductFile(relPath: string): boolean {
  const norm = normalizeRel(relPath);
  if (!/(?:^|\/)Observability\/src\//.test(norm)) return false;
  if (/(?:^|\/)globals\.css$/.test(norm)) return false;
  if (/\.(?:test|spec)\.[jt]sx?$/.test(norm)) return false;
  if (/\.d\.ts$/.test(norm)) return false;
  return /\.(?:tsx?|jsx?|css)$/.test(norm);
}

function lineHasTailwindTruncate(line: string): boolean {
  if (!/\btruncate\b/.test(line)) return false;
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return false;
  const strMatches = line.matchAll(
    /(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)/g,
  );
  for (const m of strMatches) {
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    const staticText = raw.replace(/\$\{[^}]*\}/g, " ");
    if (/(?:^|\s)truncate(?:\s|$)/.test(staticText)) {
      if (/\b(?:className|class|cn|clsx|cva)\b|CLASS|text-|flex|min-w-|max-w-|px-|py-|mono|label-caps|shrink-/.test(line)) {
        return true;
      }
    }
  }
  return false;
}

function scanDesignLine(
  line: string,
  ext: string,
  relPath: string,
  lineNo: number,
  findings: GuardFinding[],
): void {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) return;

  if (/text-overflow\s*:\s*ellipsis\b/i.test(line) || /textOverflow\s*:\s*["']ellipsis["']/.test(line)) {
    findings.push({
      file: relPath,
      line: lineNo,
      category: "design-violation",
      rule: "no-ellipsis",
      message: "Disallowed text-overflow: ellipsis in Observability/src/ (wrap text instead)",
    });
  }

  if (ext === ".css") {
    const isFontFaceRange = /@font-face/i.test(line) || /font-weight\s*:\s*\d+\s+\d+/i.test(line);
    if (!isFontFaceRange && /font-weight\s*:\s*(?:600|700|800|900|bold)\b/i.test(line)) {
      findings.push({
        file: relPath,
        line: lineNo,
        category: "design-violation",
        rule: "no-heavy-font-weight",
        message: "Disallowed font-weight >= 600/bold in CSS (only 400 and 500 allowed)",
      });
    }
    if (/(?:^|[\s,{])\.truncate\b/.test(line)) {
      findings.push({
        file: relPath,
        line: lineNo,
        category: "design-violation",
        rule: "no-truncate",
        message: "Disallowed .truncate class in CSS (wrap text instead)",
      });
    }
    return;
  }

  if (lineHasTailwindTruncate(line)) {
    findings.push({
      file: relPath,
      line: lineNo,
      category: "design-violation",
      rule: "no-truncate",
      message: "Disallowed Tailwind 'truncate' class in Observability/src/ (use break-words min-w-0)",
    });
  }

  if (
    /\bfont-(?:semibold|bold|extrabold|black)\b/.test(line) ||
    /font-weight\s*:\s*(?:600|700|800|900|bold)\b/i.test(line) ||
    /fontWeight\s*:\s*(?:600|700|800|900|["'](?:600|700|800|900|bold)["'])/.test(line)
  ) {
    findings.push({
      file: relPath,
      line: lineNo,
      category: "design-violation",
      rule: "no-heavy-font-weight",
      message: "Disallowed font weight >= 600 / semibold / bold in Observability/src/ (only 400 and 500 allowed)",
    });
  }
}

export function scanRepo(rootDir: string, opts?: ScanOptions): ScanReport {
  const absRoot = resolve(rootDir);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;

  const gitFiles = opts?.useGit === false ? null : tryGitTrackedFiles(absRoot);
  const mode: "git" | "walk" = gitFiles !== null ? "git" : "walk";
  const relFiles = (gitFiles ?? walkDirectory(absRoot)).sort();

  const privateCfgPath =
    opts?.privateConfigPath === undefined
      ? (process.env.LIFEOS_REPO_GUARD_CONFIG ?? DEFAULT_PRIVATE_GUARD_PATH)
      : opts.privateConfigPath;
  const privateCfg = loadPrivateGuardConfig(privateCfgPath);
  const compiledPrivate = (privateCfg?.forbiddenPatterns ?? []).map((p, idx) => ({
    id: `private-pattern-${idx + 1}`,
    regex: compilePattern(p),
  }));
  const privateAllowPaths = privateCfg?.allowPaths ?? [];

  const findings: GuardFinding[] = [];
  let filesScanned = 0;

  for (const rawRel of relFiles) {
    const relPath = normalizeRel(rawRel);
    const absPath = resolve(absRoot, relPath);
    if (!existsSync(absPath)) continue;

    let lstat;
    try {
      lstat = lstatSync(absPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_FILE_BYTES) continue;

    // Ensure resolved path remains inside rootDir.
    try {
      const realFile = realpathSync(absPath);
      if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) continue;
    } catch {
      continue;
    }

    if (isBinaryFile(absPath)) continue;

    let content: string;
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    filesScanned++;
    const lines = content.split(/\r?\n/);
    const checkDesign = isObservabilityProductFile(relPath);
    const fileExt = extname(relPath).toLowerCase();
    const checkPrivate = compiledPrivate.length > 0 && !isAllowedByPath(relPath, privateAllowPaths);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      for (const rule of SECRET_RULES) {
        if (rule.regex.test(line)) {
          findings.push({
            file: relPath,
            line: lineNo,
            category: "secret",
            rule: rule.id,
            message: `Detected ${rule.label}`,
          });
        }
      }

      for (const rule of AI_ATTRIBUTION_RULES) {
        if (rule.regex.test(line)) {
          findings.push({
            file: relPath,
            line: lineNo,
            category: "ai-attribution",
            rule: rule.id,
            message: `Detected ${rule.label}`,
          });
        }
      }

      if (checkPrivate) {
        for (const priv of compiledPrivate) {
          if (priv.regex.test(line)) {
            findings.push({
              file: relPath,
              line: lineNo,
              category: "private-pattern",
              rule: priv.id,
              message: `Matched local private blocklist rule (${priv.id})`,
            });
          }
        }
      }

      if (checkDesign) {
        scanDesignLine(line, fileExt, relPath, lineNo, findings);
      }
    }
  }

  return {
    rootDir: absRoot,
    mode,
    filesScanned,
    privatePatternsLoaded: compiledPrivate.length,
    findings,
    ok: findings.length === 0,
  };
}

function defaultRootDir(): string {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (top.exitCode === 0) {
    const dir = new TextDecoder().decode(top.stdout).trim();
    if (dir && existsSync(dir)) return dir;
  }
  return process.cwd();
}

function parseRootFlag(args: string[]): string {
  const idx = args.indexOf("--root");
  if (idx !== -1 && idx + 1 < args.length) return resolve(args[idx + 1]);
  return defaultRootDir();
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const rootDir = parseRootFlag(args);
  const report = scanRepo(rootDir);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `PublicRepoGuard OK: scanned ${report.filesScanned} files (${report.mode}), 0 findings.`,
    );
  } else {
    console.error(
      `PublicRepoGuard FAILED: ${report.findings.length} finding(s) across ${report.filesScanned} files:`,
    );
    for (const f of report.findings) {
      console.error(`  [${f.category}] ${f.file}:${f.line} (${f.rule}) — ${f.message}`);
    }
  }

  process.exit(report.ok ? 0 : 1);
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main();
}
