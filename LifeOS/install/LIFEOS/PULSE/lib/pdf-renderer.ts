/**
 * Optional network-isolated headless Chromium PDF renderer (`F-057`, `F-112`).
 *
 * Security invariants:
 *   - Opt-in behind `[modules].export_pdf` and auto-detected local Chromium binary;
 *     returns HTTP 501 (`pdf_unavailable`) cleanly when unavailable or disabled.
 *   - Inlines ONLY approved local CSS, font, and image assets from explicit asset
 *     roots as `data:` URIs. External URLs and symlink/path escapes are stripped.
 *   - Stamps a unique per-render cryptographic CSP `nonce` with `default-src 'none'`
 *     and `connect-src 'none'`.
 *   - Launches Chromium with `--headless=new --disable-gpu --no-sandbox
 *     --host-resolver-rules=MAP * ~NOTFOUND` so zero outbound network calls can occur.
 *   - Enforces a 2-slot in-process concurrency semaphore and hard 20s timeout (503).
 *   - Blocks `POST /api/export/pdf` in server-enforced read-only mode (403).
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { isReadOnly } from "./read-only";
import { errorResponse, readJsonBodyWithLimit } from "./security-headers";

export const PDF_MAX_CONCURRENT_SLOTS = 2;
export const PDF_DEFAULT_TIMEOUT_MS = 20_000;
export const PDF_DEFAULT_QUEUE_WAIT_MS = 2_000;
export const PDF_MAX_REQUEST_BODY_BYTES = 512 * 1024;

const CHROMIUM_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
] as const;

const DARWIN_CHROME_PATH =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const ALLOWED_ASSET_MIMES: Record<string, string> = {
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

const ALLOWED_IMAGE_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg"]);
const ALLOWED_CSS_URL_EXTS = new Set([".woff2", ".woff", ".svg", ".png", ".jpg", ".jpeg"]);
const EXTERNAL_URL_RE = /^(?:https?:|ftp:|file:|javascript:|vbscript:|\/\/)/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|svg\+xml|webp);base64,[A-Za-z0-9+/=\s]+$/i;

export class PdfRenderError extends Error {
  readonly code: string;
  readonly status: number;
  readonly extra?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status = 500,
    extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PdfRenderError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export interface PdfAvailabilityOptions {
  /** Module gate (`config.modules.export_pdf`). False disables PDF rendering. */
  enabled?: boolean;
  /** Explicit binary override for tests or custom installs. Pass `null` to force unavailable. */
  chromiumBin?: string | null;
  /** Environment override for hermetic testing. */
  env?: Record<string, string | undefined>;
}

export interface ChromiumExecContext {
  binary: string;
  args: string[];
  inputHtmlPath: string;
  outputPdfPath: string;
  html: string;
  nonce: string;
  csp: string;
  timeoutMs: number;
}

export type ChromiumRunner = (ctx: ChromiumExecContext) => Promise<Uint8Array>;

export interface PdfRenderOptions extends PdfAvailabilityOptions {
  /** Local directories allowed for CSS/font/image inlining. */
  assetRoots?: string[];
  /** Hard execution timeout in milliseconds (default 20_000). */
  timeoutMs?: number;
  /** Max time to wait for a semaphore slot before returning 503 (default 2_000). */
  queueWaitMs?: number;
  /** Optional isolated semaphore instance (defaults to shared 2-slot limiter). */
  limiter?: PdfSlotLimiter;
  /** Injectable Chromium execution runner for hermetic tests. */
  runner?: ChromiumRunner;
  /** Optional temp base directory (defaults to ~/.cache/lifeos-pdf-tmp). */
  tempBaseDir?: string;
}

export interface InlineAssetsResult {
  html: string;
  nonce: string;
  csp: string;
  inlinedAssets: string[];
  strippedExternalUrls: string[];
}

export interface ExportPdfRequestPayload {
  title?: string;
  subtitle?: string;
  filename?: string;
  orientation?: "portrait" | "landscape";
  html?: string;
  columns?: string[];
  rows?: Array<Array<string | number | boolean | null | undefined>>;
  sections?: Array<{ heading: string; body: string }>;
}

