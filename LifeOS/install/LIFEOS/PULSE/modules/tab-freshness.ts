/**
 * Pulse Tab Freshness Module v2
 *
 * Universal per-tab data-source freshness for the Pulse dashboard. Each tab in
 * the AppHeader consumes a known set of files / directories on disk; this
 * module maps `tabId → SourceSpec[]` of source paths and exposes:
 *
 *   GET /api/tab-freshness?tab=<id>
 *
 * Returns a payload shaped to match the FreshnessIndicator / TabFreshnessPill
 * `FreshnessData` interface:
 *
 *   {
 *     tabId: "telos",
 *     dataDate: "2026-12-16",
 *     label: "3 of 5 sources dated",
 *     daysOld: 0,
 *     tier: "fresh" | "aging" | "stale" | "unknown",
 *     perFile: [{ name, date, source }],
 *   }
 *
 * Tier mapping: ≤7d fresh · ≤30d aging · >30d stale · null unknown.
 *
 * Unregistered tabs and tabs whose source files do not yet exist return
 * `tier: "unknown"` with HTTP 200 — never 404/500, so the client pill stays
 * resilient across all routes.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { resolvePulseStateDir } from "../lib/crypto.ts"
import { errorResponse } from "../lib/security-headers.ts"

export interface SourceSpec {
  /** Display name shown in tooltip (short — under 30 chars). */
  name: string
  /** Absolute path on disk. */
  path: string
  /** When `true`, expand to direct text/config children at runtime. */
  expand?: boolean
}

export interface TabFreshnessRoots {
  homeDir: string
  claudeDir: string
  lifeosDir: string
  userDir: string
  memoryDir: string
  pulseDir: string
  pulseStateDir: string
  servicesDir?: string
  travelPath?: string
  xLikesDbPath?: string
  anatomyDistDir?: string
}

export interface FreshnessFilePayload {
  name: string
  date: string | null
  source: "state" | "content" | "filename" | "mtime" | "unknown"
}

export interface FreshnessPayload {
  tabId: string
  dataDate: string | null
  label: string
  daysOld: number | null
  tier: "fresh" | "aging" | "stale" | "unknown"
  perFile: FreshnessFilePayload[]
}

const EXPANDABLE_SUFFIXES = [".md", ".json", ".jsonl", ".yaml", ".yml", ".toml"]

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const

export function resolveTabFreshnessRoots(
  overrides?: Partial<TabFreshnessRoots>,
): TabFreshnessRoots {
  const homeDir = overrides?.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const claudeDir = overrides?.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude")
  const lifeosDir = overrides?.lifeosDir ?? process.env.LIFEOS_DIR ?? join(claudeDir, "LIFEOS")
  const userDir = overrides?.userDir ?? join(lifeosDir, "USER")
  const memoryDir = overrides?.memoryDir ?? join(lifeosDir, "MEMORY")
  const pulseDir = overrides?.pulseDir ?? join(lifeosDir, "PULSE")
  const pulseStateDir =
    overrides?.pulseStateDir ??
    (overrides?.pulseDir || overrides?.lifeosDir || overrides?.claudeDir || overrides?.homeDir
      ? join(pulseDir, "state")
      : resolvePulseStateDir())

  const customRoot = Boolean(
    overrides?.homeDir || overrides?.claudeDir || overrides?.lifeosDir || overrides?.userDir,
  )

  const servicesDir =
    overrides?.servicesDir ??
    (!customRoot && process.env.LIFEOS_SERVICES_DIR
      ? resolve(process.env.LIFEOS_SERVICES_DIR)
      : !customRoot && process.env.PERSONAL_SKILLS_DIR
        ? resolve(process.env.PERSONAL_SKILLS_DIR)
        : join(userDir, "SERVICES"))

  const travelPath =
    overrides?.travelPath ??
    (!customRoot && process.env.LIFEOS_TRAVEL_PATH
      ? resolve(process.env.LIFEOS_TRAVEL_PATH)
      : join(userDir, "TRAVEL", "travel.json"))

  const xLikesDbPath =
    overrides?.xLikesDbPath ??
    (!customRoot && process.env.LIFEOS_X_LIKES_DB
      ? resolve(process.env.LIFEOS_X_LIKES_DB)
      : join(memoryDir, "DATA", "x-likes.sqlite"))

  const anatomyDistDir =
    overrides?.anatomyDistDir ??
    (!customRoot && process.env.LIFEOS_ANATOMY_DIST
      ? resolve(process.env.LIFEOS_ANATOMY_DIST)
      : join(userDir, "DATA", "anatomy-atlas"))

  return {
    homeDir,
    claudeDir,
    lifeosDir,
    userDir,
    memoryDir,
    pulseDir,
    pulseStateDir,
    servicesDir,
    travelPath,
    xLikesDbPath,
    anatomyDistDir,
  }
}

