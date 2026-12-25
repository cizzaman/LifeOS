import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  buildHealthResponse,
  createPulseFetchHandler,
  ERROR_PAGE_SCRIPT_HASHES,
  registerLoadedModuleCatalogs,
  renderMissingBuildHtml,
  resolveRateLimitGroup,
  runBackgroundTickOnce,
  stopLoadedModules,
  type LoadedModuleEntry,
  type PulseConfig,
} from "./pulse.ts"
import {
  handleObservabilityRequest,
  startObservability,
} from "./Observability/observability.ts"
import { MODULE_DEFAULTS } from "./lib/modules.ts"
import { createRateLimiter } from "./lib/rate-limit.ts"
import { resetReadOnlyForTest } from "./lib/read-only.ts"
import { buildApiCsp } from "./lib/security-headers.ts"
import {
  clearRegistriesForTest,
  listMcpTools,
  listOperations,
} from "./lib/operation-catalog.ts"
import type { DaemonState } from "./lib.ts"
import type { SecuritySignalKind } from "./modules/security-monitor.ts"
import type { RecordTrafficInput } from "./modules/traffic.ts"
import type { OpsEventInput } from "./lib/ops-events.ts"

function makeConfig(moduleOverrides: Partial<Record<string, boolean>> = {}): PulseConfig {
  const modules: Record<string, boolean> = { ...MODULE_DEFAULTS }
  for (const [k, v] of Object.entries(moduleOverrides)) {
    if (typeof v === "boolean") modules[k] = v
  }
  return {
    port: 31337,
    modules,
    hooks: { enabled: true },
    observability: { enabled: true },
    jobs: [],
  }
}

function makeState(): DaemonState {
  return {
    version: 1,
    startedAt: Date.now() - 5_000,
    jobs: {},
  }
}

function localReq(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  if (!headers.has("host")) headers.set("host", "127.0.0.1:31337")
  return new Request(`http://127.0.0.1:31337${path}`, { ...init, headers })
}

/** What the owner's browser adds on its own to every write from Pulse's page. */
const BROWSER = { origin: "http://127.0.0.1:31337", "sec-fetch-site": "same-origin" }

let tempDir: string
let savedReadOnlyEnv: string | undefined
let savedAllowedLogins: string | undefined

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lifeos-pulse-routes-"))
  savedReadOnlyEnv = process.env.LIFEOS_READ_ONLY
  savedAllowedLogins = process.env.LIFEOS_PULSE_ALLOWED_LOGINS
  delete process.env.LIFEOS_READ_ONLY
  process.env.LIFEOS_PULSE_ALLOWED_LOGINS = "owner@example.test"
  resetReadOnlyForTest()
  clearRegistriesForTest()
})

afterEach(() => {
  resetReadOnlyForTest()
  clearRegistriesForTest()
  if (savedReadOnlyEnv === undefined) delete process.env.LIFEOS_READ_ONLY
  else process.env.LIFEOS_READ_ONLY = savedReadOnlyEnv
  if (savedAllowedLogins === undefined) delete process.env.LIFEOS_PULSE_ALLOWED_LOGINS
  else process.env.LIFEOS_PULSE_ALLOWED_LOGINS = savedAllowedLogins
  rmSync(tempDir, { recursive: true, force: true })
})

