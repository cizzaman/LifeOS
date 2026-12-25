import { originAddress } from "./origin-guard";

export const LOCAL_PRINCIPAL = "local-principal";

export interface ActorInfo {
  id: string;
  source: "tailscale" | "local";
  isManager: boolean;
  interactiveBrowser: boolean;
}

function parseManagerAllowlist(): string[] {
  const raw = process.env.LIFEOS_WISHES_MANAGERS ?? "";
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * True only for a request a browser sent from Pulse's own page. That is what a decision only the owner may take needs:
 * a yes or no to an action, a one-time secret, a wish approved for the code agent, read-only mode.
 *
 * It asks for what the browser itself adds to every write from that page (Sec-Fetch-Site, and an Origin equal to the
 * address), not for something to be missing. Tools never send it, and a script on a page cannot. Agents run as the
 * owner, so nothing on this machine stops one that sets out to look like a browser. This makes it have to.
 */
export function isInteractiveBrowser(req: Request): boolean {
  if (req.headers.get("authorization")?.trim()) return false;
  if (req.headers.get("x-lifeos-automation")?.trim()) return false;
  if (req.headers.get("x-lifeos-mcp")?.trim()) return false;
  if (req.headers.get("mcp-session-id")?.trim()) return false;
  if (req.headers.get("sec-fetch-site") !== "same-origin") return false;
  return originAddress(req.headers) === (req.headers.get("host") ?? new URL(req.url).host).toLowerCase();
}

export function resolveActor(req: Request): ActorInfo {
  const tailscaleLogin = (req.headers.get("tailscale-user-login") ?? "").trim().toLowerCase();
  const id = tailscaleLogin || LOCAL_PRINCIPAL;
  const source: ActorInfo["source"] = tailscaleLogin ? "tailscale" : "local";

  let isManager: boolean;
  if (id === LOCAL_PRINCIPAL) {
    isManager = true;
  } else {
    const configuredManagers = parseManagerAllowlist();
    // Single-user setup when LIFEOS_WISHES_MANAGERS is unset/empty defaults to manager.
    isManager = configuredManagers.length === 0 || configuredManagers.includes(id);
  }

  return {
    id,
    source,
    isManager,
    interactiveBrowser: isInteractiveBrowser(req),
  };
}