export function buildRegistry(roots: TabFreshnessRoots): Record<string, SourceSpec[]> {
  const telosDir = join(roots.userDir, "TELOS")
  const wishesDb = join(roots.pulseStateDir, "wishes.sqlite")
  const opsDb = join(roots.pulseStateDir, "ops.sqlite")
  const aiStudioDb = join(roots.pulseStateDir, "ai-studio.sqlite")
  const pulseStateJson = join(roots.pulseStateDir, "state.json")
  const pulseToml = join(roots.pulseDir, "PULSE.toml")
  const pulseUserToml = join(roots.userDir, "CONFIG", "PULSE.user.toml")

  const xLikesSpecs: SourceSpec[] = [
    { name: "x-likes.sqlite", path: roots.xLikesDbPath ?? join(roots.memoryDir, "DATA", "x-likes.sqlite") },
  ]

  return {
    home: [
      { name: "state.json", path: pulseStateJson },
      { name: "TELOS/", path: telosDir, expand: true },
      { name: "PROJECTS.md", path: join(roots.userDir, "PROJECTS.md") },
    ],
    life: [
      { name: "TELOS/", path: telosDir, expand: true },
      { name: "HEALTH/", path: join(roots.userDir, "HEALTH"), expand: true },
      { name: "state.json", path: pulseStateJson },
    ],
    telos: [
      { name: "TELOS.md", path: join(telosDir, "TELOS.md") },
      { name: "PRINCIPAL_TELOS.md", path: join(telosDir, "PRINCIPAL_TELOS.md") },
      { name: "LIFEOS_STATE.json", path: join(telosDir, "LIFEOS_STATE.json") },
      { name: "CURRENT_STATE/", path: join(telosDir, "CURRENT_STATE"), expand: true },
      { name: "IDEAL_STATE/", path: join(telosDir, "IDEAL_STATE"), expand: true },
    ],
    work: [
      { name: "STATE/work.json", path: join(roots.memoryDir, "STATE", "work.json") },
      { name: "work-cache.json", path: join(roots.pulseStateDir, "work-cache.json") },
      { name: "WORK/config.yaml", path: join(roots.userDir, "WORK", "config.yaml") },
      { name: "PROJECTS.md", path: join(roots.userDir, "PROJECTS.md") },
    ],
    health: [
      { name: "HEALTH/", path: join(roots.userDir, "HEALTH"), expand: true },
      { name: "IDEAL_STATE/HEALTH.md", path: join(telosDir, "IDEAL_STATE", "HEALTH.md") },
    ],
    finances: [
      { name: "FINANCES/", path: join(roots.userDir, "FINANCES"), expand: true },
      { name: "IDEAL_STATE/MONEY.md", path: join(telosDir, "IDEAL_STATE", "MONEY.md") },
    ],
    business: [
      { name: "BUSINESS/", path: join(roots.userDir, "BUSINESS"), expand: true },
    ],
    growth: [
      { name: "GROWTH/", path: join(roots.userDir, "GROWTH"), expand: true },
      { name: "STATE/growth.json", path: join(roots.memoryDir, "STATE", "growth.json") },
    ],
    local: [
      { name: "LOCAL/", path: join(roots.userDir, "LOCAL"), expand: true },
      { name: "PRINCIPAL_IDENTITY.md", path: join(roots.userDir, "PRINCIPAL", "PRINCIPAL_IDENTITY.md") },
    ],
    knowledge: [
      { name: "KNOWLEDGE/", path: join(roots.memoryDir, "KNOWLEDGE"), expand: true },
    ],
    hooks: [
      { name: "hooks/", path: join(roots.claudeDir, "hooks"), expand: true },
      { name: "settings.json", path: join(roots.claudeDir, "settings.json") },
    ],
    algorithm: [
      { name: "ALGORITHM/", path: join(roots.lifeosDir, "ALGORITHM"), expand: true },
      { name: "RULES/", path: join(roots.lifeosDir, "RULES"), expand: true },
      { name: "LIFEOS_SYSTEM_PROMPT.md", path: join(roots.lifeosDir, "LIFEOS_SYSTEM_PROMPT.md") },
      { name: "OPERATIONAL_RULES.md", path: join(roots.userDir, "CONFIG", "OPERATIONAL_RULES.md") },
    ],
    skills: [
      { name: "skills/", path: join(roots.claudeDir, "skills"), expand: true },
    ],
    agents: [
      { name: "agents/", path: join(roots.claudeDir, "agents"), expand: true },
    ],
    docs: [
      { name: "DOCUMENTATION/", path: join(roots.lifeosDir, "DOCUMENTATION"), expand: true },
      { name: "portal/state.json", path: join(roots.lifeosDir, "DOCUMENTATION", "portal", "state.json") },
    ],
    arbol: [
      { name: "USER/CUSTOMIZATIONS/ARBOL/", path: join(roots.userDir, "CUSTOMIZATIONS", "ARBOL"), expand: true },
    ],
    security: [
      { name: "USER/SECURITY/", path: join(roots.userDir, "SECURITY"), expand: true },
      { name: "ops.sqlite", path: opsDb },
    ],
    performance: [
      { name: "MEMORY/OBSERVABILITY/", path: join(roots.memoryDir, "OBSERVABILITY"), expand: true },
    ],
    synapse: [
      { name: "KNOWLEDGE/Ideas/", path: join(roots.memoryDir, "KNOWLEDGE", "Ideas"), expand: true },
      { name: "_X/State/", path: join(roots.claudeDir, "skills", "_X", "State") },
    ],
    ledger: [
      { name: "SYSTEMUPDATES/index.json", path: join(roots.memoryDir, "SYSTEMUPDATES", "index.json") },
      { name: "SYSTEMUPDATES/deploys.jsonl", path: join(roots.memoryDir, "SYSTEMUPDATES", "deploys.jsonl") },
      { name: "VERSION", path: join(roots.lifeosDir, "VERSION") },
      { name: "STATE/integrity/", path: join(roots.memoryDir, "STATE", "integrity"), expand: true },
    ],
    assistant: [
      { name: "DA_IDENTITY.md", path: join(roots.userDir, "DIGITAL_ASSISTANT", "DA_IDENTITY.md") },
      { name: "PRINCIPAL_IDENTITY.md", path: join(roots.userDir, "PRINCIPAL", "PRINCIPAL_IDENTITY.md") },
    ],
    gear: [
      { name: "GEAR.md", path: join(roots.userDir, "GEAR.md") },
    ],
    atlas: [
      { name: "atlas/snapshot.json", path: join(roots.homeDir, ".local", "state", "lifeos", "atlas", "snapshot.json") },
      { name: "atlas/atlas.db", path: join(roots.homeDir, ".local", "state", "lifeos", "atlas", "atlas.db") },
    ],
    // ── Added in v2: all missing existing and new LifeOS surfaces ──
    services: [
      { name: "SERVICES/plugins/", path: join(roots.servicesDir ?? join(roots.userDir, "SERVICES"), "plugins"), expand: true },
    ],
    "x-likes": xLikesSpecs,
    xlikes: xLikesSpecs,
    travel: [
      { name: "TRAVEL/travel.json", path: roots.travelPath ?? join(roots.userDir, "TRAVEL", "travel.json") },
    ],
    anatomy: [
      { name: "anatomy/index.html", path: join(roots.anatomyDistDir ?? join(roots.userDir, "DATA", "anatomy-atlas"), "index.html") },
      { name: "MEMORY/anatomy/index.html", path: join(roots.memoryDir, "DATA", "anatomy-atlas", "index.html") },
    ],
    voice: [
      { name: "VOICE_INBOX/config.json", path: join(roots.userDir, "VOICE_INBOX", "config.json") },
      { name: "VOICE_INBOX/", path: join(roots.userDir, "VOICE_INBOX"), expand: true },
      { name: "STATE/voice.json", path: join(roots.memoryDir, "STATE", "voice.json") },
    ],
    harness: [
      { name: "USER/CONTINUOUS/", path: join(roots.userDir, "CONTINUOUS"), expand: true },
      { name: "DECISIONS_MEMORY.md", path: join(roots.userDir, "PRINCIPAL", "DECISIONS_MEMORY.md") },
      { name: "CONTINUOUS/runs.jsonl", path: join(roots.memoryDir, "CONTINUOUS", "runs.jsonl") },
    ],
    pages: [
      { name: "CONFIG/pages.yaml", path: join(roots.userDir, "CONFIG", "pages.yaml") },
    ],
    wishes: [
      { name: "wishes.sqlite", path: wishesDb },
    ],
    worklist: [
      { name: "wishes.sqlite", path: wishesDb },
      { name: "work-cache.json", path: join(roots.pulseStateDir, "work-cache.json") },
    ],
    dashboards: [
      { name: "ai-studio.sqlite", path: aiStudioDb },
    ],
    automations: [
      { name: "ai-studio.sqlite", path: aiStudioDb },
    ],
    workshop: [
      { name: "ai-studio.sqlite", path: aiStudioDb },
      { name: "workshop/limits.ts", path: join(roots.pulseDir, "workshop", "limits.ts") },
    ],
    jobs: [
      { name: "ops.sqlite", path: opsDb },
      { name: "state.json", path: pulseStateJson },
      { name: "PULSE.toml", path: pulseToml },
    ],
    traffic: [
      { name: "ops.sqlite", path: opsDb },
    ],
    approvals: [
      { name: "ai-studio.sqlite", path: aiStudioDb },
    ],
    privacy: [
      { name: "PULSE.toml", path: pulseToml },
      { name: "PULSE.user.toml", path: pulseUserToml },
    ],
    shortcuts: [
      { name: "lib/nav-manifest.ts", path: join(roots.pulseDir, "lib", "nav-manifest.ts") },
    ],
    books: [
      { name: "BOOKS.md", path: join(roots.userDir, "BOOKS.md") },
      { name: "KNOWLEDGE/Books/", path: join(roots.memoryDir, "KNOWLEDGE", "Books"), expand: true },
    ],
    conduit: [
      { name: "STATE/conduit.json", path: join(roots.memoryDir, "STATE", "conduit.json") },
      { name: "USER/CONDUIT/", path: join(roots.userDir, "CONDUIT"), expand: true },
      { name: "OBSERVABILITY/conduit.jsonl", path: join(roots.memoryDir, "OBSERVABILITY", "conduit.jsonl") },
    ],
    bunker: [
      { name: "PULSE/Bunker/", path: join(roots.pulseDir, "Bunker"), expand: true },
      { name: "USER/BUNKER/", path: join(roots.userDir, "BUNKER"), expand: true },
    ],
    upgrades: [
      { name: "STATE/upgrades.json", path: join(roots.memoryDir, "STATE", "upgrades.json") },
      { name: "USER/UPGRADES/", path: join(roots.userDir, "UPGRADES"), expand: true },
      { name: "MEMORY/UPGRADES/", path: join(roots.memoryDir, "UPGRADES"), expand: true },
    ],
    hypotheses: [
      { name: "USER/HYPOTHESES/", path: join(roots.userDir, "HYPOTHESES"), expand: true },
      { name: "STATE/hypotheses.json", path: join(roots.memoryDir, "STATE", "hypotheses.json") },
    ],
    usage: [
      { name: "OBSERVABILITY/usage.jsonl", path: join(roots.memoryDir, "OBSERVABILITY", "usage.jsonl") },
      { name: "usage-cache.json", path: join(roots.pulseStateDir, "usage-cache.json") },
      { name: "STATE/usage.json", path: join(roots.memoryDir, "STATE", "usage.json") },
    ],
    content: [
      { name: "USER/CONTENT/", path: join(roots.userDir, "CONTENT"), expand: true },
      { name: "MEMORY/CONTENT/", path: join(roots.memoryDir, "CONTENT"), expand: true },
    ],
    memory: [
      { name: "USER/PRINCIPAL/", path: join(roots.userDir, "PRINCIPAL"), expand: true },
      { name: "USER/SETUP/", path: join(roots.userDir, "SETUP"), expand: true },
      { name: "MEMORY/STATE/", path: join(roots.memoryDir, "STATE"), expand: true },
    ],
    air: [
      { name: "STATE/air.json", path: join(roots.memoryDir, "STATE", "air.json") },
      { name: "USER/AIR/", path: join(roots.userDir, "AIR"), expand: true },
    ],
  }
}