export interface HandleExportPdfOptions extends PdfRenderOptions {
  /** Explicit read-only override in addition to global `isReadOnly()`. */
  readOnly?: boolean;
  /** Fallback hint returned in 501 responses. */
  fallback?: string;
}

/**
 * In-process bounded concurrency semaphore (default 2 slots) for headless Chromium.
 */
export class PdfSlotLimiter {
  private readonly maxSlots: number;
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(maxSlots = PDF_MAX_CONCURRENT_SLOTS) {
    this.maxSlots = Math.max(1, Math.floor(maxSlots));
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  get capacity(): number {
    return this.maxSlots;
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.createReleaser());
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }

  acquire(waitMs = PDF_DEFAULT_QUEUE_WAIT_MS): Promise<() => void> {
    if (this.active < this.maxSlots) {
      this.active++;
      return Promise.resolve(this.createReleaser());
    }

    const boundedWait = Math.max(1, Math.floor(waitMs));
    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const waiter = {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          rejectPromise(
            new PdfRenderError(
              "pdf_busy",
              `All ${this.maxSlots} PDF render slots are busy. Try again shortly.`,
              503,
              { slots: this.maxSlots, waitedMs: boundedWait },
            ),
          );
        }, boundedWait),
      };
      this.waiters.push(waiter);
    });
  }
}

export const defaultPdfSlotLimiter = new PdfSlotLimiter(PDF_MAX_CONCURRENT_SLOTS);

function isUsableBinary(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    const st = lstatSync(realpathSync(candidate));
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Auto-detect a local Chromium/Chrome binary from `LIFEOS_CHROMIUM_BIN` or PATH.
 */
export function detectChromiumBinary(opts?: PdfAvailabilityOptions): string | null {
  if (opts?.enabled === false) return null;

  if (opts?.chromiumBin !== undefined) {
    if (!opts.chromiumBin || !opts.chromiumBin.trim()) return null;
    const explicit = opts.chromiumBin.trim();
    return isUsableBinary(explicit) ? explicit : null;
  }

  const env = opts?.env ?? process.env;
  const envBin = (env.LIFEOS_CHROMIUM_BIN ?? "").trim();
  if (envBin) {
    const lower = envBin.toLowerCase();
    if (lower === "none" || lower === "false" || lower === "0" || lower === "disabled") {
      return null;
    }
    return isUsableBinary(envBin) ? envBin : null;
  }

  for (const name of CHROMIUM_CANDIDATES) {
    const found = Bun.which(name);
    if (found && isUsableBinary(found)) return found;
  }

  if (process.platform === "darwin" && isUsableBinary(DARWIN_CHROME_PATH)) {
    return DARWIN_CHROME_PATH;
  }

  return null;
}

export function isPdfRendererAvailable(opts?: PdfAvailabilityOptions): boolean {
  if (opts?.enabled === false) return false;
  return detectChromiumBinary(opts) !== null;
}

/**
 * Generate a fresh cryptographic nonce for a single PDF render pass.
 */
export function generateRenderNonce(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * Strict per-render Content-Security-Policy blocking every network origin.
 */
export function buildPdfCsp(nonce: string): string {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "img-src data:",
    "font-src data:",
    `style-src 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
}

/**
 * Build Chromium headless print arguments with strict network isolation.
 */
export function buildChromiumArgs(inputHtmlPath: string, outputPdfPath: string): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--metrics-recording-only",
    "--no-first-run",
    "--safebrowsing-disable-auto-update",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--print-to-pdf-no-header",
    `--print-to-pdf=${outputPdfPath}`,
    `file://${inputHtmlPath}`,
  ];
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function defaultAssetRoots(): string[] {
  const pulseDir = resolve(import.meta.dir, "..");
  return [
    join(pulseDir, "Observability", "out"),
    join(pulseDir, "Observability", "public"),
    join(pulseDir, "Observability", "src", "styles"),
  ].filter((dir) => existsSync(dir));
}

function isInsideAnyRoot(realFile: string, realRoots: string[]): boolean {
  for (const root of realRoots) {
    if (realFile === root || realFile.startsWith(root + sep)) {
      return true;
    }
  }
  return false;
}

function resolveLocalAsset(
  rawRef: string,
  allowedExts: ReadonlySet<string>,
  realRoots: string[],
  baseDir?: string,
): string | null {
  const decoded = rawRef
    .replace(/&amp;/g, "&")
    .trim()
    .split(/[?#]/, 1)[0]
    ?.trim();

  if (!decoded || decoded.includes("\0")) return null;
  if (EXTERNAL_URL_RE.test(decoded)) return null;

  let cleanPath: string;
  try {
    cleanPath = decodeURIComponent(decoded);
  } catch {
    return null;
  }

  if (cleanPath.includes("\0") || cleanPath.includes("\\")) return null;
  const segments = cleanPath.split("/");
  if (segments.some((s) => s === "..")) return null;

  const candidates: string[] = [];
  if (cleanPath.startsWith("/")) {
    const rel = cleanPath.replace(/^\/+/, "");
    for (const root of realRoots) {
      candidates.push(resolve(root, rel));
    }
  } else {
    if (baseDir) {
      candidates.push(resolve(baseDir, cleanPath));
    }
    for (const root of realRoots) {
      candidates.push(resolve(root, cleanPath));
    }
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let realTarget: string;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isInsideAnyRoot(realTarget, realRoots)) continue;
    try {
      if (!lstatSync(realTarget).isFile()) continue;
    } catch {
      continue;
    }
    const ext = extname(realTarget).toLowerCase();
    if (!allowedExts.has(ext) || !ALLOWED_ASSET_MIMES[ext]) continue;
    return realTarget;
  }

  return null;
}

function fileToDataUri(absPath: string): string {
  const ext = extname(absPath).toLowerCase();
  const mime = ALLOWED_ASSET_MIMES[ext] ?? "application/octet-stream";
  const b64 = readFileSync(absPath).toString("base64");
  return `data:${mime};base64,${b64}`;
}

function parseHtmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tag)) !== null) {
    const name = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = val;
  }
  return attrs;
}

