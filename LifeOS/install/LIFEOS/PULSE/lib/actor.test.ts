import { afterEach, describe, expect, test } from "bun:test";
import { isInteractiveBrowser, LOCAL_PRINCIPAL, resolveActor } from "./actor";

/** What a browser adds on its own to a write from a page Pulse served on loopback. */
const BROWSER = { Origin: "http://127.0.0.1:31337", "Sec-Fetch-Site": "same-origin" };

afterEach(() => {
  delete process.env.LIFEOS_WISHES_MANAGERS;
});

describe("actor isolation & interactive session guard", () => {
  test("loopback request resolves to local-principal manager, and to a browser only when a browser sent it", () => {
    const local = { id: LOCAL_PRINCIPAL, source: "local", isManager: true } as const;
    const tool = new Request("http://127.0.0.1:31337/api/wishes");
    expect(resolveActor(tool)).toEqual({ ...local, interactiveBrowser: false });

    const page = new Request("http://127.0.0.1:31337/api/wishes", { method: "POST", headers: BROWSER });
    expect(resolveActor(page)).toEqual({ ...local, interactiveBrowser: true });
  });

  test("Tailscale-User-Login normalizes login and respects LIFEOS_WISHES_MANAGERS", () => {
    const req = new Request("http://127.0.0.1:31337/api/wishes", {
      headers: { "Tailscale-User-Login": "  User@Example.org  " },
    });

    // Unset LIFEOS_WISHES_MANAGERS -> single-user manager default
    expect(resolveActor(req)).toMatchObject({
      id: "user@example.org",
      source: "tailscale",
      isManager: true,
    });

    // Explicitly restricted manager list
    process.env.LIFEOS_WISHES_MANAGERS = "admin@example.org, owner@example.org";
    expect(resolveActor(req).isManager).toBe(false);

    const adminReq = new Request("http://127.0.0.1:31337/api/wishes", {
      headers: { "Tailscale-User-Login": "ADMIN@example.org" },
    });
    expect(resolveActor(adminReq).isManager).toBe(true);

    // Loopback principal remains manager even when LIFEOS_WISHES_MANAGERS is set
    const localReq = new Request("http://127.0.0.1:31337/api/wishes");
    expect(resolveActor(localReq).isManager).toBe(true);
  });

  test("isInteractiveBrowser rejects bearer tokens, automation headers, and MCP sessions, also from a browser", () => {
    const approve = (headers: Record<string, string>) =>
      isInteractiveBrowser(new Request("http://127.0.0.1:31337/api/approvals/1/approve", { method: "POST", headers }));

    expect(approve(BROWSER)).toBe(true);
    expect(approve({ ...BROWSER, Authorization: "Bearer secret-machine-token" })).toBe(false);
    expect(approve({ ...BROWSER, "X-LifeOS-Automation": "nightly-flow" })).toBe(false);
    expect(approve({ ...BROWSER, "X-LifeOS-MCP": "1" })).toBe(false);
    expect(approve({ ...BROWSER, "Mcp-Session-Id": "sess-123" })).toBe(false);
  });
});