export const REGISTRY: Record<string, SourceSpec[]> = buildRegistry(resolveTabFreshnessRoots())

export function getRegisteredTabs(): string[] {
  return Object.keys(REGISTRY).sort()
}

// ── Module state ──

const MODULE_NAME = "tab-freshness"

interface ModuleState {
  running: boolean
  startedAt: Date | null
  cache: Map<string, { payload: FreshnessPayload; expiresAt: number }>
}

const state: ModuleState = {
  running: false,
  startedAt: null,
  cache: new Map(),
}

const CACHE_TTL_MS = 60_000

// ── Helpers ──

interface ResolvedSource {
  name: string
  path: string
  exists: boolean
  mtime: Date | null
}

function resolveSpec(spec: SourceSpec): ResolvedSource[] {
  if (!existsSync(spec.path)) {
    return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
  }
  let stat
  try {
    stat = statSync(spec.path)
  } catch {
    return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
  }
  if (spec.expand && stat.isDirectory()) {
    const out: ResolvedSource[] = []
    let entries: string[] = []
    try {
      entries = readdirSync(spec.path).filter((e) =>
        EXPANDABLE_SUFFIXES.some((suffix) => e.toLowerCase().endsWith(suffix)),
      )
    } catch {
      return [{ name: spec.name, path: spec.path, exists: false, mtime: null }]
    }
    for (const e of entries) {
      const p = join(spec.path, e)
      try {
        const s = statSync(p)
        if (s.isFile()) {
          out.push({
            name: `${spec.name.replace(/\/$/, "")}/${e}`,
            path: p,
            exists: true,
            mtime: s.mtime,
          })
        }
      } catch {
        // ignore single-file failure
      }
    }
    if (out.length === 0) {
      return [{ name: spec.name, path: spec.path, exists: true, mtime: stat.mtime }]
    }
    return out
  }
  return [{ name: spec.name, path: spec.path, exists: true, mtime: stat.mtime }]
}

