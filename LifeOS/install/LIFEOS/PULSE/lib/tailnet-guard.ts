/**
 * tailnet-guard — login allowlist for requests that arrive through Tailscale Serve.
 *
 * Serve always sets X-Forwarded-For and, for nodes owned by a user, Tailscale-User-Login;
 * tagged nodes get no login. It strips client-supplied Tailscale-User-* headers, so the login
 * cannot be forged through Serve. A proxied request needs a login listed in
 * LIFEOS_PULSE_ALLOWED_LOGINS (comma-separated; empty = refuse all) and a source IP not listed
 * in LIFEOS_PULSE_DENIED_IPS. Direct loopback requests without these headers (hooks, CLIs) pass.
 */
const envList = (name: string): string[] =>
  (process.env[name] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)

/** Returns a 403 reason, or null when the request may proceed. */
export function tailnetDenial(headers: Headers): string | null {
  let viaProxy = headers.has("x-forwarded-for") || headers.has("forwarded")
  headers.forEach((_, key) => { if (key.toLowerCase().startsWith("tailscale-")) viaProxy = true })
  if (!viaProxy) return null

  const login = (headers.get("tailscale-user-login") ?? "").trim().toLowerCase()
  if (!login || !envList("LIFEOS_PULSE_ALLOWED_LOGINS").includes(login)) return "forbidden: tailnet login not allowed"

  const ip = (headers.get("x-forwarded-for") ?? "").split(",")[0].trim().toLowerCase()
  if (ip && envList("LIFEOS_PULSE_DENIED_IPS").includes(ip)) return "forbidden: device not allowed"
  return null
}
