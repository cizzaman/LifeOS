/**
 * Zero-Build Workshop Module Compiler, Static `CodeFindings` Escape Scanner,
 * and Signed Immutable Script Hashing (`F-126`).
 *
 * Security invariants:
 *   - Enforces `MAX_MODULE_BYTES` from `../workshop/limits.ts`.
 *   - Uses `new Bun.Transpiler({ loader: "ts" })` for syntax checking and TS->JS compilation.
 *   - Permits ONLY `"workshop"` and `"kit"` imports; all foreign imports are rejected.
 *   - Static `CodeFindings` scanner rejects sandbox escape, network, storage,
 *     dynamic code execution, and raw HTML injection vectors both before and
 *     after transpilation.
 *   - Signs immutable versioned script URLs with HMAC-SHA256 backed by `lib/crypto.ts`
 *     KeyRing (supports rotated previous keys via `timingSafeEqual`).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { loadKeyRing, sha256Hex, type KeyRing } from "./crypto";
import { MAX_MODULE_BYTES } from "../workshop/limits";

export const ALLOWED_WORKSHOP_IMPORTS = new Set<string>(["workshop", "kit"]);

export interface CodeFinding {
  rule: string;
  severity: "error";
  line: number;
  message: string;
}

export type WorkshopCompileResult =
  | {
      ok: true;
      compiledJs: string;
      contentSha256: string;
      imports: string[];
      findings: [];
      byteLength: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
      findings: CodeFinding[];
    };

interface EscapeRule {
  rule: string;
  regex: RegExp;
  message: string;
}

const ESCAPE_RULES: readonly EscapeRule[] = [
  {
    rule: "forbidden-webrtc",
    regex: /\b(?:webkit|moz)?RTCPeerConnection\b/,
    message: "RTCPeerConnection is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-iframe",
    regex: /<iframe\b/i,
    message: "Nested <iframe> markup is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-eval",
    regex: /\beval\s*\(/,
    message: "eval() is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-function-ctor",
    regex: /\bnew\s+Function\b|\bFunction\s*\(|\b(?:globalThis|window|self)\s*\.\s*Function\b/,
    message: "Dynamic Function constructor is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-document-scripts",
    regex: /\bdocument\s*\.\s*scripts\b/,
    message: "document.scripts access is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-storage",
    regex: /\b(?:localStorage|sessionStorage|indexedDB)\b/,
    message: "Browser storage APIs (localStorage, sessionStorage, indexedDB) are forbidden.",
  },
  {
    rule: "forbidden-fetch",
    regex: /(?<![.\w$])fetch\s*\(|\b(?:globalThis|window|self)\s*\.\s*fetch\b/,
    message: "Direct fetch() is forbidden; use ctx.fetchData() via the sandbox data bridge.",
  },
  {
    rule: "forbidden-xhr",
    regex: /\bXMLHttpRequest\b/,
    message: "XMLHttpRequest is forbidden; use ctx.fetchData().",
  },
  {
    rule: "forbidden-websocket",
    regex: /\bWebSocket\b/,
    message: "WebSocket is forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-parent-frame",
    regex: /\b(?:window|self|globalThis)\s*\.\s*(?:parent|top)\b/,
    message: "Direct window.parent / window.top access is forbidden.",
  },
  {
    rule: "forbidden-raw-html",
    regex: /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*\.\s*write\s*\(/,
    message: "Raw HTML injection APIs are forbidden; build DOM via kit.h() / kit.svg().",
  },
  {
    rule: "forbidden-dynamic-import",
    regex: /\bimport\s*\(|\brequire\s*\(/,
    message: "Dynamic import() and require() are forbidden in Workshop modules.",
  },
  {
    rule: "forbidden-network-api",
    regex: /\bnavigator\s*\.\s*sendBeacon\b|\bEventSource\b|\bSharedWorker\b|\bServiceWorker\b/,
    message: "Direct background network / worker APIs are forbidden in Workshop modules.",
  },
];

/**
 * Static `CodeFindings` scanner detecting sandbox escape vectors line-by-line.
 */