function readFrontmatterDate(filePath: string): Date | null {
  try {
    const content = readFileSync(filePath, "utf-8")
    if (!content.startsWith("---")) return null
    const end = content.indexOf("\n---", 3)
    if (end < 0) return null
    const fm = content.slice(0, end)
    const reviewed = fm.match(/^last_reviewed:\s*([^\s\n]+)/m)
    if (reviewed) {
      const d = new Date(reviewed[1])
      if (!isNaN(d.getTime())) return d
    }
    const updated = fm.match(/^last_updated:\s*([^\s\n]+)/m)
    if (updated) {
      const d = new Date(updated[1])
      if (!isNaN(d.getTime())) return d
    }
    return null
  } catch {
    return null
  }
}

function tierFromDays(daysOld: number | null): "fresh" | "aging" | "stale" | "unknown" {
  if (daysOld == null) return "unknown"
  if (daysOld <= 7) return "fresh"
  if (daysOld <= 30) return "aging"
  return "stale"
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export function computeTabFreshness(
  tabId: string,
  rootOverrides?: Partial<TabFreshnessRoots>,
  nowMs = Date.now(),
): FreshnessPayload {
  const registry = rootOverrides ? buildRegistry(resolveTabFreshnessRoots(rootOverrides)) : REGISTRY
  const specs = registry[tabId]
  if (!specs) {
    return {
      tabId,
      dataDate: null,
      label: "no data sources registered",
      daysOld: null,
      tier: "unknown",
      perFile: [],
    }
  }
  const resolved = specs.flatMap((s) => resolveSpec(s))
  const perFile: FreshnessFilePayload[] = []
  let mostRecent: Date | null = null
  let anyExist = false
  for (const r of resolved) {
    if (!r.exists || !r.mtime) {
      perFile.push({ name: r.name, date: null, source: "unknown" })
      continue
    }
    anyExist = true
    const fmDate = r.path.endsWith(".md") ? readFrontmatterDate(r.path) : null
    const effective = fmDate ?? r.mtime
    perFile.push({
      name: r.name,
      date: isoDate(effective),
      source: fmDate ? "content" : "mtime",
    })
    if (!mostRecent || effective > mostRecent) mostRecent = effective
  }
  const daysOld = mostRecent
    ? Math.max(0, Math.floor((nowMs - mostRecent.getTime()) / 86_400_000))
    : null
  const tier = tierFromDays(anyExist ? daysOld : null)
  const label = anyExist
    ? `${perFile.filter((p) => p.date).length} of ${perFile.length} sources dated`
    : "no sources on disk"
  return {
    tabId,
    dataDate: mostRecent ? isoDate(mostRecent) : null,
    label,
    daysOld,
    tier,
    perFile,
  }
}

// ── Lifecycle ──

export async function start(): Promise<void> {
  state.running = true
  state.startedAt = new Date()
  console.log(`[${MODULE_NAME}] started — ${Object.keys(REGISTRY).length} tabs registered`)
}

export async function stop(): Promise<void> {
  state.running = false
  state.cache.clear()
}

export function invalidate(): void {
  state.cache.clear()
}

export function health(): { status: string; details?: Record<string, unknown> } {
  if (!state.running) return { status: "stopped" }
  return {
    status: "healthy",
    details: {
      uptime_s: state.startedAt ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000) : 0,
      tabs_registered: Object.keys(REGISTRY).length,
      cache_entries: state.cache.size,
    },
  }
}

