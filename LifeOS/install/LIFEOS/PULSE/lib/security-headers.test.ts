import { describe, expect, test } from "bun:test";
import {
  applySecurityHeaders,
  buildApiCsp,
  buildDefaultCsp,
  DEFAULT_PERMISSIONS_POLICY,
  errorResponse,
  readJsonBodyWithLimit,
  robotsTxtResponse,
  safeLocalUrl,
} from "./security-headers";
import { PAGE_CSP } from "./user-pages";

describe("security-headers", () => {
  test("applySecurityHeaders sets all baseline security headers on HTML pages", () => {
    const raw = new Response("<html></html>", {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
    const res = applySecurityHeaders(raw, { pathname: "/telos" });

    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(res.headers.get("Permissions-Policy")).toBe(DEFAULT_PERMISSIONS_POLICY);
    expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(res.headers.get("Content-Security-Policy")).toBe(buildDefaultCsp());
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  test("Permissions-Policy turns off camera, microphone, geolocation and payment", () => {
    const res = applySecurityHeaders(new Response("ok"), { pathname: "/" });
    const policy = res.headers.get("Permissions-Policy") ?? "";
    for (const feature of ["camera", "microphone", "geolocation", "payment"]) {
      expect(policy).toContain(`${feature}=()`);
    }
  });

  test("strips X-Powered-By and Server from module responses", () => {
    for (const pathname of ["/", "/api/wishes"]) {
      const raw = new Response("ok", {
        headers: { "X-Powered-By": "Next.js", Server: "Bun/1.0" },
      });
      const res = applySecurityHeaders(raw, { pathname });
      expect(res.headers.get("X-Powered-By")).toBeNull();
      expect(res.headers.get("Server")).toBeNull();
    }
  });

  test("preserves stricter Referrer-Policy (no-referrer) and sandbox CSP on user pages", () => {
    const makeSandboxed = () =>
      new Response("<html>sandbox</html>", {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": PAGE_CSP,
          "Referrer-Policy": "no-referrer",
        },
      });
    const res = applySecurityHeaders(makeSandboxed(), { pathname: "/api/pages/demo" });

    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    // Explicit preserveCsp: false replaces CSP (fresh Response so body is unused)
    const replaced = applySecurityHeaders(makeSandboxed(), {
      pathname: "/api/pages/demo",
      preserveCsp: false,
      scriptHashes: ["sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    });
    const csp = replaced.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("script-src 'self' 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
  });

  test("handles body-less responses (204, 304, HEAD) cleanly", async () => {
    const res204 = applySecurityHeaders(new Response(null, { status: 204 }), {
      pathname: "/api/notifications/read",
    });
    expect(res204.status).toBe(204);
    expect(res204.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res204.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res204.text()).toBe("");

    const res304 = applySecurityHeaders(new Response(null, { status: 304 }), {
      pathname: "/telos",
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res304.text()).toBe("");

    const resHead = applySecurityHeaders(robotsTxtResponse("HEAD"), {
      pathname: "/robots.txt",
    });
    expect(resHead.status).toBe(200);
    expect(resHead.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await resHead.text()).toBe("");
  });

  test("applies strict buildApiCsp() without unsafe-inline on non-HTML /api/* and /mcp responses", () => {
    const expectedApiCsp = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    expect(buildApiCsp()).toBe(expectedApiCsp);

    const apiJson = applySecurityHeaders(Response.json({ ok: true }), { pathname: "/api/wishes" });
    expect(apiJson.headers.get("Content-Security-Policy")).toBe(expectedApiCsp);
    expect(apiJson.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
    expect(apiJson.headers.get("Cache-Control")).toBe("private, no-store");

    const mcpJson = applySecurityHeaders(Response.json({ jsonrpc: "2.0" }), { pathname: "/mcp" });
    expect(mcpJson.headers.get("Content-Security-Policy")).toBe(expectedApiCsp);
    expect(mcpJson.headers.get("Content-Security-Policy")).not.toContain("unsafe-inline");
    expect(mcpJson.headers.get("Cache-Control")).toBe("private, no-store");

    const apiPdf = applySecurityHeaders(
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        headers: { "Content-Type": "application/pdf" },
      }),
      { pathname: "/api/docs/pdf" },
    );
    expect(apiPdf.headers.get("Content-Security-Policy")).toBe(expectedApiCsp);

    // HTML response on /mcp (e.g. GET /mcp documentation view) still uses HTML CSP
    const mcpHtml = applySecurityHeaders(
      new Response("<html><body>MCP Docs</body></html>", {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
      { pathname: "/mcp" },
    );
    expect(mcpHtml.headers.get("Content-Security-Policy")).toBe(buildDefaultCsp());

    const customCache = applySecurityHeaders(
      new Response("ok", { headers: { "Cache-Control": "public, max-age=60" } }),
      { pathname: "/api/static-thing" },
    );
    expect(customCache.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(customCache.headers.get("Content-Security-Policy")).toBe(expectedApiCsp);
  });

  test("errorResponse returns unified JSON envelope and strips stack traces", async () => {
    const res = errorResponse(400, "bad_input", "Missing title", {
      field: "title",
      stack: "Error: secret stack trace",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual({
      error: "bad_input",
      code: "bad_input",
      message: "Missing title",
      field: "title",
    });
    expect("stack" in json).toBe(false);
  });

  test("readJsonBodyWithLimit accepts valid JSON and rejects oversized or malformed payloads", async () => {
    const validReq = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "hello", limit: 5 }),
    });
    const validRes = await readJsonBodyWithLimit<{ q: string; limit: number }>(validReq, 1024);
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.data).toEqual({ q: "hello", limit: 5 });
    }

    // Over limit via Content-Length
    const bigPayload = JSON.stringify({ text: "x".repeat(500) });
    const headerOverReq = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(bigPayload.length),
      },
      body: bigPayload,
    });
    const headerOver = await readJsonBodyWithLimit(headerOverReq, 128);
    expect(headerOver.ok).toBe(false);
    if (!headerOver.ok) {
      expect(headerOver.response.status).toBe(413);
      const body = (await headerOver.response.json()) as { code: string };
      expect(body.code).toBe("payload_too_large");
    }

    // Over limit via streaming body without Content-Length
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":"' + "z".repeat(200) + '"}'));
        controller.close();
      },
    });
    const streamOverReq = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      body: stream,
    });
    const streamOver = await readJsonBodyWithLimit(streamOverReq, 64);
    expect(streamOver.ok).toBe(false);
    if (!streamOver.ok) {
      expect(streamOver.response.status).toBe(413);
    }

    // Invalid JSON syntax -> 400
    const badJsonReq = new Request("http://127.0.0.1/api/test", {
      method: "POST",
      body: "{not valid json",
    });
    const badJson = await readJsonBodyWithLimit(badJsonReq, 1024);
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.response.status).toBe(400);
      const body = (await badJson.response.json()) as { code: string };
      expect(body.code).toBe("invalid_json");
    }
  });

  test("safeLocalUrl accepts relative local URLs and rejects external/scheme/control inputs", () => {
    expect(safeLocalUrl("/")).toBe("/");
    expect(safeLocalUrl("/work?tab=live#section")).toBe("/work?tab=live#section");
    expect(safeLocalUrl("/docs#ordliste")).toBe("/docs#ordliste");

    expect(safeLocalUrl("//evil.com/path")).toBe("/");
    expect(safeLocalUrl("https://evil.com")).toBe("/");
    expect(safeLocalUrl("http://127.0.0.1/x")).toBe("/");
    expect(safeLocalUrl("javascript:alert(1)")).toBe("/");
    expect(safeLocalUrl("data:text/html,<script>1</script>")).toBe("/");
    expect(safeLocalUrl("/\\evil.com")).toBe("/");
    expect(safeLocalUrl("/bad\r\nheader")).toBe("/");
    expect(safeLocalUrl("/bad\u0000null")).toBe("/");
    expect(safeLocalUrl("relative/path")).toBe("/");
    expect(safeLocalUrl("", "/wishes")).toBe("/wishes");
  });

  test("robotsTxtResponse answers GET and HEAD cleanly", async () => {
    const getRes = robotsTxtResponse("GET");
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toBe("text/plain; charset=UTF-8");
    expect(getRes.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await getRes.text()).toBe("User-agent: *\nDisallow: /\n");

    const headRes = robotsTxtResponse("HEAD");
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("text/plain; charset=UTF-8");
    expect(await headRes.text()).toBe("");
  });
});