export function scanWorkshopCode(source: string): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    for (const rule of ESCAPE_RULES) {
      if (rule.regex.test(line)) {
        findings.push({
          rule: rule.rule,
          severity: "error",
          line: lineNo,
          message: rule.message,
        });
      }
    }
  }

  return findings;
}

const MULTILINE_IMPORT_RE =
  /^[ \t]*import\s+([\s\S]+?)\s+from\s+["'](workshop|kit)["']\s*;?[ \t]*$/gm;

function rewriteClauseToDestructure(clause: string, globalExpr: string): string {
  const collapsed = clause.replace(/\s+/g, " ").trim();
  // Namespace: * as kit
  const nsMatch = collapsed.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
  if (nsMatch) {
    return `const ${nsMatch[1]} = ${globalExpr};`;
  }
  // Named only: { a, b as c }
  if (collapsed.startsWith("{") && collapsed.endsWith("}")) {
    const inner = collapsed
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => item.replace(/\s+as\s+/g, ": "))
      .join(", ");
    return `const { ${inner} } = ${globalExpr};`;
  }
  // Default + named: kit, { h, tone }
  const comboMatch = collapsed.match(/^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/);
  if (comboMatch) {
    const defIdent = comboMatch[1]!;
    const inner = comboMatch[2]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => item.replace(/\s+as\s+/g, ": "))
      .join(", ");
    return `const ${defIdent} = ${globalExpr}; const { ${inner} } = ${globalExpr};`;
  }
  // Default only: kit
  if (/^[A-Za-z_$][\w$]*$/.test(collapsed)) {
    return `const ${collapsed} = ${globalExpr};`;
  }
  return `/* unsupported import syntax */`;
}

/**
 * Rewrites allowed `"workshop"` and `"kit"` static ES imports (single-line or
 * multi-line) to sandbox runtime global bindings while preserving exact line
 * numbers 1:1.
 */
function rewriteAllowedImportsPreservingLines(jsCode: string): string {
  return jsCode.replace(MULTILINE_IMPORT_RE, (fullMatch, clause: string, mod: string) => {
    const globalExpr =
      mod === "kit"
        ? "globalThis.__LIFEOS_WORKSHOP_KIT__"
        : "globalThis.__LIFEOS_WORKSHOP_SDK__";
    const newlineCount = (fullMatch.match(/\n/g) ?? []).length;
    return rewriteClauseToDestructure(clause, globalExpr) + "\n".repeat(newlineCount);
  });
}

function findImportLineNumber(source: string, specifier: string): number {
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`["']${escaped}["']`);
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) return i + 1;
  }
  return 1;
}

const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

/**
 * Zero-build TypeScript compilation + import allowlist + static escape scan.
 */