function inlineCssUrls(
  css: string,
  cssDir: string | undefined,
  realRoots: string[],
  inlinedAssets: Set<string>,
  strippedExternalUrls: Set<string>,
): string {
  // Strip any `@import` rules pointing to external or unverified URLs first.
  const withoutImports = css.replace(/@import\s+[^;]+;/gi, (rule) => {
    const urlMatch = rule.match(/url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["']/i);
    const ref = urlMatch?.[1] ?? urlMatch?.[2] ?? "";
    if (ref && EXTERNAL_URL_RE.test(ref.trim())) {
      strippedExternalUrls.add(ref.trim());
    }
    return "";
  });

  return withoutImports.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (full, _q, rawRef: string) => {
    const trimmed = rawRef.trim();
    if (!trimmed || trimmed.startsWith("#")) return full;
    if (trimmed.toLowerCase().startsWith("data:")) {
      // Allow only safe font/image data URIs
      if (/^data:(?:font\/woff2?|image\/(?:png|jpeg|svg\+xml|webp));base64,/i.test(trimmed)) {
        return full;
      }
      return 'url("")';
    }
    if (EXTERNAL_URL_RE.test(trimmed)) {
      strippedExternalUrls.add(trimmed);
      return 'url("")';
    }

    const resolved = resolveLocalAsset(trimmed, ALLOWED_CSS_URL_EXTS, realRoots, cssDir);
    if (!resolved) {
      return 'url("")';
    }
    inlinedAssets.add(resolved);
    return `url("${fileToDataUri(resolved)}")`;
  });
}

function escapeStyleBody(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

/**
 * Inline approved local CSS/font/image assets into `data:` URIs, strip all
 * external references and active embeds, and inject a strict per-render CSP nonce.
 */
export function inlineLocalAssets(
  rawHtml: string,
  opts?: { assetRoots?: string[]; nonce?: string },
): InlineAssetsResult {
  const nonce = opts?.nonce ?? generateRenderNonce();
  const csp = buildPdfCsp(nonce);
  const roots = (opts?.assetRoots ?? defaultAssetRoots())
    .filter((r) => existsSync(r))
    .map((r) => realpathSync(resolve(r)));

  const inlinedAssets = new Set<string>();
  const strippedExternalUrls = new Set<string>();

  let html = rawHtml;

  // 1. Strip dangerous active embeds, meta refreshes, pre-existing CSPs, and scripts.
  html = html.replace(/<script\b[\s\S]*?<\/script>/gi, (tag) => {
    const attrs = parseHtmlAttributes(tag);
    if (attrs.src && EXTERNAL_URL_RE.test(attrs.src.trim())) {
      strippedExternalUrls.add(attrs.src.trim());
    }
    return "";
  });
  html = html.replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "");
  html = html.replace(/<object\b[\s\S]*?<\/object>/gi, "");
  html = html.replace(/<embed\b[^>]*>/gi, "");
  html = html.replace(/<base\b[^>]*>/gi, "");
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?(?:content-security-policy|refresh)["']?[^>]*>/gi, "");

  // 2. Rewrite <link> tags: inline approved local CSS stylesheets with nonce, strip everything else.
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const attrs = parseHtmlAttributes(tag);
    const rel = (attrs.rel ?? "").toLowerCase();
    const href = (attrs.href ?? "").trim();

    if (href && EXTERNAL_URL_RE.test(href)) {
      strippedExternalUrls.add(href);
      return "";
    }
    if (rel !== "stylesheet") {
      return "";
    }

    const cssPath = resolveLocalAsset(href, new Set([".css"]), roots);
    if (!cssPath) {
      return "";
    }
    inlinedAssets.add(cssPath);
    const rawCss = readFileSync(cssPath, "utf8");
    const rewrittenCss = inlineCssUrls(
      rawCss,
      dirname(cssPath),
      roots,
      inlinedAssets,
      strippedExternalUrls,
    );
    const safeMedia =
      attrs.media && /^[a-z0-9\s,()\-:]+$/i.test(attrs.media)
        ? ` media="${escapeHtml(attrs.media)}"`
        : "";
    return `<style nonce="${nonce}"${safeMedia}>${escapeStyleBody(rewrittenCss)}</style>`;
  });

  // 3. Stamp per-render nonce on existing <style> blocks and scrub any CSS URLs inside them.
  html = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_full, rawAttrs: string, body: string) => {
    const attrs = parseHtmlAttributes(`<style ${rawAttrs}>`);
    const safeMedia =
      attrs.media && /^[a-z0-9\s,()\-:]+$/i.test(attrs.media)
        ? ` media="${escapeHtml(attrs.media)}"`
        : "";
    const rewrittenCss = inlineCssUrls(
      body,
      undefined,
      roots,
      inlinedAssets,
      strippedExternalUrls,
    );
    return `<style nonce="${nonce}"${safeMedia}>${escapeStyleBody(rewrittenCss)}</style>`;
  });

  // 4. Inline approved local <img src="..."> and neuter external image URLs.
  html = html.replace(/(<img\b[^>]*\bsrc=)(["'])([^"']*)\2/gi, (_full, prefix: string, quote: string, src: string) => {
    const trimmed = src.trim();
    if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
      return `${prefix}${quote}${trimmed}${quote}`;
    }
    if (EXTERNAL_URL_RE.test(trimmed)) {
      strippedExternalUrls.add(trimmed);
      return `${prefix}${quote}${quote}`;
    }
    const imgPath = resolveLocalAsset(trimmed, ALLOWED_IMAGE_EXTS, roots);
    if (!imgPath) {
      return `${prefix}${quote}${quote}`;
    }
    inlinedAssets.add(imgPath);
    return `${prefix}${quote}${fileToDataUri(imgPath)}${quote}`;
  });

  // 5. Inject strict CSP meta tag at the start of <head>.
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`;
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (headTag) => `${headTag}\n${cspMeta}`);
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (htmlTag) => `${htmlTag}\n<head>${cspMeta}</head>`);
  } else {
    html = `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${html}</body></html>`;
  }

  return {
    html,
    nonce,
    csp,
    inlinedAssets: Array.from(inlinedAssets).sort(),
    strippedExternalUrls: Array.from(strippedExternalUrls).sort(),
  };
}

async function runChromiumSubprocess(ctx: ChromiumExecContext): Promise<Uint8Array> {
  const proc = Bun.spawn([ctx.binary, ...ctx.args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dirname(ctx.inputHtmlPath),
      LANG: "C.UTF-8",
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore already exited process
    }
  }, ctx.timeoutMs);

  try {
    const exitCode = await proc.exited;
    if (timedOut) {
      throw new PdfRenderError(
        "pdf_timeout",
        `PDF render timed out after ${ctx.timeoutMs}ms`,
        503,
        { timeoutMs: ctx.timeoutMs },
      );
    }
    if (exitCode !== 0 || !existsSync(ctx.outputPdfPath)) {
      throw new PdfRenderError(
        "pdf_render_failed",
        `Headless Chromium failed to generate PDF (exit ${exitCode})`,
        500,
      );
    }
    const bytes = new Uint8Array(readFileSync(ctx.outputPdfPath));
    if (
      bytes.length < 5 ||
      bytes[0] !== 0x25 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x44 ||
      bytes[3] !== 0x46 ||
      bytes[4] !== 0x2d
    ) {
      throw new PdfRenderError(
        "pdf_invalid_output",
        "Chromium output did not contain a valid PDF header",
        500,
      );
    }
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Render an HTML document to PDF bytes through network-isolated headless Chromium
 * behind the 2-slot semaphore and hard 20s timeout.
 */
export async function renderHtmlToPdf(
  rawHtml: string,
  opts?: PdfRenderOptions,
): Promise<{ bytes: Uint8Array; nonce: string; csp: string; inlinedAssets: string[] }> {
  if (opts?.enabled === false) {
    throw new PdfRenderError(
      "pdf_unavailable",
      "PDF export module is disabled ([modules].export_pdf = false).",
      501,
    );
  }

  const binary = opts?.runner
    ? (opts.chromiumBin ?? "/usr/bin/chromium-mock")
    : detectChromiumBinary(opts);

  if (!binary) {
    throw new PdfRenderError(
      "pdf_unavailable",
      "No local Chromium or Chrome binary was detected for PDF export.",
      501,
    );
  }

  const timeoutMs = Math.max(10, Math.floor(opts?.timeoutMs ?? PDF_DEFAULT_TIMEOUT_MS));
  const queueWaitMs = Math.max(1, Math.floor(opts?.queueWaitMs ?? PDF_DEFAULT_QUEUE_WAIT_MS));
  const limiter = opts?.limiter ?? defaultPdfSlotLimiter;

  const release = await limiter.acquire(queueWaitMs);
  const baseTmp = opts?.tempBaseDir ?? join(homedir(), ".cache", "lifeos-pdf-tmp");
  const workDir = join(baseTmp, `render-${Date.now()}-${randomBytes(6).toString("hex")}`);

  try {
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const inlined = inlineLocalAssets(rawHtml, { assetRoots: opts?.assetRoots });
    const inputHtmlPath = join(workDir, "document.html");
    const outputPdfPath = join(workDir, "output.pdf");
    writeFileSync(inputHtmlPath, inlined.html, { encoding: "utf8", mode: 0o600 });

    const args = buildChromiumArgs(inputHtmlPath, outputPdfPath);
    const ctx: ChromiumExecContext = {
      binary,
      args,
      inputHtmlPath,
      outputPdfPath,
      html: inlined.html,
      nonce: inlined.nonce,
      csp: inlined.csp,
      timeoutMs,
    };

    const runner = opts?.runner ?? runChromiumSubprocess;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new PdfRenderError(
            "pdf_timeout",
            `PDF render timed out after ${timeoutMs}ms`,
            503,
            { timeoutMs },
          ),
        );
      }, timeoutMs);
    });

    let bytes: Uint8Array;
    try {
      bytes = await Promise.race([runner(ctx), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    return {
      bytes,
      nonce: inlined.nonce,
      csp: inlined.csp,
      inlinedAssets: inlined.inlinedAssets,
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    release();
  }
}

/**
 * Sanitize untrusted report HTML fragments before embedding into the print wrapper.
 */
export function sanitizeReportHtml(rawHtml: string): string {
  let clean = rawHtml;
  clean = clean.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  clean = clean.replace(/<style\b[\s\S]*?<\/style>/gi, "");
  clean = clean.replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "");
  clean = clean.replace(/<object\b[\s\S]*?<\/object>/gi, "");
  clean = clean.replace(/<embed\b[^>]*>/gi, "");
  clean = clean.replace(/<link\b[^>]*>/gi, "");
  clean = clean.replace(/<meta\b[^>]*>/gi, "");
  clean = clean.replace(/<base\b[^>]*>/gi, "");
  clean = clean.replace(/<form\b[\s\S]*?<\/form>/gi, "");
  // Remove inline event handlers (onclick=, onerror=, onload=, etc.)
  clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // Neuter dangerous URI schemes and external asset URLs in href/src attributes
  clean = clean.replace(
    /\b(href|src)\s*=\s*(["'])\s*([^"']*)\2/gi,
    (_full, attr: string, quote: string, val: string) => {
      const trimmed = val.trim();
      if (attr.toLowerCase() === "src") {
        if (SAFE_DATA_IMAGE_RE.test(trimmed)) return `${attr}=${quote}${trimmed}${quote}`;
        return `${attr}=${quote}${quote}`;
      }
      if (/^(?:javascript:|vbscript:|data:)/i.test(trimmed)) {
        return `${attr}=${quote}#${quote}`;
      }
      return `${attr}=${quote}${escapeHtml(trimmed)}${quote}`;
    },
  );
  return clean;
}

