#!/usr/bin/env bun
/**
 * RouteAudit.ts — Static and live route & latency audit for LifeOS Observability + Pulse.
 *
 * (a) Static mode (always runs):
 *   1. Discovers all `Observability/src/app/.../page.tsx` routes.
 *   2. Verifies every route is registered in `PULSE/lib/nav-manifest.ts`
 *      (`NAV_ENTRIES` or `HIDDEN_ROUTES`).
 *   3. When `Observability/out/` exists, verifies every route's exported `.html`
 *      file exists and does NOT contain `__next_error__`.
 *
 * (b) Live mode (`--live`):
 *   - Probes `/healthz`, `/api/config/modules`, `/robots.txt`, active pages,
 *     and core APIs against `--base`.
 *   - Measures latency (ms) and fails on 5xx, error responses, or latency / p95
 *     exceeding `--threshold` ms.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/RouteAudit.ts [--out <dir>] [--app <dir>] [--live] [--base http://127.0.0.1:31337] [--threshold 500] [--json]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import {
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  findManifestEntry,
} from "../PULSE/lib/nav-manifest.ts"

export interface StaticAuditOptions {
  appDir?: string
  outDir?: string
  requireOutDir?: boolean
}

export interface StaticRouteCheck {
  route: string
  inManifest: boolean
  htmlPath: string | null
  htmlExists: boolean
  hasNextError: boolean
}

export interface StaticAuditReport {
  appDir: string
  outDir: string
  outDirExists: boolean
  routesChecked: number
  manifestMissing: string[]
  missingHtml: string[]
  nextErrorRoutes: string[]
  routes: StaticRouteCheck[]
  ok: boolean
  errors: string[]
}

export interface LiveProbeResult {
  path: string
  kind: "core" | "page" | "api"
  status: number | null
  durationMs: number
  ok: boolean
  error?: string
}

export interface LiveAuditOptions {
  baseUrl?: string
  thresholdMs?: number
  routes?: string[]
  fetchFn?: typeof fetch
  timeoutMs?: number
}

export interface LiveAuditReport {
  baseUrl: string
  thresholdMs: number
  probesCount: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  failedProbes: LiveProbeResult[]
  slowProbes: LiveProbeResult[]
  probes: LiveProbeResult[]
  ok: boolean
  errors: string[]
}

export interface RouteAuditReport {
  ok: boolean
  checkedAt: string
  staticAudit: StaticAuditReport
  liveAudit?: LiveAuditReport
}

export interface ParsedRouteAuditArgs {
  outDir?: string
  outDirExplicit: boolean
  appDir?: string
  live: boolean
  baseUrl: string
  thresholdMs: number
  json: boolean
  help: boolean
}

const DEFAULT_BASE_URL = "http://127.0.0.1:31337"
const DEFAULT_THRESHOLD_MS = 500
const PAGE_FILE_RE = /^page\.(?:tsx|ts|jsx|js)$/

const KNOWN_MANIFEST_ROUTES = new Set<string>([
  ...NAV_ENTRIES.map((e) => e.href),
  ...HIDDEN_ROUTES.map((r) => r.href),
])

function defaultObservabilityDir(): string {
  return resolve(import.meta.dir, "..", "PULSE", "Observability")
}

export function discoverAppRoutes(appDir: string): string[] {
  const absApp = resolve(appDir)
  if (!existsSync(absApp)) return []

  const routes = new Set<string>()

  const visit = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        // Skip private Next folders (_components, etc.) and API route folders
        if (entry.name.startsWith("_") || entry.name === "api") continue
        visit(full)
      } else if (entry.isFile() && PAGE_FILE_RE.test(entry.name)) {
        const relDir = relative(absApp, dir)
        const segments = relDir
          .split(/[\\/]+/)
          .filter(Boolean)
          .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")))
        const route = segments.length === 0 ? "/" : `/${segments.join("/")}`
        routes.add(route)
      }
    }
  }

  visit(absApp)
  return Array.from(routes).sort()
}

export function resolveStaticHtmlPath(outDir: string, route: string): string | null {
  const absOut = resolve(outDir)
  if (route === "/") {
    const indexHtml = join(absOut, "index.html")
    return existsSync(indexHtml) ? indexHtml : null
  }
  const rel = route.replace(/^\/+/, "")
  const directHtml = join(absOut, `${rel}.html`)
  if (existsSync(directHtml)) return directHtml
  const nestedIndex = join(absOut, rel, "index.html")
  if (existsSync(nestedIndex)) return nestedIndex
  return null
}

export function runStaticRouteAudit(opts?: StaticAuditOptions): StaticAuditReport {
  const obsDir = defaultObservabilityDir()
  const appDir = resolve(opts?.appDir ?? join(obsDir, "src", "app"))
  const outDir = resolve(opts?.outDir ?? join(obsDir, "out"))
  const outDirExists = existsSync(outDir)

  const discovered = discoverAppRoutes(appDir)
  const manifestMissing: string[] = []
  const missingHtml: string[] = []
  const nextErrorRoutes: string[] = []
  const routes: StaticRouteCheck[] = []
  const errors: string[] = []

  if (!existsSync(appDir)) {
    errors.push(`App directory not found: ${appDir}`)
  } else if (discovered.length === 0) {
    errors.push(`No page.tsx routes found in ${appDir}`)
  }

  if (opts?.requireOutDir && !outDirExists) {
    errors.push(`Static export directory not found: ${outDir}`)
  }

  for (const route of discovered) {
    const inManifest = KNOWN_MANIFEST_ROUTES.has(route)
    if (!inManifest) manifestMissing.push(route)

    let htmlPath: string | null = null
    let htmlExists = false
    let hasNextError = false

    if (outDirExists) {
      htmlPath = resolveStaticHtmlPath(outDir, route)
      htmlExists = htmlPath !== null
      if (!htmlExists) {
        missingHtml.push(route)
      } else {
        try {
          const content = readFileSync(htmlPath!, "utf-8")
          if (content.includes("__next_error__")) {
            hasNextError = true
            nextErrorRoutes.push(route)
          }
        } catch (err) {
          errors.push(
            `Failed to read ${htmlPath}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }

    routes.push({
      route,
      inManifest,
      htmlPath,
      htmlExists,
      hasNextError,
    })
  }

  if (manifestMissing.length > 0) {
    errors.push(`Routes missing from nav-manifest.ts: ${manifestMissing.join(", ")}`)
  }
  if (missingHtml.length > 0) {
    errors.push(`Routes missing exported HTML in ${outDir}: ${missingHtml.join(", ")}`)
  }
  if (nextErrorRoutes.length > 0) {
    errors.push(`Routes containing __next_error__ in exported HTML: ${nextErrorRoutes.join(", ")}`)
  }

  return {
    appDir,
    outDir,
    outDirExists,
    routesChecked: discovered.length,
    manifestMissing,
    missingHtml,
    nextErrorRoutes,
    routes,
    ok: errors.length === 0,
    errors,
  }
}

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))
  return Math.round(sorted[idx]! * 10) / 10
}

export async function runLiveRouteAudit(opts?: LiveAuditOptions): Promise<LiveAuditReport> {
  const baseUrl = (opts?.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
  const thresholdMs = Math.max(1, opts?.thresholdMs ?? DEFAULT_THRESHOLD_MS)
  const timeoutMs = Math.max(500, opts?.timeoutMs ?? Math.max(5_000, thresholdMs * 4))
  const fetchFn = opts?.fetchFn ?? fetch

  const probes: LiveProbeResult[] = []
  let enabledModules: Record<string, boolean> | null = null

  const probe = async (
    path: string,
    kind: LiveProbeResult["kind"],
    parseJson = false,
  ): Promise<unknown> => {
    const start = performance.now()
    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      })
      const durationMs = Math.round((performance.now() - start) * 10) / 10
      let parsed: unknown = null
      if (parseJson && res.ok) {
        try {
          parsed = await res.json()
        } catch {
          parsed = null
        }
      } else {
        // Drain body cleanly to free socket
        await res.arrayBuffer().catch(() => {})
      }

      const statusOk = kind === "core" ? res.status === 200 : res.status >= 200 && res.status < 400
      const ok = statusOk && res.status < 500 && durationMs <= thresholdMs
      probes.push({
        path,
        kind,
        status: res.status,
        durationMs,
        ok,
        ...(res.status >= 500
          ? { error: `HTTP ${res.status}` }
          : !statusOk
            ? { error: `Unexpected HTTP ${res.status}` }
            : durationMs > thresholdMs
              ? { error: `Exceeded threshold (${durationMs}ms > ${thresholdMs}ms)` }
              : {}),
      })
      return parsed
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 10) / 10
      probes.push({
        path,
        kind,
        status: null,
        durationMs,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  // 1. Core endpoints
  await probe("/healthz", "core")
  const modPayload = (await probe("/api/config/modules", "core", true)) as
    | { modules?: Record<string, boolean> }
    | Record<string, boolean>
    | null
  if (modPayload && typeof modPayload === "object") {
    if ("modules" in modPayload && modPayload.modules && typeof modPayload.modules === "object") {
      enabledModules = modPayload.modules as Record<string, boolean>
    } else {
      const map: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(modPayload)) {
        if (typeof v === "boolean") map[k] = v
      }
      if (Object.keys(map).length > 0) enabledModules = map
    }
  }
  await probe("/robots.txt", "core")

  // 2. Active pages
  const candidateRoutes =
    opts?.routes ??
    NAV_ENTRIES.map((e) => e.href)

  for (const route of candidateRoutes) {
    const manifestEntry = findManifestEntry(route)
    if (manifestEntry?.module && enabledModules && enabledModules[manifestEntry.module] === false) {
      continue
    }
    await probe(route, "page")
  }

  // 3. Core APIs
  const coreApis = [
    "/api/freshness/summary",
    "/api/tab-freshness?tab=telos",
    "/api/readiness",
  ]
  for (const apiPath of coreApis) {
    await probe(apiPath, "api")
  }

  const durations = probes.map((p) => p.durationMs)
  const p50Ms = percentile(durations, 50)
  const p95Ms = percentile(durations, 95)
  const maxMs = durations.length > 0 ? Math.max(...durations) : 0

  const failedProbes = probes.filter(
    (p) => p.status === null || p.status >= 500 || (p.kind === "core" && p.status !== 200) || p.status >= 400,
  )
  const slowProbes = probes.filter((p) => p.durationMs > thresholdMs)
  const errors: string[] = []

  for (const f of failedProbes) {
    errors.push(`${f.path}: ${f.error ?? `HTTP ${f.status}`}`)
  }
  if (p95Ms > thresholdMs) {
    errors.push(`p95 latency ${p95Ms}ms exceeds threshold ${thresholdMs}ms`)
  }
  for (const s of slowProbes) {
    errors.push(`${s.path}: ${s.durationMs}ms exceeds threshold ${thresholdMs}ms`)
  }

  return {
    baseUrl,
    thresholdMs,
    probesCount: probes.length,
    p50Ms,
    p95Ms,
    maxMs,
    failedProbes,
    slowProbes,
    probes,
    ok: errors.length === 0,
    errors,
  }
}

export function parseRouteAuditArgs(argv: string[]): ParsedRouteAuditArgs {
  const out: ParsedRouteAuditArgs = {
    outDirExplicit: false,
    live: false,
    baseUrl: DEFAULT_BASE_URL,
    thresholdMs: DEFAULT_THRESHOLD_MS,
    json: false,
    help: false,
  }

  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1]
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--help" || arg === "-h") {
      out.help = true
    } else if (arg === "--live") {
      out.live = true
    } else if (arg === "--json") {
      out.json = true
    } else if (arg === "--out") {
      out.outDir = resolve(nextVal(i, arg))
      out.outDirExplicit = true
      i += 1
    } else if (arg.startsWith("--out=")) {
      out.outDir = resolve(arg.slice("--out=".length))
      out.outDirExplicit = true
    } else if (arg === "--app") {
      out.appDir = resolve(nextVal(i, arg))
      i += 1
    } else if (arg.startsWith("--app=")) {
      out.appDir = resolve(arg.slice("--app=".length))
    } else if (arg === "--base") {
      out.baseUrl = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--base=")) {
      out.baseUrl = arg.slice("--base=".length)
    } else if (arg === "--threshold") {
      const n = Number(nextVal(i, arg))
      if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --threshold value")
      out.thresholdMs = n
      i += 1
    } else if (arg.startsWith("--threshold=")) {
      const n = Number(arg.slice("--threshold=".length))
      if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --threshold value")
      out.thresholdMs = n
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return out
}

export function formatRouteAuditReport(report: RouteAuditReport): string {
  const lines: string[] = [
    `LifeOS RouteAudit — ${report.ok ? "OK" : "FAILED"} (${report.checkedAt})`,
    `  Static: ${report.staticAudit.routesChecked} routes checked` +
      (report.staticAudit.outDirExists ? ` · out/ verified` : ` · out/ not built`),
  ]
  for (const err of report.staticAudit.errors) {
    lines.push(`    FAIL: ${err}`)
  }
  if (report.liveAudit) {
    lines.push(
      `  Live (${report.liveAudit.baseUrl}): ${report.liveAudit.probesCount} probes · p50=${report.liveAudit.p50Ms}ms p95=${report.liveAudit.p95Ms}ms max=${report.liveAudit.maxMs}ms (threshold ${report.liveAudit.thresholdMs}ms)`,
    )
    for (const err of report.liveAudit.errors) {
      lines.push(`    FAIL: ${err}`)
    }
  }
  return lines.join("\n")
}

export async function executeRouteAuditCli(
  argv: string[],
  overrides?: { fetchFn?: typeof fetch },
): Promise<{ exitCode: number; output: string; report?: RouteAuditReport }> {
  const parsed = parseRouteAuditArgs(argv)
  if (parsed.help) {
    return {
      exitCode: 0,
      output:
        "Usage: bun LifeOS/install/LIFEOS/TOOLS/RouteAudit.ts [--out <dir>] [--app <dir>] [--live] [--base http://127.0.0.1:31337] [--threshold 500] [--json]",
    }
  }

  const staticAudit = runStaticRouteAudit({
    appDir: parsed.appDir,
    outDir: parsed.outDir,
    requireOutDir: parsed.outDirExplicit,
  })

  let liveAudit: LiveAuditReport | undefined
  if (parsed.live) {
    liveAudit = await runLiveRouteAudit({
      baseUrl: parsed.baseUrl,
      thresholdMs: parsed.thresholdMs,
      routes: staticAudit.routes.map((r) => r.route),
      fetchFn: overrides?.fetchFn,
    })
  }

  const ok = staticAudit.ok && (liveAudit ? liveAudit.ok : true)
  const report: RouteAuditReport = {
    ok,
    checkedAt: new Date().toISOString(),
    staticAudit,
    ...(liveAudit ? { liveAudit } : {}),
  }

  const output = parsed.json ? JSON.stringify(report, null, 2) : formatRouteAuditReport(report)
  return { exitCode: ok ? 0 : 1, output, report }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  executeRouteAuditCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      console.log(output)
      process.exit(exitCode)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
