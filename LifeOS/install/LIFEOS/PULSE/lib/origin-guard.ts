/**
 * origin-guard — which web page made the browser send a request.
 *
 * host-guard checks the address and tailnet-guard checks whose browser it is. Neither knows which page is asking, and
 * Tailscale Serve puts the owner's login on everything the owner's browser sends. Without this, any page open in
 * another tab could start jobs and write as the owner.
 *
 * The browser says it itself, in headers a page can neither set nor remove: Sec-Fetch-Site, and Origin where that one
 * is missing (older browsers, and plain http names other than loopback). Hooks, jobs, CLIs and widgets send neither,
 * and pass.
 *
 * `same-site` is refused like any other page: it is another app on another port of the same machine. Reading under
 * /api and /mcp is refused too, because some of those routes start work (an AI run, a PDF, a refresh), and an image tag
 * is enough to send a GET. Other pages can still link to a page.
 */
import { isLoopbackHostHeader } from "./host-guard.ts"

/**
 * What another page may still read under /api. Neither starts any work.
 *  - The scripts of the workshop's blocks. They load from a sandboxed frame, which has no origin. The kit is static, the
 *    rest signed.
 *  - One of the owner's own pages, opened by its link ("Open standalone" on /pages). It is sandboxed, without network.
 */
const OPEN_READS = /^\/api\/(?:workshop\/(?:kit\.js|scripts\/[^/]+\/\d+\.js)|pages\/[a-z0-9-]+)$/

/** The host and port the Origin header names, or null when it is missing, `null` or not http(s). */
export function originAddress(headers: Headers): string | null {
  return /^https?:\/\/(.+)$/i.exec(headers.get("origin") ?? "")?.[1]?.toLowerCase() ?? null
}

/** The address the request came to, or another one host-guard knows. One without a port is another app, on 80 or 443. */
function isPulseAddress(address: string, headers: Headers, port: number): boolean {
  return address === headers.get("host")?.toLowerCase() || (/:\d+$/.test(address) && isLoopbackHostHeader(address, port))
}

/** Returns a 403 reason when a page that is not Pulse's own made the browser send this, or null. */
export function foreignPageDenial(req: Request, pathname: string, port: number): string | null {
  const reads = req.method === "GET" || req.method === "HEAD"
  if (reads && (!/^\/(?:api|mcp)(?:\/|$)/.test(pathname) || OPEN_READS.test(pathname))) return null

  const site = req.headers.get("sec-fetch-site")
  if (site === "same-origin") return null
  const address = originAddress(req.headers)
  const foreignOrigin = req.headers.has("origin") && !(address && isPulseAddress(address, req.headers, port))
  // `none` is the owner at the address bar, not a page.
  if ((site === null || site === "none") && !foreignOrigin) return null
  return "Another web page cannot write to Pulse or call its API."
}