// ── HTTP handler ──

export async function handleRequest(
  req: Request,
  pathname: string,
  rootOverrides?: Partial<TabFreshnessRoots>,
): Promise<Response | null> {
  if (pathname !== "/api/tab-freshness") return null

  if (req.method !== "GET" && req.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Method not allowed")
  }

  const url = new URL(req.url)
  const tabId = (url.searchParams.get("tab") ?? "").trim().toLowerCase()
  if (!tabId) {
    return Response.json(
      {
        tabId: "",
        dataDate: null,
        label: "missing ?tab= query parameter",
        daysOld: null,
        tier: "unknown",
        perFile: [],
      } satisfies FreshnessPayload,
      { status: 200, headers: NO_STORE_HEADERS },
    )
  }

  // Only use shared process cache when not passing custom test roots
  if (!rootOverrides) {
    const now = Date.now()
    const cached = state.cache.get(tabId)
    if (cached && now < cached.expiresAt) {
      return Response.json(cached.payload, { status: 200, headers: NO_STORE_HEADERS })
    }
    const payload = computeTabFreshness(tabId)
    state.cache.set(tabId, { payload, expiresAt: now + CACHE_TTL_MS })
    return Response.json(payload, { status: 200, headers: NO_STORE_HEADERS })
  }

  const payload = computeTabFreshness(tabId, rootOverrides)
  return Response.json(payload, { status: 200, headers: NO_STORE_HEADERS })
}