export function sanitizePdfFilename(raw?: string, fallback = "lifeos-export"): string {
  const base = (raw ?? "")
    .replace(/\.pdf$/i, "")
    .replace(/\.{2,}/g, "-")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);
  return `${base || fallback}.pdf`;
}

/**
 * Construct a standalone paper-light A4 HTML document from structured report data
 * and/or sanitized HTML content.
 */
export function buildSanitizedReportDocument(payload: ExportPdfRequestPayload): string {
  const title = escapeHtml((payload.title ?? "LifeOS Rapport").trim().slice(0, 200));
  const subtitle = payload.subtitle
    ? `<p class="subtitle">${escapeHtml(payload.subtitle.trim().slice(0, 400))}</p>`
    : "";
  const orientation = payload.orientation === "landscape" ? "landscape" : "portrait";
  const parts: string[] = [];

  if (Array.isArray(payload.sections)) {
    for (const sec of payload.sections.slice(0, 100)) {
      if (!sec || typeof sec !== "object") continue;
      const heading = escapeHtml(String(sec.heading ?? "").slice(0, 200));
      const body = escapeHtml(String(sec.body ?? "").slice(0, 20_000));
      parts.push(`<section class="block"><h2>${heading}</h2><p>${body}</p></section>`);
    }
  }

  if (Array.isArray(payload.columns) && payload.columns.length > 0) {
    const cols = payload.columns.slice(0, 50).map((c) => `<th>${escapeHtml(String(c ?? ""))}</th>`).join("");
    const rows = (Array.isArray(payload.rows) ? payload.rows.slice(0, 5_000) : [])
      .map((row) => {
        const cells = payload.columns!
          .slice(0, 50)
          .map((_, idx) => `<td>${escapeHtml(String(row?.[idx] ?? ""))}</td>`)
          .join("");
        return `<tr>${cells}</tr>`;
      })
      .join("\n");
    parts.push(
      `<table><thead><tr>${cols}</tr></thead><tbody>${rows}</tbody></table>`,
    );
  }

  if (typeof payload.html === "string" && payload.html.trim()) {
    parts.push(`<div class="custom-body">${sanitizeReportHtml(payload.html)}</div>`);
  }

  const generatedAt = new Date().toISOString();

  return `<!doctype html>
<html lang="no" data-theme="paper-light">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    @page { size: A4 ${orientation}; margin: 12mm 10mm 14mm 10mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #ffffff;
      color: #191919;
      font-family: 'Albert Sans', system-ui, -apple-system, sans-serif;
      font-size: 12px;
      font-weight: 400;
      line-height: 1.45;
    }
    header {
      border-bottom: 1px solid #d8d8d8;
      padding-bottom: 8px;
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 4px 0;
      font-family: 'Outfit', 'Albert Sans', sans-serif;
      font-size: 20px;
      font-weight: 500;
    }
    h2 {
      margin: 14px 0 6px 0;
      font-size: 14px;
      font-weight: 500;
    }
    .subtitle, .meta {
      margin: 2px 0 0 0;
      color: #5c5c58;
      font-size: 12px;
    }
    .meta {
      font-family: 'Fira Code', ui-monospace, monospace;
    }
    .block {
      border: 1px solid #d8d8d8;
      border-radius: 10px;
      padding: 10px 12px;
      margin-bottom: 10px;
      break-inside: avoid;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 10px;
      font-size: 12px;
    }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td {
      border: 1px solid #d8d8d8;
      padding: 5px 7px;
      text-align: left;
      vertical-align: top;
      overflow-wrap: break-word;
    }
    th {
      font-family: 'Fira Code', ui-monospace, monospace;
      font-weight: 400;
      background: #f4f4f2;
    }
  </style>
</head>
<body>
  <header>
    <h1>${title}</h1>
    ${subtitle}
    <p class="meta">Generert ${escapeHtml(generatedAt)}</p>
  </header>
  <main>${parts.join("\n")}</main>
</body>
</html>`;
}