export function compileWorkshopModule(sourceTs: string): WorkshopCompileResult {
  if (typeof sourceTs !== "string" || !sourceTs.trim()) {
    return {
      ok: false,
      code: "empty_source",
      message: "Module source code must not be empty.",
      findings: [
        {
          rule: "empty-source",
          severity: "error",
          line: 1,
          message: "Module source code must not be empty.",
        },
      ],
    };
  }

  const byteLength = Buffer.byteLength(sourceTs, "utf-8");
  if (byteLength > MAX_MODULE_BYTES) {
    return {
      ok: false,
      code: "module_too_large",
      message: `Module source exceeds ${MAX_MODULE_BYTES} bytes (${byteLength} bytes).`,
      findings: [
        {
          rule: "max-module-bytes",
          severity: "error",
          line: 1,
          message: `Module source exceeds MAX_MODULE_BYTES (${MAX_MODULE_BYTES}).`,
        },
      ],
    };
  }

  const findings: CodeFinding[] = [];

  // 1. Static escape scan on original TS source
  findings.push(...scanWorkshopCode(sourceTs));

  // 2. Scan imports with Bun.Transpiler and enforce strict allowlist ("workshop", "kit")
  let scannedImports: Array<{ path: string; kind: string }> = [];
  try {
    scannedImports = tsTranspiler.scanImports(sourceTs);
  } catch (err) {
    findings.push({
      rule: "syntax-error",
      severity: "error",
      line: 1,
      message: err instanceof Error ? err.message : "TypeScript syntax error",
    });
    return {
      ok: false,
      code: "compile_failed",
      message: "Module failed TypeScript syntax check.",
      findings,
    };
  }

  const allowedImportsUsed: string[] = [];
  for (const imp of scannedImports) {
    if (!ALLOWED_WORKSHOP_IMPORTS.has(imp.path)) {
      findings.push({
        rule: "disallowed-import",
        severity: "error",
        line: findImportLineNumber(sourceTs, imp.path),
        message: `Disallowed import '${imp.path}'. Only "workshop" and "kit" imports are permitted.`,
      });
    } else if (!allowedImportsUsed.includes(imp.path)) {
      allowedImportsUsed.push(imp.path);
    }
  }

  // 3. Transform TS -> JS using Bun.Transpiler
  let transformedJs: string;
  try {
    transformedJs = tsTranspiler.transformSync(sourceTs);
  } catch (err) {
    findings.push({
      rule: "syntax-error",
      severity: "error",
      line: 1,
      message: err instanceof Error ? err.message : "TypeScript compilation failed",
    });
    return {
      ok: false,
      code: "compile_failed",
      message: "Module failed TypeScript compilation.",
      findings,
    };
  }

  // 4. Rewrite allowed imports and run second-pass escape check on compiled JS
  const compiledJs = rewriteAllowedImportsPreservingLines(transformedJs);
  const postFindings = scanWorkshopCode(compiledJs);
  for (const pf of postFindings) {
    if (!findings.some((f) => f.rule === pf.rule && f.line === pf.line)) {
      findings.push(pf);
    }
  }

  if (findings.length > 0) {
    return {
      ok: false,
      code: "code_findings_rejected",
      message: `Module rejected with ${findings.length} security/syntax finding(s).`,
      findings,
    };
  }

  const contentSha256 = sha256Hex(compiledJs);

  return {
    ok: true,
    compiledJs,
    contentSha256,
    imports: allowedImportsUsed,
    findings: [],
    byteLength,
  };
}

// ── Signed Immutable Script URL Helpers ──────────────────────────────────────

function computeScriptHmac(
  moduleSlug: string,
  version: number,
  contentSha256: string,
  key: Buffer,
): string {
  return createHmac("sha256", key)
    .update(`workshop-script-v1:${moduleSlug}:${version}:${contentSha256}`)
    .digest("hex");
}

export function signWorkshopScript(
  moduleSlug: string,
  version: number,
  contentSha256: string,
  opts?: { keyRing?: KeyRing; stateDir?: string },
): string {
  const ring = opts?.keyRing ?? loadKeyRing({ stateDir: opts?.stateDir });
  return computeScriptHmac(moduleSlug, version, contentSha256, ring.primary);
}

export function verifyWorkshopScriptSignature(
  moduleSlug: string,
  version: number,
  contentSha256: string,
  candidateSig: string,
  opts?: { keyRing?: KeyRing; stateDir?: string },
): boolean {
  if (typeof candidateSig !== "string" || !/^[0-9a-f]{64}$/i.test(candidateSig.trim())) {
    return false;
  }
  const candBuf = Buffer.from(candidateSig.trim().toLowerCase(), "hex");
  const ring = opts?.keyRing ?? loadKeyRing({ stateDir: opts?.stateDir });
  const keys = [ring.primary, ...ring.previous];

  for (const key of keys) {
    const expectedHex = computeScriptHmac(moduleSlug, version, contentSha256, key);
    const expectedBuf = Buffer.from(expectedHex, "hex");
    if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export function buildSignedScriptUrl(
  moduleSlug: string,
  version: number,
  contentSha256: string,
  opts?: { keyRing?: KeyRing; stateDir?: string },
): string {
  const sig = signWorkshopScript(moduleSlug, version, contentSha256, opts);
  return `/api/workshop/scripts/${encodeURIComponent(moduleSlug)}/${version}.js?sig=${sig}`;
}