describe("pulse.ts global HTTP pipeline", () => {
  test("HEAD /healthz, HEAD /api/pulse/health, and GET/HEAD /robots.txt", async () => {
    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      loadedModules: [
        { name: "alpha", mod: { health: () => ({ status: "healthy" }) } },
        { name: "beta", mod: { health: () => ({ status: "ok", items: 3 }) } },
      ],
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    // GET /healthz includes all registered modules
    const getHealth = await handler(localReq("/healthz"))
    expect(getHealth.status).toBe(200)
    const healthJson = (await getHealth.json()) as {
      status: string
      subsystems: Record<string, unknown>
    }
    expect(healthJson.status).toBe("ok")
    expect(healthJson.subsystems.alpha).toEqual({ status: "healthy" })
    expect(healthJson.subsystems.beta).toEqual({ status: "ok", items: 3 })

    // HEAD /healthz has identical status/headers and empty body
    const headHealth = await handler(localReq("/healthz", { method: "HEAD" }))
    expect(headHealth.status).toBe(200)
    expect(await headHealth.text()).toBe("")
    expect(headHealth.headers.get("content-type")).toContain("application/json")
    expect(headHealth.headers.get("x-content-type-options")).toBe("nosniff")

    // HEAD /api/pulse/health has API no-store + empty body
    const headApiHealth = await handler(localReq("/api/pulse/health", { method: "HEAD" }))
    expect(headApiHealth.status).toBe(200)
    expect(await headApiHealth.text()).toBe("")
    expect(headApiHealth.headers.get("cache-control")).toBe("private, no-store")

    // GET /robots.txt
    const getRobots = await handler(localReq("/robots.txt"))
    expect(getRobots.status).toBe(200)
    expect(await getRobots.text()).toBe("User-agent: *\nDisallow: /\n")
    expect(getRobots.headers.get("content-type")).toBe("text/plain; charset=UTF-8")
    expect(getRobots.headers.get("cache-control")).toBe("public, max-age=3600")
    expect(getRobots.headers.get("set-cookie")).toBeNull()
    expect(getRobots.headers.get("x-content-type-options")).toBe("nosniff")
    expect(getRobots.headers.get("referrer-policy")).toBe("same-origin")

    // HEAD /robots.txt
    const headRobots = await handler(localReq("/robots.txt", { method: "HEAD" }))
    expect(headRobots.status).toBe(200)
    expect(await headRobots.text()).toBe("")
    expect(headRobots.headers.get("content-type")).toBe("text/plain; charset=UTF-8")
    expect(headRobots.headers.get("set-cookie")).toBeNull()
  })

  test("applies global security headers, strict API CSP on /api/* & /mcp, and Cache-Control: private, no-store", async () => {
    const customSandboxCsp = "default-src 'none'; sandbox allow-scripts"
    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      modules: {
        mcpServerModule: {
          handleRequest: async (req: Request) => {
            if ((req.headers.get("accept") ?? "").includes("text/html")) {
              return new Response("<html><body>MCP Docs</body></html>", {
                status: 200,
                headers: { "Content-Type": "text/html; charset=utf-8" },
              })
            }
            return Response.json({ ok: true })
          },
        },
        workshopModule: {
          handleRequest: async () =>
            new Response("<html>sandbox</html>", {
              status: 200,
              headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Content-Security-Policy": customSandboxCsp,
              },
            }),
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    // Non-HTML /api/* and /mcp receive strict buildApiCsp() with zero 'unsafe-inline'
    for (const path of ["/api/config/modules", "/mcp"]) {
      const resp = await handler(localReq(path))
      expect(resp.headers.get("x-content-type-options")).toBe("nosniff")
      expect(resp.headers.get("referrer-policy")).toBe("same-origin")
      expect(resp.headers.get("permissions-policy")).toContain("camera=()")
      expect(resp.headers.get("permissions-policy")).toContain("microphone=()")
      expect(resp.headers.get("cross-origin-opener-policy")).toBe("same-origin")
      expect(resp.headers.get("x-powered-by")).toBeNull()
      expect(resp.headers.get("server")).toBeNull()
      expect(resp.headers.get("content-security-policy")).toBe(buildApiCsp())
      expect(resp.headers.get("content-security-policy")).not.toContain("unsafe-inline")
      expect(resp.headers.get("cache-control")).toBe("private, no-store")
    }

    // HTML GET /mcp keeps document CSP while still enforcing private, no-store
    const mcpHtmlResp = await handler(localReq("/mcp", { headers: { accept: "text/html" } }))
    expect(mcpHtmlResp.headers.get("content-security-policy")).toContain("default-src 'self'")
    expect(mcpHtmlResp.headers.get("cache-control")).toBe("private, no-store")

    // Non-API routes get default CSP + baseline headers
    for (const path of ["/robots.txt", "/nonexistent-404"]) {
      const resp = await handler(localReq(path))
      expect(resp.headers.get("x-content-type-options")).toBe("nosniff")
      expect(resp.headers.get("referrer-policy")).toBe("same-origin")
      expect(resp.headers.get("permissions-policy")).toContain("camera=()")
      expect(resp.headers.get("permissions-policy")).toContain("microphone=()")
      expect(resp.headers.get("cross-origin-opener-policy")).toBe("same-origin")
      expect(resp.headers.get("x-powered-by")).toBeNull()
      expect(resp.headers.get("server")).toBeNull()
      expect(resp.headers.get("content-security-policy")).toContain("default-src 'self'")
    }

    // Strict sandbox CSP from /api/workshop/* is preserved (not overwritten)
    const sandboxResp = await handler(localReq("/api/workshop/sandbox"))
    expect(sandboxResp.headers.get("content-security-policy")).toBe(customSandboxCsp)
  })

  test("security guards: host-guard, tailnet-guard, probe paths, 5xx, and >1MB signals (F-012, F-142)", async () => {
    const signals: SecuritySignalKind[] = []
    const opsLogs: OpsEventInput[] = []

    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      modules: {
        wishesModule: {
          handleRequest: async (_req: Request, pathname: string) => {
            if (pathname === "/api/wishes/boom") {
              return new Response("boom", { status: 502 })
            }
            if (pathname === "/api/wishes/huge") {
              return new Response("ok", {
                status: 200,
                headers: { "Content-Length": String(2 * 1024 * 1024) },
              })
            }
            return Response.json({ items: [] })
          },
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: (kind) => signals.push(kind),
      recordTrafficEventFn: () => true,
      logOpsEventFn: (entry) => {
        opsLogs.push(entry)
        return 1
      },
    })

    // 1. Non-loopback Host header (API -> JSON 403)
    const badHostApi = await handler(
      new Request("http://evil.example:31337/api/config/modules", {
        headers: { host: "evil.example:31337" },
      }),
    )
    expect(badHostApi.status).toBe(403)
    expect(badHostApi.headers.get("x-content-type-options")).toBe("nosniff")
    const badHostBody = (await badHostApi.json()) as { code: string }
    expect(badHostBody.code).toBe("host_denied")

    // 2. Non-loopback Host header (Browser HTML -> 6-theme 403 HTML without pulse-theme and hashed script-src CSP)
    const badHostHtml = await handler(
      new Request("http://evil.example:31337/", {
        headers: { host: "evil.example:31337", accept: "text/html" },
      }),
    )
    expect(badHostHtml.status).toBe(403)
    const csp403 = badHostHtml.headers.get("content-security-policy") ?? ""
    expect(csp403).not.toContain("script-src 'self' 'unsafe-inline'")
    for (const h of ERROR_PAGE_SCRIPT_HASHES) {
      expect(csp403).toContain(`'${h}'`)
    }
    const html403 = await badHostHtml.text()
    expect(html403).toContain("shell-theme")
    expect(html403).not.toContain("pulse-theme")
    expect(html403).toContain("403")

    // 3. Tailnet-guard denial
    const badTailnet = await handler(
      localReq("/api/config/modules", {
        headers: {
          "x-forwarded-for": "100.64.0.9",
          "tailscale-user-login": "intruder@example.test",
        },
      }),
    )
    expect(badTailnet.status).toBe(403)
    expect(((await badTailnet.json()) as { code: string }).code).toBe("tailnet_denied")

    // 4. Probe paths (/.env, /.git/HEAD, /wp-admin, /phpinfo) -> 404 + probe_path
    for (const probe of ["/.env", "/.git/HEAD", "/wp-admin", "/phpinfo"]) {
      const resp = await handler(localReq(probe))
      expect(resp.status).toBe(404)
    }

    // 5. 5xx server_error & >1MB large_response
    const boom = await handler(localReq("/api/wishes/boom"))
    expect(boom.status).toBe(502)
    const huge = await handler(localReq("/api/wishes/huge"))
    expect(huge.status).toBe(200)

    expect(signals.filter((s) => s === "denied_host").length).toBe(2)
    expect(signals.filter((s) => s === "denied_tailnet").length).toBe(1)
    expect(signals.filter((s) => s === "probe_path").length).toBe(4)
    expect(signals.filter((s) => s === "server_error").length).toBe(1)
    expect(signals.filter((s) => s === "large_response").length).toBe(1)
    expect(opsLogs.some((e) => e.eventType === "security.denied")).toBe(true)

    // 6. A flood is counted in full. Only the log stops, at sixty a minute for each reason.
    for (let i = 0; i < 100; i++) {
      await handler(new Request("http://evil.example:31337/api/jobs", { headers: { host: "evil.example:31337" } }))
    }
    expect(signals.filter((s) => s === "denied_host").length).toBe(102)
    expect(opsLogs.filter((e) => e.detail?.reason === "denied_host").length).toBe(60)
  })

  test("server-enforced read-only mode: blocks mutations/downloads while allowing POST /api/search (F-134)", async () => {
    const opsLogs: OpsEventInput[] = []
    let searchReceivedModules: Record<string, boolean> | undefined

    const handler = createPulseFetchHandler({
      config: makeConfig({ wishes: true, dashboards: true }),
      state: makeState(),
      stateDir: tempDir,
      modules: {
        searchModule: {
          handleRequest: async (
            _req: Request,
            _pathname: string,
            _roots?: unknown,
            extra?: { enabledModules?: Record<string, boolean> },
          ) => {
            searchReceivedModules = extra?.enabledModules
            return Response.json({ results: [], query: "ok" })
          },
        },
        wishesModule: {
          handleRequest: async () => Response.json({ ok: true }),
        },
        dashboardsModule: {
          handleRequest: async () => Response.json({ ok: true }),
        },
        workshopModule: {
          handleRequest: async () => Response.json({ rows: [] }),
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: (entry) => {
        opsLogs.push(entry)
        return 1
      },
    })

    // Non-interactive client (Bearer or automation header) cannot toggle read-only
    const nonInteractive = await handler(
      localReq("/api/system/readonly", {
        method: "POST",
        headers: {
          ...BROWSER,
          "content-type": "application/json",
          authorization: "Bearer secret-token",
        },
        body: JSON.stringify({ enabled: true, minutes: 10 }),
      }),
    )
    expect(nonInteractive.status).toBe(403)
    expect(((await nonInteractive.json()) as { code: string }).code).toBe("interactive_session_required")

    // Interactive browser enables read-only mode
    const enableResp = await handler(
      localReq("/api/system/readonly", {
        method: "POST",
        headers: { ...BROWSER, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, minutes: 20 }),
      }),
    )
    expect(enableResp.status).toBe(200)
    const roState = (await enableResp.json()) as { active: boolean; remainingSeconds: number }
    expect(roState.active).toBe(true)
    expect(roState.remainingSeconds).toBeGreaterThan(0)
    expect(opsLogs.some((e) => e.eventType === "readonly.enabled")).toBe(true)

    // GET /api/system/readonly reflects active state
    const getRo = await handler(localReq("/api/system/readonly"))
    expect(getRo.status).toBe(200)
    expect(((await getRo.json()) as { active: boolean }).active).toBe(true)

    // Mutating routes are blocked with 403 read_only_mode
    const postWish = await handler(
      localReq("/api/wishes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Blocked" }),
      }),
    )
    expect(postWish.status).toBe(403)
    expect(((await postWish.json()) as { code: string }).code).toBe("read_only_mode")

    const delDash = await handler(localReq("/api/dashboards/1", { method: "DELETE" }))
    expect(delDash.status).toBe(403)

    // Attachment, PDF, & export GET downloads blocked in read-only mode
    const attResp = await handler(localReq("/api/wishes/1/attachments/2"))
    expect(attResp.status).toBe(403)
    const expResp = await handler(localReq("/api/export/csv"))
    expect(expResp.status).toBe(403)
    const docsPdfResp = await handler(localReq("/api/docs/pdf"))
    expect(docsPdfResp.status).toBe(403)
    expect(((await docsPdfResp.json()) as { code: string }).code).toBe("read_only_mode")
    const dashExportResp = await handler(localReq("/api/dashboards/dash-1/export"))
    expect(dashExportResp.status).toBe(403)
    expect(((await dashExportResp.json()) as { code: string }).code).toBe("read_only_mode")

    // POST /api/search IS allowed in read-only mode and receives config.modules
    const searchResp = await handler(
      localReq("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ q: "telos" }),
      }),
    )
    expect(searchResp.status).toBe(200)
    expect(searchReceivedModules?.wishes).toBe(true)

    // POST /api/workshop/:id/data IS allowed in read-only mode
    const wsDataResp = await handler(
      localReq("/api/workshop/ws-1/data", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "health" }),
      }),
    )
    expect(wsDataResp.status).toBe(200)

    // POST /api/dashboards/:id/query IS allowed in read-only mode
    const dashQueryResp = await handler(
      localReq("/api/dashboards/dash-1/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    )
    expect(dashQueryResp.status).toBe(200)

    // Disable read-only mode interactively
    const disableResp = await handler(
      localReq("/api/system/readonly", {
        method: "POST",
        headers: { ...BROWSER, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
    )
    expect(disableResp.status).toBe(200)
    expect(((await disableResp.json()) as { active: boolean }).active).toBe(false)
    expect(opsLogs.some((e) => e.eventType === "readonly.disabled")).toBe(true)

    // Permanent env lock cannot be disabled over HTTP -> 409
    process.env.LIFEOS_READ_ONLY = "1"
    const permDisable = await handler(
      localReq("/api/system/readonly", {
        method: "POST",
        headers: { ...BROWSER, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
    )
    expect(permDisable.status).toBe(409)
  })

  test("rate-limiting enforces limits per group, returns 429 + Retry-After, and records rate_limited signal (F-005)", async () => {
    expect(resolveRateLimitGroup("POST", "/api/search")).toBe("search")
    expect(resolveRateLimitGroup("POST", "/api/ask/stream")).toBe("ai-regenerate")
    expect(resolveRateLimitGroup("POST", "/mcp")).toBe("mcp")
    expect(resolveRateLimitGroup("GET", "/api/workshop/1")).toBe("workshop")
    expect(resolveRateLimitGroup("POST", "/api/docs/refresh")).toBe("refresh")
    expect(resolveRateLimitGroup("POST", "/api/wishes")).toBe("mutations")
    expect(resolveRateLimitGroup("GET", "/healthz")).toBeNull()

    const signals: SecuritySignalKind[] = []
    const tightLimiter = createRateLimiter({
      search: { limit: 2, windowMs: 60_000 },
      mutations: { limit: 1, windowMs: 60_000 },
    })

    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      rateLimiter: tightLimiter,
      modules: {
        searchModule: { handleRequest: async () => Response.json({ results: [] }) },
        wishesModule: { handleRequest: async () => Response.json({ created: true }, { status: 201 }) },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: (kind) => signals.push(kind),
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    // First 2 search requests pass, 3rd returns 429
    expect((await handler(localReq("/api/search", { method: "POST", body: "{}" }))).status).toBe(200)
    expect((await handler(localReq("/api/search", { method: "POST", body: "{}" }))).status).toBe(200)
    const limited = await handler(localReq("/api/search", { method: "POST", body: "{}" }))
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
    expect(((await limited.json()) as { code: string }).code).toBe("rate_limited")

    // Mutation group is independent: 1st passes, 2nd returns 429
    expect((await handler(localReq("/api/wishes", { method: "POST", body: "{}" }))).status).toBe(201)
    const mutLimited = await handler(localReq("/api/wishes", { method: "POST", body: "{}" }))
    expect(mutLimited.status).toBe(429)

    expect(signals.filter((s) => s === "rate_limited").length).toBe(2)
  })

  test("6-theme 503 missing-build HTML uses shell-theme, all 6 themes, light-green default, no pulse-theme, weights 400/500, no shadows (F-012)", async () => {
    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      modules: {},
      dashboardHealthFn: () => ({ status: "missing", indexPath: "/missing/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    const resp = await handler(localReq("/"))
    expect(resp.status).toBe(503)
    expect(resp.headers.get("content-type")).toContain("text/html")
    expect(resp.headers.get("x-content-type-options")).toBe("nosniff")

    const csp503 = resp.headers.get("content-security-policy") ?? ""
    expect(csp503).not.toContain("script-src 'self' 'unsafe-inline'")
    for (const h of ERROR_PAGE_SCRIPT_HASHES) {
      expect(csp503).toContain(`'${h}'`)
    }

    const html = await resp.text()
    // Every inline <script> block in the 503 HTML must match a SHA-256 hash in the CSP header
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!)
    expect(inlineScripts.length).toBe(2)
    for (const scriptBody of inlineScripts) {
      const digest = `sha256-${createHash("sha256").update(scriptBody, "utf8").digest("base64")}`
      expect(csp503).toContain(`'${digest}'`)
    }
    expect(html).toContain("shell-theme")
    expect(html).not.toContain("pulse-theme")
    expect(html).toContain('data-theme="light-green"')
    expect(html).toContain("#f0f5ec")
    for (const theme of ["light-green", "dark", "light", "light-pink", "paper", "paper-light"]) {
      expect(html).toContain(`data-theme="${theme}"`)
      expect(html).toContain(`data-theme-choice="${theme}"`)
    }
    // Design constraints: weights 400/500 only, no box-shadow, no <12px text
    expect(html).not.toMatch(/font-weight:\s*(?:600|700|800|900|bold)/i)
    expect(html).not.toContain("box-shadow")
    expect(html).not.toMatch(/font-size:\s*(?:[0-9]|1[01])px/i)

    // HEAD / on missing build returns 503 with empty body
    const head503 = await handler(localReq("/", { method: "HEAD" }))
    expect(head503.status).toBe(503)
    expect(await head503.text()).toBe("")

    // Also test direct renderer escaping
    expect(renderMissingBuildHtml("cmd <script>")).not.toContain("<script>cmd")
  })

  test("returns 404 module_disabled for every disabled module and prevents prefix shadowing (F-009, F-144)", async () => {
    const disabledConfig = makeConfig({
      wishes: false,
      worklist: false,
      notifications: false,
      jobs: false,
      traffic: false,
      privacy: false,
      ask: false,
      approvals: false,
      dashboards: false,
      automations: false,
      workshop: false,
      docs: false,
      mcp: false,
      voice: false,
      pages: false,
      air: false,
      export_pdf: false,
    })

    let workCalled = false
    const handler = createPulseFetchHandler({
      config: disabledConfig,
      state: makeState(),
      stateDir: tempDir,
      modules: {
        workModule: {
          handleRequest: async () => {
            workCalled = true
            return Response.json({ ok: true })
          },
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    const gatedPaths = [
      "/api/wishes",
      "/api/worklist",
      "/api/notifications",
      "/api/scheduled",
      "/api/jobs",
      "/api/traffic/summary",
      "/api/system/transparency",
      "/api/ask/status",
      "/api/ai/prompts",
      "/api/approvals",
      "/api/dashboards",
      "/api/automations",
      "/api/workshop",
      "/api/docs/portal",
      "/api/wiki",
      "/mcp",
      "/api/operations",
      "/api/voice/status",
      "/api/pages",
      "/api/air",
      "/api/life/air",
    ]

    for (const p of gatedPaths) {
      const resp = await handler(localReq(p))
      expect(resp.status).toBe(404)
      const json = (await resp.json()) as { code: string }
      expect(json.code).toBe("module_disabled")
    }

    // /api/worklist and /api/workshop MUST NOT fall into workModule (/api/work)
    expect(workCalled).toBe(false)

    // /api/export/pdf returns 501 when export_pdf is disabled
    const pdfResp = await handler(
      localReq("/api/export/pdf", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ html: "<p>test</p>" }),
      }),
    )
    expect(pdfResp.status).toBe(501)
    expect(((await pdfResp.json()) as { code: string }).code).toBe("pdf_unavailable")
  })

  test("routes /anatomy-assets/* and optional LIFEOS_ANATOMY_ASSET_PREFIX to anatomyModule (K-01)", async () => {
    const prevPrefix = process.env.LIFEOS_ANATOMY_ASSET_PREFIX
    const seenPaths: string[] = []
    try {
      const handler = createPulseFetchHandler({
        config: makeConfig({ anatomy: true }),
        state: makeState(),
        stateDir: tempDir,
        modules: {
          anatomyModule: {
            handleRequest: async (_req: Request, pathname: string) => {
              seenPaths.push(pathname)
              return new Response("console.log('ok');", {
                status: 200,
                headers: { "Content-Type": "application/javascript; charset=utf-8" },
              })
            },
          },
        },
        dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
        recordSecuritySignalFn: () => {},
        recordTrafficEventFn: () => true,
        logOpsEventFn: () => null,
      })

      const genericAsset = await handler(localReq("/anatomy-assets/app.js"))
      expect(genericAsset.status).toBe(200)
      expect(seenPaths).toContain("/anatomy-assets/app.js")

      process.env.LIFEOS_ANATOMY_ASSET_PREFIX = "/custom-atlas/"
      const customAsset = await handler(localReq("/custom-atlas/bundle.js"))
      expect(customAsset.status).toBe(200)
      expect(seenPaths).toContain("/custom-atlas/bundle.js")

      // Disabled anatomy module returns 404 module_disabled
      const disabledHandler = createPulseFetchHandler({
        config: makeConfig({ anatomy: false }),
        state: makeState(),
        stateDir: tempDir,
        modules: {},
        dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
        recordSecuritySignalFn: () => {},
        recordTrafficEventFn: () => true,
        logOpsEventFn: () => null,
      })
      const disabledResp = await disabledHandler(localReq("/anatomy-assets/app.js"))
      expect(disabledResp.status).toBe(404)
      expect(((await disabledResp.json()) as { code: string }).code).toBe("module_disabled")
    } finally {
      if (prevPrefix === undefined) delete process.env.LIFEOS_ANATOMY_ASSET_PREFIX
      else process.env.LIFEOS_ANATOMY_ASSET_PREFIX = prevPrefix
    }
  })

  test("HEAD falls back cleanly to GET for legacy GET-only modules without body", async () => {
    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      modules: {
        projectsModule: {
          handleRequest: async (req: Request) => {
            if (req.method !== "GET") return null
            return Response.json({ projects: ["a", "b"] })
          },
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: () => null,
    })

    const resp = await handler(localReq("/api/projects", { method: "HEAD" }))
    expect(resp.status).toBe(200)
    expect(await resp.text()).toBe("")
    expect(resp.headers.get("content-type")).toContain("application/json")
    expect(resp.headers.get("cache-control")).toBe("private, no-store")
  })

  test("logs http.slow with normalized route (never query string) and records traffic async without query/IP (F-140, F-141)", async () => {
    const opsLogs: OpsEventInput[] = []
    const trafficEvents: RecordTrafficInput[] = []

    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      slowHttpMs: 0, // force every request over 0ms to trigger http.slow
      modules: {
        wishesModule: {
          handleRequest: async () => Response.json({ id: 42 }),
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: (input) => {
        trafficEvents.push(input)
        return true
      },
      logOpsEventFn: (entry) => {
        opsLogs.push(entry)
        return 1
      },
    })

    const resp = await handler(localReq("/api/wishes/42?secret=topsecret&q=private"))
    expect(resp.status).toBe(200)

    // Wait a microtask tick for async traffic recording
    await Promise.resolve()

    const slowEvent = opsLogs.find((e) => e.eventType === "http.slow")
    expect(slowEvent).toBeDefined()
    expect(slowEvent?.route).toBe("/api/wishes/:id")
    expect(slowEvent?.route).not.toContain("secret")
    expect(slowEvent?.route).not.toContain("?")

    expect(trafficEvents.length).toBe(1)
    expect(trafficEvents[0]?.path).toBe("/api/wishes/:id")
    expect(trafficEvents[0]?.path).not.toContain("secret")
    expect(trafficEvents[0]?.visitorIdentity).toBe("local-principal")
  })
})

describe("slow-request log", () => {
  test("/api/usage/limits is exempt (it waits for a usage refresh on purpose); other usage routes are not", async () => {
    const opsLogs: OpsEventInput[] = []
    const handler = createPulseFetchHandler({
      config: makeConfig(),
      state: makeState(),
      stateDir: tempDir,
      slowHttpMs: 0,
      modules: {
        usageModule: {
          handleRequest: async () => Response.json({ ok: true }),
        },
      },
      dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      recordSecuritySignalFn: () => {},
      recordTrafficEventFn: () => true,
      logOpsEventFn: (entry) => {
        opsLogs.push(entry)
        return 1
      },
    })

    expect((await handler(localReq("/api/usage/limits?refresh=1"))).status).toBe(200)
    expect(opsLogs.filter((e) => e.eventType === "http.slow")).toEqual([])
    expect((await handler(localReq("/api/usage/summary"))).status).toBe(200)
    expect(opsLogs.filter((e) => e.eventType === "http.slow").map((e) => e.route)).toEqual(["/api/usage/summary"])
  })
})

describe("module registry, catalog registration, shutdown & background tick", () => {
  test("stopLoadedModules invokes stop() on all registered modules even if one throws (F-011)", async () => {
    const calls: string[] = []
    const registry: LoadedModuleEntry[] = [
      {
        name: "first",
        mod: {
          stop: async () => {
            calls.push("first")
          },
        },
      },
      {
        name: "failing",
        mod: {
          stop: async () => {
            calls.push("failing")
            throw new Error("boom during stop")
          },
        },
      },
      {
        name: "legacy-wiki",
        mod: {
          stopWiki: () => {
            calls.push("legacy-wiki")
          },
        },
      },
      {
        name: "last",
        mod: {
          stop: () => {
            calls.push("last")
          },
        },
      },
    ]

    const stopped = await stopLoadedModules(registry)
    expect(calls).toEqual(["first", "failing", "legacy-wiki", "last"])
    expect(stopped).toEqual(["first", "legacy-wiki", "last"])
  })

  test("registerLoadedModuleCatalogs collects get*McpTools and get*Operations and skips handler-less helpers", () => {
    const mockMod = {
      getDemoMcpTools: () => [
        {
          name: "demo_read",
          module: "demo",
          description: "Read demo",
          inputSchema: { type: "object" },
          handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
        },
      ],
      getVisibleMcpTools: () => [
        {
          name: "demo_read",
          module: "demo",
          description: "Public summary without handler",
          inputSchema: { type: "object" },
        },
      ],
      getDemoOperations: () => [
        {
          id: "demo.read",
          module: "demo",
          method: "GET",
          path: "/api/demo",
          scope: "read",
          confirm: false,
          summary: "Read demo",
          paramsSchema: {},
          handler: async () => ({ ok: true }),
        },
      ],
    }

    const res = registerLoadedModuleCatalogs([{ name: "demo", mod: mockMod }])
    expect(res).toEqual({ mcpTools: 1, operations: 1 })
    expect(listMcpTools().map((t) => t.name)).toContain("demo_read")
    expect(listOperations().map((o) => o.id)).toContain("demo.read")
  })

  test("buildHealthResponse reports degraded 503 when dashboard missing and includes all module health()", async () => {
    const resp = buildHealthResponse(
      makeState(),
      makeConfig(),
      [
        { name: "m1", mod: { health: () => ({ status: "healthy" }) } },
        { name: "m2", mod: { health: () => { throw new Error("oops") } } },
      ],
      () => ({ status: "missing", indexPath: "/none/index.html" }),
    )
    expect(resp.status).toBe(503)
    const body = (await resp.json()) as {
      status: string
      subsystems: Record<string, { status: string }>
    }
    expect(body.status).toBe("degraded")
    expect(body.subsystems.m1.status).toBe("healthy")
    expect(body.subsystems.m2.status).toBe("error")
  })

  test("runBackgroundTickOnce drains mail + runs automations every tick and syncs worklist every 5th tick", async () => {
    let recoverCount = 0
    let drainCount = 0
    let autoCount = 0
    let worklistCount = 0

    for (let tick = 1; tick <= 10; tick++) {
      await runBackgroundTickOnce({
        tickNumber: tick,
        stateDir: tempDir,
        recoverStaleFn: () => {
          recoverCount += 1
          return 0
        },
        drainHeldFn: async () => {
          drainCount += 1
          return {
            skippedQuietHours: false,
            recoveredStale: 0,
            processed: 0,
            sent: 0,
            unknown: 0,
            failed: 0,
            disabled: 0,
          }
        },
        automationsMod: {
          runAutomationsTick: async () => {
            autoCount += 1
          },
        },
        worklistMod: {
          runWorklistSyncTick: async () => {
            worklistCount += 1
          },
        },
      })
    }

    expect(recoverCount).toBe(10)
    expect(drainCount).toBe(10)
    expect(autoCount).toBe(10)
    expect(worklistCount).toBe(2)
  })
})

describe("Observability static MIME (.webmanifest), HEAD support & pages gate", () => {
  test("serves .webmanifest with application/manifest+json, supports HEAD, and gates /api/pages", async () => {
    const outDir = join(tempDir, "out")
    mkdirSync(outDir, { recursive: true })
    writeFileSync(
      join(outDir, "manifest.webmanifest"),
      JSON.stringify({ name: "LifeOS Pulse", display: "standalone" }),
      "utf-8",
    )

    startObservability({ enabled: true, dashboard_dir: outDir })

    // GET /manifest.webmanifest
    const getManifest = await handleObservabilityRequest(localReq("/manifest.webmanifest"))
    expect(getManifest).not.toBeNull()
    expect(getManifest!.status).toBe(200)
    expect(getManifest!.headers.get("content-type")).toBe("application/manifest+json")
    expect(await getManifest!.text()).toContain("LifeOS Pulse")

    // HEAD /manifest.webmanifest
    const headManifest = await handleObservabilityRequest(
      localReq("/manifest.webmanifest", { method: "HEAD" }),
    )
    expect(headManifest).not.toBeNull()
    expect(headManifest!.status).toBe(200)
    expect(headManifest!.headers.get("content-type")).toBe("application/manifest+json")
    expect(Number(headManifest!.headers.get("content-length"))).toBeGreaterThan(0)
    expect(await headManifest!.text()).toBe("")

    // /api/pages gated via modules option
    const disabledPages = await handleObservabilityRequest(
      localReq("/api/pages"),
      "/api/pages",
      { modules: { pages: false } },
    )
    expect(disabledPages).not.toBeNull()
    expect(disabledPages!.status).toBe(404)
  })
})

describe("real Wave 0-2 module wiring integration", () => {
  test("imports all Wave 1-2 modules, registers catalogs, serves real routes with security headers, and stops cleanly", async () => {
    const prevStateDir = process.env.LIFEOS_PULSE_STATE_DIR
    process.env.LIFEOS_PULSE_STATE_DIR = tempDir

    const [
      wishesMod,
      worklistMod,
      notificationsMod,
      jobsMod,
      trafficMod,
      privacyMod,
      securityMonitorMod,
      opsEventsMod,
      readinessMod,
      askMod,
      approvalsMod,
      dashboardsMod,
      automationsMod,
      workshopMod,
      docsPortalMod,
      mcpServerMod,
      mobileSummaryMod,
      searchMod,
      tabFreshnessMod,
    ] = await Promise.all([
      import("./modules/wishes"),
      import("./modules/worklist"),
      import("./modules/notifications"),
      import("./modules/jobs"),
      import("./modules/traffic"),
      import("./modules/privacy"),
      import("./modules/security-monitor"),
      import("./modules/ops-events"),
      import("./modules/readiness"),
      import("./modules/ask"),
      import("./modules/approvals"),
      import("./modules/dashboards"),
      import("./modules/automations"),
      import("./modules/workshop"),
      import("./modules/docs-portal"),
      import("./modules/mcp-server"),
      import("./modules/mobile-summary"),
      import("./modules/search"),
      import("./modules/tab-freshness"),
    ])

    const cfg = makeConfig()

    try {
      await notificationsMod.start({ stateDir: tempDir })
      wishesMod.start({ stateDir: tempDir })
      worklistMod.start({ stateDir: tempDir })
      await jobsMod.start({ stateDir: tempDir })
      await trafficMod.start({ stateDir: tempDir })
      privacyMod.setRuntimeConfigProvider(() => ({ modules: cfg.modules }))
      await privacyMod.start({ stateDir: tempDir })
      await securityMonitorMod.start({ stateDir: tempDir })
      await opsEventsMod.start({ stateDir: tempDir })
      await readinessMod.start()
      askMod.configureAskModule({ stateDir: tempDir, enabledModules: cfg.modules })
      await askMod.start()
      approvalsMod.configureApprovalsModule({ stateDir: tempDir })
      await approvalsMod.start()
      dashboardsMod.configureDashboardsModule({ stateDir: tempDir })
      await dashboardsMod.start()
      automationsMod.configureAutomationsModule({ stateDir: tempDir })
      await automationsMod.start()
      workshopMod.configureWorkshopModule({ stateDir: tempDir })
      await workshopMod.start()
      docsPortalMod.start({ stateDir: tempDir, enabledModules: cfg.modules })
      await mcpServerMod.start({
        stateDir: tempDir,
        enabledModules: cfg.modules,
        port: cfg.port,
        rateLimiter: null,
      })
      await mobileSummaryMod.start({
        stateDir: tempDir,
        enabledModules: () => cfg.modules,
        port: cfg.port,
      })
      await searchMod.start({ enabledModules: cfg.modules })
      await tabFreshnessMod.start()

      const registry: LoadedModuleEntry[] = [
        { name: "wishes", mod: wishesMod },
        { name: "worklist", mod: worklistMod },
        { name: "notifications", mod: notificationsMod },
        { name: "jobs", mod: jobsMod },
        { name: "traffic", mod: trafficMod },
        { name: "privacy", mod: privacyMod },
        { name: "security-monitor", mod: securityMonitorMod },
        { name: "ops-events", mod: opsEventsMod },
        { name: "readiness", mod: readinessMod },
        { name: "ask", mod: askMod },
        { name: "approvals", mod: approvalsMod },
        { name: "dashboards", mod: dashboardsMod },
        { name: "automations", mod: automationsMod },
        { name: "workshop", mod: workshopMod },
        { name: "docs-portal", mod: docsPortalMod },
        { name: "mcp", mod: mcpServerMod },
        { name: "mobile-summary", mod: mobileSummaryMod },
        { name: "search", mod: searchMod },
        { name: "tab-freshness", mod: tabFreshnessMod },
      ]

      const regResult = registerLoadedModuleCatalogs(registry)
      expect(regResult.mcpTools).toBeGreaterThanOrEqual(20)
      expect(regResult.operations).toBeGreaterThanOrEqual(15)

      const handler = createPulseFetchHandler({
        config: cfg,
        state: makeState(),
        stateDir: tempDir,
        loadedModules: registry,
        modules: {
          wishesModule: wishesMod,
          worklistModule: worklistMod,
          notificationsModule: notificationsMod,
          jobsModule: jobsMod,
          trafficModule: trafficMod,
          privacyModule: privacyMod,
          securityMonitorModule: securityMonitorMod,
          opsEventsModule: opsEventsMod,
          readinessModule: readinessMod,
          askModule: askMod,
          approvalsModule: approvalsMod,
          dashboardsModule: dashboardsMod,
          automationsModule: automationsMod,
          workshopModule: workshopMod,
          docsPortalModule: docsPortalMod,
          mcpServerModule: mcpServerMod,
          mobileSummaryModule: mobileSummaryMod,
          searchModule: searchMod,
          tabFreshnessModule: tabFreshnessMod,
        },
        dashboardHealthFn: () => ({ status: "ok", indexPath: "/mock/index.html" }),
      })

      const liveGetEndpoints = [
        "/healthz",
        "/api/config/modules",
        "/api/system/readonly",
        "/api/system/transparency",
        "/api/ops/events",
        "/api/operations",
        "/api/notifications",
        "/api/traffic/summary",
        "/api/ask/status",
        "/api/approvals/actions",
        "/api/dashboards/templates",
        "/api/automations",
        "/api/workshop",
        "/api/wishes",
        "/api/worklist/v1/tasks",
        "/api/tab-freshness?tab=telos",
        "/api/docs/portal",
        "/api/mobile/summary",
      ]

      for (const path of liveGetEndpoints) {
        const resp = await handler(localReq(path))
        expect(resp.status).toBe(200)
        expect(resp.headers.get("x-content-type-options")).toBe("nosniff")
        if (path.startsWith("/api/")) {
          expect(resp.headers.get("cache-control")).toBe("private, no-store")
        }
      }

      // /healthz reports health for every single one of the 19 registered modules
      const hJson = (await (await handler(localReq("/healthz"))).json()) as {
        subsystems: Record<string, unknown>
      }
      for (const entry of registry) {
        expect(hJson.subsystems[entry.name]).toBeDefined()
      }

      const stopped = await stopLoadedModules(registry)
      expect(stopped.length).toBe(registry.length)
    } finally {
      if (prevStateDir === undefined) delete process.env.LIFEOS_PULSE_STATE_DIR
      else process.env.LIFEOS_PULSE_STATE_DIR = prevStateDir
    }
  })
})