/**
 * HTTP handler for `POST /api/export/pdf` (`F-057`).
 * Blocked in read-only mode (403) and returns graceful 501 when Chromium is unavailable.
 */
export async function handleExportPdfRequest(
  req: Request,
  opts?: HandleExportPdfOptions,
): Promise<Response> {
  if (req.method.toUpperCase() !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST for /api/export/pdf.");
  }

  if (opts?.readOnly === true || isReadOnly()) {
    return errorResponse(
      403,
      "read_only_mode",
      "PDF export is disabled while read-only mode is active.",
    );
  }

  const fallback = opts?.fallback ?? "browser_print";
  if (opts?.enabled === false) {
    return errorResponse(
      501,
      "pdf_unavailable",
      "PDF export is disabled ([modules].export_pdf = false). Use browser print instead.",
      { fallback },
    );
  }

  if (!opts?.runner && !isPdfRendererAvailable(opts)) {
    return errorResponse(
      501,
      "pdf_unavailable",
      "Local Chromium binary is not available for server PDF export. Use browser print instead.",
      { fallback },
    );
  }

  const parsed = await readJsonBodyWithLimit<ExportPdfRequestPayload>(
    req,
    PDF_MAX_REQUEST_BODY_BYTES,
  );
  if (!parsed.ok) return parsed.response;

  const payload = parsed.data;
  if (!payload || typeof payload !== "object") {
    return errorResponse(400, "invalid_payload", "Request body must be a JSON object.");
  }

  const hasContent =
    (typeof payload.html === "string" && payload.html.trim().length > 0) ||
    (Array.isArray(payload.columns) && payload.columns.length > 0) ||
    (Array.isArray(payload.sections) && payload.sections.length > 0);

  if (!hasContent) {
    return errorResponse(
      400,
      "empty_report",
      "Provide at least one of 'html', 'columns'/'rows', or 'sections'.",
    );
  }

  const documentHtml = buildSanitizedReportDocument(payload);
  const filename = sanitizePdfFilename(payload.filename ?? payload.title);

  try {
    const rendered = await renderHtmlToPdf(documentHtml, opts);
    return new Response(new Uint8Array(rendered.bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    if (err instanceof PdfRenderError) {
      return errorResponse(err.status, err.code, err.message, {
        ...(err.extra ?? {}),
        ...(err.status === 501 ? { fallback } : {}),
      });
    }
    return errorResponse(500, "pdf_render_failed", "Failed to render PDF export.");
  }
}
