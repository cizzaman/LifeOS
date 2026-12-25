// User pages: self-contained HTML files the user lists in a private config and
// Pulse shows at /pages. The config lives in the USER tree (never in this repo):
//
//   # USER/CONFIG/pages.yaml
//   pages:
//     - slug: example          # [a-z0-9-], used in /pages?p=example
//       title: Example         # tab label
//       path: ~/docs/example.html   # absolute or ~/, .html/.htm only
//
// Only files listed there are served, and only by slug: the request never
// carries a path. Responses carry a CSP sandbox so the page runs without the
// Pulse origin (no access to Pulse APIs, cookies or storage) and cannot load
// anything from the network.

import { existsSync, readFileSync, realpathSync, statSync } from "fs"
import { homedir } from "os"
import { extname, isAbsolute, join } from "path"

export const MAX_PAGE_BYTES = 2 * 1024 * 1024
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const HTML_EXT = new Set([".html", ".htm"])

export const PAGE_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ")

export interface UserPage {
  slug: string
  title: string
  path: string
}

export function defaultPagesConfigPath(): string {
  const home = process.env.HOME ?? homedir()
  return join(home, ".claude", "LIFEOS", "USER", "CONFIG", "pages.yaml")
}

function expandHome(p: string): string {
  if (p === "~" || p.startsWith("~/")) return join(process.env.HOME ?? homedir(), p.slice(1))
  return p
}

/** Valid entries from the config; malformed entries and duplicate slugs are dropped. */
export function loadUserPages(configPath: string): UserPage[] {
  let parsed: unknown
  try {
    if (!existsSync(configPath)) return []
    parsed = Bun.YAML.parse(readFileSync(configPath, "utf-8"))
  } catch {
    return []
  }
  const list = (parsed as { pages?: unknown })?.pages
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const pages: UserPage[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue
    const { slug, title, path } = raw as Record<string, unknown>
    if (typeof slug !== "string" || !SLUG.test(slug) || seen.has(slug)) continue
    if (typeof path !== "string") continue
    const full = expandHome(path.trim())
    if (!isAbsolute(full) || !HTML_EXT.has(extname(full).toLowerCase())) continue
    seen.add(slug)
    pages.push({ slug, title: typeof title === "string" && title.trim() ? title.trim() : slug, path: full })
  }
  return pages
}

function readPage(page: UserPage): string | null {
  try {
    // Resolve symlinks and check the real target too, so a listed name cannot
    // point Pulse at a non-HTML file.
    const real = realpathSync(page.path)
    if (!HTML_EXT.has(extname(real).toLowerCase())) return null
    const st = statSync(real)
    if (!st.isFile() || st.size > MAX_PAGE_BYTES) return null
    return readFileSync(real, "utf-8")
  } catch {
    return null
  }
}

const notFound = () => Response.json({ error: "not found" }, { status: 404 })

/**
 * GET /api/pages        -> [{ slug, title }] (paths are never exposed)
 * GET /api/pages/<slug> -> the listed HTML file, sandboxed
 * Returns null for any other path.
 */
export function handleUserPagesRequest(pathname: string, configPath = defaultPagesConfigPath()): Response | null {
  if (pathname === "/api/pages" || pathname === "/api/pages/") {
    const pages = loadUserPages(configPath).map(({ slug, title }) => ({ slug, title }))
    return Response.json({ pages }, { headers: { "Cache-Control": "no-store" } })
  }
  if (!pathname.startsWith("/api/pages/")) return null
  const slug = pathname.slice("/api/pages/".length)
  if (!SLUG.test(slug)) return notFound()
  const page = loadUserPages(configPath).find((p) => p.slug === slug)
  if (!page) return notFound()
  const html = readPage(page)
  if (html === null) return notFound()
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": PAGE_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  })
}
