/**
 * Anatomy Atlas Pulse module — serves a standalone 3D anatomy atlas bundle
 * without storing large model binaries in git.
 *
 * Looks for the built static bundle in:
 *   1. $LIFEOS_ANATOMY_DIST
 *   2. ~/.claude/LIFEOS/USER/DATA/anatomy-atlas
 *   3. ~/.claude/LIFEOS/MEMORY/DATA/anatomy-atlas
 *
 * Routes:
 *   GET /api/anatomy/status
 *   GET /anatomy-app  |  GET /anatomy-app/
 *   GET /anatomy-assets/<path>  (plus optional $LIFEOS_ANATOMY_ASSET_PREFIX or compatible bundle prefix)
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve, sep } from "node:path";

const MODULE_NAME = "anatomy";
const DEFAULT_ASSET_PREFIX = "/anatomy-assets/";
const ASSET_PREFIX_RE = /^\/(?:anatomy-assets|[a-z0-9-]+-assets\/anatomy-atlas)\//;
const state = { running: false };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8",
  // The atlas fetches compressed mesh chunks (.bin.gz) directly and decodes them in JS via DecompressionStream.
  ".gz": "application/octet-stream",
};

export function resolveDistDir(): string | null {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const userDir = process.env.LIFEOS_USER_DIR || join(claudeDir, "LIFEOS", "USER");
  const candidates = [
    process.env.LIFEOS_ANATOMY_DIST,
    join(userDir, "DATA", "anatomy-atlas"),
    join(claudeDir, "LIFEOS", "MEMORY", "DATA", "anatomy-atlas"),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    const abs = resolve(dir);
    if (existsSync(join(abs, "index.html"))) return abs;
  }
  return null;
}

function extractAssetRelPath(pathname: string): string | null {
  const envPrefix = process.env.LIFEOS_ANATOMY_ASSET_PREFIX?.trim();
  if (envPrefix && pathname.startsWith(envPrefix)) {
    return pathname.slice(envPrefix.length);
  }
  if (pathname.startsWith(DEFAULT_ASSET_PREFIX)) {
    return pathname.slice(DEFAULT_ASSET_PREFIX.length);
  }
  const m = ASSET_PREFIX_RE.exec(pathname);
  if (m) return pathname.slice(m[0].length);
  return null;
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  const dir = resolveDistDir();
  return {
    status: state.running ? "healthy" : "stopped",
    details: { available: Boolean(dir), hasModels: Boolean(dir && existsSync(join(dir, "models", "atlas.json"))) },
  };
}

export async function handleRequest(_req: Request, pathname: string): Promise<Response | null> {
  if (pathname === "/api/anatomy/status" || pathname === "/api/anatomy/health") {
    const dir = resolveDistDir();
    return Response.json(
      {
        available: Boolean(dir),
        hasModels: Boolean(dir && existsSync(join(dir, "models", "atlas.json"))),
        appUrl: "/anatomy-app/",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (pathname === "/anatomy-app" || pathname === "/anatomy-app/") {
    const dir = resolveDistDir();
    if (!dir) return Response.json({ error: "Anatomy atlas bundle not found" }, { status: 404 });
    let html = readFileSync(join(dir, "index.html"), "utf8");
    html = html.replace(
      "</head>",
      '<meta name="atlas-home" content="/anatomy" data-label="Pulse"></head>',
    );
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const rawAssetRel = extractAssetRelPath(pathname);
  if (rawAssetRel !== null) {
    const dir = resolveDistDir();
    if (!dir) return Response.json({ error: "Anatomy atlas bundle not found" }, { status: 404 });
    let rel: string;
    try {
      rel = decodeURIComponent(rawAssetRel);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (!rel || rel.includes("\0")) return new Response("Not Found", { status: 404 });
    const target = resolve(dir, rel);
    if (target !== dir && !target.startsWith(dir + sep)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!existsSync(target)) return new Response("Not Found", { status: 404 });
    let realDir: string;
    let realTarget: string;
    try {
      realDir = realpathSync(dir);
      realTarget = realpathSync(target);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    if (realTarget !== realDir && !realTarget.startsWith(realDir + sep)) {
      return new Response("Forbidden", { status: 403 });
    }
    const st = statSync(realTarget);
    if (!st.isFile()) return new Response("Not Found", { status: 404 });
    const ext = extname(realTarget).toLowerCase();
    const contentType = MIME[ext] ?? "application/octet-stream";
    return new Response(Bun.file(realTarget), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": rel.startsWith("assets/") || ext === ".gz" ? "public, max-age=86400" : "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return null;
}
