/**
 * Pulse Global Search v2 & Compact Freshness Summary Module
 *
 * Read-only search across Pulse navigation pages, local LifeOS user data,
 * documentation portal + wiki, saved dashboards, open encrypted change wishes
 * (outside Observer/read-only mode), personal surfaces (services, travel,
 * user pages, x-likes, voice inbox), and installed system components
 * (skills, hooks, agents), plus a lightweight freshness summary.
 *
 * Routes:
 *   POST /api/search              -> primary search endpoint (JSON body keeps queries out of URLs/logs)
 *   GET  /api/search              -> diagnostic search endpoint (?q=&area=&scope=&limit=)
 *   POST /api/search/refresh      -> invalidates the 30s in-memory search index cache
 *   GET  /api/freshness/summary   -> compact real-data freshness + 7-day activity track
 *
 * Security invariants:
 *   - Strictly read-only. Never writes to disk (never creates key files or SQLite DBs).
 *   - Never reads secrets (.env*, *.token, *.key, *.pem, CREDENTIALS/, CACHE/, etc.).
 *   - Enforces realpath containment inside each allowed root so symlinks cannot escape.
 *   - Never logs search queries.
 *   - Always returns `Cache-Control: private, no-store` on search endpoints.
 *   - Passes every result `href` through `safeLocalUrl()`.
 *   - Filters out disabled modules (`enabledModules`) and omits sensitive USER/ groups
 *     and encrypted wishes when Observer or read-only mode is active.
 */

import { Database } from "bun:sqlite"
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs"
import { homedir } from "node:os"
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  decryptText,
  loadKeyRing,
  resolveKeyPath,
  type KeyRing,
} from "../lib/crypto.ts"
import {
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  NAV_SECTIONS,
  findManifestEntry,
  type NavSectionId,
} from "../lib/nav-manifest.ts"
import { isReadOnly } from "../lib/read-only.ts"
import { errorResponse, safeLocalUrl } from "../lib/security-headers.ts"

// ── Types ──

export type SearchGroupId =
  | "pages"
  | "telos"
  | "projects"
  | "work"
  | "wiki"
  | "memory"
  | "system"
  | "wishes"
  | "dashboards"

export type SearchCutReason = "budget" | "limit" | null

export interface SearchItem {
  id: string
  title: string
  subtitle?: string
  excerpt?: string
  href: string
  group: SearchGroupId
  kind: string
  score: number
  updatedAt?: string
}

export interface SearchGroup {
  id: SearchGroupId
  label: string
  count: number
  more?: boolean
  bestScore: number
  items: SearchItem[]
}

export interface SearchResponse {
  query: string
  area: string | null
  scope?: SearchGroupId | null
  tookMs: number
  truncated: boolean
  cutReason?: SearchCutReason
  indexedCount?: number
  total: number
  groups: SearchGroup[]
}

export interface SearchQueryOptions {
  q: string
  area?: string | null
  scope?: string | null
  limit?: number
  timeBudgetMs?: number
  enabledModules?: Record<string, boolean>
  observer?: boolean
}

export interface SearchHandleOptions extends Partial<SearchRoots> {
  enabledModules?: Record<string, boolean>
  observer?: boolean
}

export interface FreshnessSource {
  id: string
  label: string
  updatedAt: string | null
  status: "ok" | "warn" | "err"
  detail: string
}

export interface FreshnessDayTrack {
  date: string
  label: string
  count: number
  status: "ok" | "empty" | "today"
}

export interface FreshnessFileCompat {
  slug: string
  name: string
  age_days: number
  threshold_days: number
  pct: number
  grade: string
  stale: boolean
  why: string
}

export interface FreshnessSummaryResponse {
  pulseOk: boolean
  updatedAt: string
  sources: FreshnessSource[]
  track7d: FreshnessDayTrack[]
  // Back-compat / FreshnessCorner fields derived directly from sources + track7d
  total: number
  fresh_count: number
  stale_count: number
  overall_pct: number
  overall_grade: string
  updated_at: string
  activity_7d: number[]
  most_stale: FreshnessFileCompat | null
  files: FreshnessFileCompat[]
}

export interface SearchRoots {
  claudeDir: string
  lifeosDir: string
  userDir: string
  memoryDir: string
  docsDir: string
  algorithmDir: string
  pulseStateDir: string
  skillsDir: string
  hooksDir: string
  agentsDir: string
  voiceInboxDir?: string
  servicesDir?: string
  travelPath?: string
  xLikesDbPath?: string
  keyRing?: KeyRing
}

// ── Constants ──

const MODULE_NAME = "search"
const INDEX_TTL_MS = 30_000
const FRESHNESS_TTL_MS = 15_000
const DEFAULT_TIME_BUDGET_MS = 350
const DEFAULT_LIMIT = 40
const MAX_LIMIT = 100
const MAX_SCOPED_LIMIT = 30
const MAX_PER_GROUP = 15
const MAX_FILE_BYTES = 256 * 1024
const MAX_WALK_DEPTH = 5
const MAX_INDEXED_DOCS = 4000
const MAX_BODY_CHARS = 12_000
const MAX_QUERY_CHARS = 200
const MAX_POST_BODY_BYTES = 8 * 1024

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const

const GROUP_ORDER: readonly SearchGroupId[] = [
  "pages",
  "telos",
  "projects",
  "work",
  "wiki",
  "memory",
  "wishes",
  "dashboards",
  "system",
]

const GROUP_LABELS: Record<SearchGroupId, string> = {
  pages: "Sider",
  telos: "TELOS",
  projects: "Prosjekter",
  work: "Arbeid",
  wiki: "Wiki",
  memory: "Minne",
  wishes: "Ønsker",
  dashboards: "Dashbord",
  system: "System",
}

const SECTION_LABELS: Record<NavSectionId, string> = Object.fromEntries(
  NAV_SECTIONS.map((s) => [s.id, s.label]),
) as Record<NavSectionId, string>

const VALID_GROUPS = new Set<string>(GROUP_ORDER)

const AREA_ALIASES: Record<string, SearchGroupId> = {
  pages: "pages",
  page: "pages",
  sider: "pages",
  anatomy: "pages",
  anatomi: "pages",
  telos: "telos",
  life: "telos",
  growth: "telos",
  projects: "projects",
  project: "projects",
  work: "work",
  worklist: "work",
  arbeidsliste: "work",
  content: "work",
  bunker: "work",
  conduit: "work",
  wiki: "wiki",
  docs: "wiki",
  doc: "wiki",
  knowledge: "wiki",
  workshop: "wiki",
  verksted: "wiki",
  memory: "memory",
  health: "memory",
  finances: "memory",
  business: "memory",
  local: "memory",
  gear: "memory",
  books: "memory",
  assistant: "memory",
  assets: "memory",
  synapse: "memory",
  services: "memory",
  tjenester: "memory",
  travel: "memory",
  reise: "memory",
  reisekart: "memory",
  "x-likes": "memory",
  xlikes: "memory",
  voice: "memory",
  wishes: "wishes",
  onsker: "wishes",
  endringsonsker: "wishes",
  dashboards: "dashboards",
  dashbord: "dashboards",
  system: "system",
  skills: "system",
  hooks: "system",
  agents: "system",
  algorithm: "system",
  security: "system",
  usage: "system",
  performance: "system",
  ledger: "system",
  upgrades: "system",
  hypotheses: "system",
  atlas: "system",
  air: "system",
  arbol: "system",
  harness: "system",
  relay: "system",
  tex: "system",
  dictation: "system",
  automations: "system",
  automasjoner: "system",
  approvals: "system",
  godkjenninger: "system",
  jobs: "system",
  jobber: "system",
  traffic: "system",
  trafikk: "system",
  privacy: "system",
  personvern: "system",
  shortcuts: "system",
  snarveier: "system",
}

const OBSERVER_HIDDEN_GROUPS = new Set<SearchGroupId>([
  "telos",
  "projects",
  "work",
  "memory",
  "wishes",
])

const REDIRECT_HIDDEN_ROUTES = new Set(["/projects", "/system", "/system/graph"])

const FORBIDDEN_DIRS = new Set([
  ".git",
  ".dagr",
  ".next",
  ".cache",
  "node_modules",
  "out",
  "dist",
  "build",
  "cache",
  "credentials",
  "secrets",
  "__pycache__",
  ".ssh",
  ".gnupg",
  "private",
])

const SECRET_EXTENSIONS = new Set([
  ".token",
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".crt",
  ".cer",
  ".der",
  ".jks",
  ".keystore",
  ".secret",
  ".secrets",
  ".credentials",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".env",
])

const NB_WEEKDAYS = ["søn", "man", "tir", "ons", "tor", "fre", "lør"] as const

// ── Path helpers ──

function expandHomeEnv(raw: string | undefined, home: string): string | undefined {
  if (!raw) return undefined
  if (/^\$\{?HOME\}?(\/|$)/.test(raw)) {
    return raw.replace(/^\$\{?HOME\}?/, home)
  }
  return raw
}

export function resolveRoots(overrides?: Partial<SearchRoots>): SearchRoots {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const envClaude = expandHomeEnv(process.env.CLAUDE_CONFIG_DIR, home)
  const envLifeos = expandHomeEnv(process.env.LIFEOS_DIR, home)

  const claudeDir = overrides?.claudeDir ?? envClaude ?? join(home, ".claude")
  const lifeosDir = overrides?.lifeosDir ?? envLifeos ?? join(claudeDir, "LIFEOS")
  const userDir = overrides?.userDir ?? join(lifeosDir, "USER")
  const memoryDir = overrides?.memoryDir ?? join(lifeosDir, "MEMORY")

  let voiceInboxDir = overrides?.voiceInboxDir
  if (voiceInboxDir === undefined && !overrides?.userDir) {
    const envVoice = expandHomeEnv(process.env.LIFEOS_VOICE_INBOX_DIR, home)
    voiceInboxDir = envVoice ?? join(home, "Opptak")
  }

  let servicesDir = overrides?.servicesDir
  if (servicesDir === undefined) {
    if (!overrides?.userDir && process.env.LIFEOS_SERVICES_DIR) {
      servicesDir = resolve(process.env.LIFEOS_SERVICES_DIR)
    } else if (!overrides?.userDir && process.env.PERSONAL_SKILLS_DIR) {
      servicesDir = resolve(process.env.PERSONAL_SKILLS_DIR)
    } else {
      const userServices = join(userDir, "SERVICES")
      if (existsSync(join(userServices, "plugins"))) {
        servicesDir = userServices
      } else if (!overrides?.userDir) {
        servicesDir = join(home, ".local", "share", "personal-skills")
      } else {
        servicesDir = userServices
      }
    }
  }

  let travelPath = overrides?.travelPath
  if (travelPath === undefined) {
    if (!overrides?.userDir && process.env.LIFEOS_TRAVEL_PATH) {
      travelPath = resolve(process.env.LIFEOS_TRAVEL_PATH)
    } else {
      travelPath = join(userDir, "TRAVEL", "travel.json")
    }
  }

  let xLikesDbPath = overrides?.xLikesDbPath
  if (xLikesDbPath === undefined) {
    if (!overrides?.memoryDir && process.env.LIFEOS_X_LIKES_DB) {
      xLikesDbPath = resolve(process.env.LIFEOS_X_LIKES_DB)
    } else {
      xLikesDbPath = join(memoryDir, "DATA", "x-likes.sqlite")
    }
  }

  return {
    claudeDir,
    lifeosDir,
    userDir,
    memoryDir,
    docsDir: overrides?.docsDir ?? join(lifeosDir, "DOCUMENTATION"),
    algorithmDir: overrides?.algorithmDir ?? join(lifeosDir, "ALGORITHM"),
    pulseStateDir: overrides?.pulseStateDir ?? join(lifeosDir, "PULSE", "state"),
    skillsDir: overrides?.skillsDir ?? join(claudeDir, "skills"),
    hooksDir: overrides?.hooksDir ?? join(claudeDir, "hooks"),
    agentsDir: overrides?.agentsDir ?? join(claudeDir, "agents"),
    ...(voiceInboxDir !== undefined ? { voiceInboxDir } : {}),
    ...(servicesDir !== undefined ? { servicesDir } : {}),
    ...(travelPath !== undefined ? { travelPath } : {}),
    ...(xLikesDbPath !== undefined ? { xLikesDbPath } : {}),
    ...(overrides?.keyRing !== undefined ? { keyRing: overrides.keyRing } : {}),
  }
}

function rootsCacheKey(roots: SearchRoots, observer: boolean): string {
  return [
    roots.lifeosDir,
    roots.userDir,
    roots.memoryDir,
    roots.docsDir,
    roots.pulseStateDir,
    roots.skillsDir,
    roots.hooksDir,
    roots.agentsDir,
    roots.voiceInboxDir ?? "",
    roots.servicesDir ?? "",
    roots.travelPath ?? "",
    roots.xLikesDbPath ?? "",
    observer ? "obs" : "std",
  ].join("|")
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

function isWithinRoot(filePath: string, rootReal: string): boolean {
  const targetReal = safeRealpath(filePath)
  if (!targetReal) return false
  return targetReal === rootReal || targetReal.startsWith(rootReal + sep)
}

export function isForbiddenDir(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith(".") || lower.startsWith("_")) return true
  return FORBIDDEN_DIRS.has(lower)
}

export function isForbiddenFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith(".")) return true
  if (lower === "env" || lower.endsWith(".env") || lower.includes(".env.")) return true
  if (lower.includes(".bak")) return true
  const ext = extname(lower)
  if (SECRET_EXTENSIONS.has(ext)) return true
  if (/\.(token|key|pem|secret|secrets|credentials)(?:\.|$)/.test(lower)) return true
  if (
    /^(credentials|secrets?|tokens?|auth|passwords?|apikeys?|api_keys?|private_?keys?|id_rsa|id_ed25519|work_repo)(?:\.|$)/.test(
      lower,
    )
  ) {
    return true
  }
  return false
}

// ── Text normalization & scoring ──

const RING_A_SENTINEL = "\uE001"

/**
 * Case-insensitive text normalization that folds diacritics (e -> e, é -> e, ü -> u)
 * while preserving Norwegian æ, ø, å as distinct characters matching themselves.
 */
export function normalizeSearchText(input: string): string {
  if (!input) return ""
  const lower = input.toLowerCase()
  const preserved = lower
    .replace(/a\u030a/g, RING_A_SENTINEL)
    .replace(/\u00e5/g, RING_A_SENTINEL)
  const folded = preserved
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(new RegExp(RING_A_SENTINEL, "g"), "å")
  return folded.replace(/\s+/g, " ").trim()
}

export function resolveAreaGroup(area?: string | null): SearchGroupId | null {
  if (!area) return null
  const cleaned = area.trim().toLowerCase()
  if (!cleaned) return null
  if (
    cleaned === "/memory/knowledge" ||
    cleaned.startsWith("/memory/knowledge?") ||
    cleaned === "/memory/graph"
  ) {
    return "wiki"
  }
  const stripped = cleaned.replace(/^\/+/, "").split(/[/?#]/)[0] ?? ""
  return AREA_ALIASES[stripped] ?? null
}

function resolveScopeGroup(scope?: string | null): SearchGroupId | null {
  if (!scope) return null
  const cleaned = scope.trim().toLowerCase()
  if (!cleaned || cleaned === "all" || cleaned === "alle") return null
  if (VALID_GROUPS.has(cleaned)) return cleaned as SearchGroupId
  return AREA_ALIASES[cleaned] ?? null
}

function slugify(value: string): string {
  return (
    normalizeSearchText(value)
      .replace(/[^a-z0-9æøå]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "item"
  )
}

function stripFrontmatter(raw: string): { fm: Record<string, string | string[]>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { fm: {}, body: raw }

  const fm: Record<string, string | string[]> = {}
  for (const line of match[1].split(/\r?\n/)) {
    if (!line || line.startsWith(" ") || line.startsWith("\t")) continue
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.slice(0, idx).trim()
    let val = line.slice(idx + 1).trim()
    if (!key) continue
    if (val.startsWith("[") && val.endsWith("]")) {
      fm[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean)
    } else {
      val = val.replace(/^["']|["']$/g, "")
      fm[key] = val
    }
  }
  return { fm, body: raw.slice(match[0].length) }
}

function cleanMarkdownText(md: string): string {
  return md
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, label) => label || target)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function extractH1(body: string): string | null {
  const m = body.match(/^#\s+(.+)$/m)
  return m ? m[1].replace(/[*_`]/g, "").trim() : null
}

function cleanProjectName(raw: string): string {
  const bold = raw.match(/\*\*(.+?)\*\*/)
  let s = bold ? bold[1] : raw
  s = s.replace(/\*\*/g, "").replace(/__/g, "")
  s = s.replace(/_\((?:in design|decommissioned|concept)\)_/gi, "")
  s = s.replace(/\((?:in design|decommissioned|concept)\)/gi, "")
  s = s.replace(/[🎯🚨🚧🔧✅🚀]/gu, "")
  s = s.replace(/_([^_]+)_/g, "$1")
  return s.replace(/\s+/g, " ").trim()
}

function splitTableRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "")
  return inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim())
}

function isTableSeparator(line: string): boolean {
  return /^\|[\s:|-]+\|?\s*$/.test(line.trim()) && line.includes("-")
}

function truncateClean(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxLen) return clean
  const sliced = clean.slice(0, maxLen)
  const lastSpace = sliced.lastIndexOf(" ")
  const cut = lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced
  return `${cut.trimEnd()}…`
}

function buildExcerpt(plainBody: string, tokens: string[], maxLen = 160): string | undefined {
  if (!plainBody) return undefined
  const normBody = normalizeSearchText(plainBody)
  if (!normBody) return undefined

  let bestIdx = -1
  const lowerBody = plainBody.toLowerCase()
  for (const token of tokens) {
    let idx = lowerBody.indexOf(token)
    if (idx === -1) {
      const normIdx = normBody.indexOf(token)
      if (normIdx !== -1) idx = Math.min(normIdx, Math.max(0, plainBody.length - 1))
    }
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx
    }
  }

  if (bestIdx <= 32) {
    return truncateClean(plainBody, maxLen)
  }

  let start = Math.max(0, bestIdx - 44)
  if (start > 0) {
    const nextSpace = plainBody.indexOf(" ", start)
    if (nextSpace !== -1 && nextSpace < bestIdx) start = nextSpace + 1
  }
  const end = Math.min(plainBody.length, start + maxLen)
  let slice = plainBody.slice(start, end).trim()
  if (end < plainBody.length) {
    const lastSpace = slice.lastIndexOf(" ")
    if (lastSpace > maxLen * 0.6) slice = slice.slice(0, lastSpace).trimEnd()
    slice = `${slice}…`
  }
  return start > 0 ? `…${slice}` : slice
}

// ── Indexed document structure & cache ──

interface IndexedDoc {
  id: string
  shortId?: string
  title: string
  subtitle?: string
  plainBody: string
  keywords: string
  href: string
  group: SearchGroupId
  kind: string
  module?: string
  sensitive?: boolean
  updatedAt?: string
  // Pre-normalized fields for fast search (<25 ms)
  normTitle: string
  normId: string
  normShortId: string
  normTitleWords: string[]
  normHaystack: string
}

interface IndexCacheEntry {
  builtAt: number
  docs: IndexedDoc[]
  truncated: boolean
}

interface FreshnessCacheEntry {
  builtAt: number
  payload: FreshnessSummaryResponse
}

const indexCache = new Map<string, IndexCacheEntry>()
const freshnessCache = new Map<string, FreshnessCacheEntry>()

const moduleState = {
  running: false,
  startedAt: null as Date | null,
  enabledModules: undefined as Record<string, boolean> | undefined,
}

function makeDoc(input: {
  id: string
  shortId?: string
  title: string
  subtitle?: string
  plainBody: string
  keywords?: string
  href: string
  group: SearchGroupId
  kind: string
  module?: string
  sensitive?: boolean
  updatedAt?: string
}): IndexedDoc {
  const title = input.title.trim()
  const plainBody = input.plainBody.slice(0, MAX_BODY_CHARS)
  const keywords = (input.keywords ?? "").trim()
  const safeHref = safeLocalUrl(input.href, "/")
  const normTitle = normalizeSearchText(title)
  const normId = normalizeSearchText(input.id)
  const normShortId = input.shortId ? normalizeSearchText(input.shortId) : ""
  const normTitleWords = normTitle.split(/[^a-z0-9æøå]+/).filter(Boolean)
  const normHaystack = normalizeSearchText(
    [title, input.shortId, input.subtitle, keywords, plainBody].filter(Boolean).join(" "),
  )

  return {
    id: input.id,
    shortId: input.shortId,
    title,
    subtitle: input.subtitle,
    plainBody,
    keywords,
    href: safeHref,
    group: input.group,
    kind: input.kind,
    module: input.module,
    sensitive: input.sensitive,
    updatedAt: input.updatedAt,
    normTitle,
    normId,
    normShortId,
    normTitleWords,
    normHaystack,
  }
}

// ── Safe filesystem walker & readers ──

interface WalkedFile {
  path: string
  relPath: string
  mtimeIso: string
  mtimeMs: number
}

function walkSafeFiles(
  baseDir: string,
  allowedExtensions: Set<string>,
  deadlineMs: number,
  options?: { maxDepth?: number; allowUnderscoreFiles?: boolean },
): { files: WalkedFile[]; truncated: boolean } {
  const files: WalkedFile[] = []
  let truncated = false
  if (!existsSync(baseDir)) return { files, truncated }

  const rootReal = safeRealpath(baseDir)
  if (!rootReal) return { files, truncated }
  const safeRootReal: string = rootReal

  const maxDepth = options?.maxDepth ?? MAX_WALK_DEPTH
  const allowUnderscoreFiles = options?.allowUnderscoreFiles ?? false

  function visit(dir: string, depth: number) {
    if (performance.now() > deadlineMs) {
      truncated = true
      return
    }
    if (depth > maxDepth) return

    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (performance.now() > deadlineMs) {
        truncated = true
        return
      }
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (isForbiddenDir(entry.name)) continue
        if (!isWithinRoot(fullPath, safeRootReal)) continue
        visit(fullPath, depth + 1)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (isForbiddenFile(entry.name)) continue
        if (!allowUnderscoreFiles && entry.name.startsWith("_")) continue
        const ext = extname(entry.name).toLowerCase()
        if (!allowedExtensions.has(ext)) continue
        if (!isWithinRoot(fullPath, safeRootReal)) continue
        try {
          const st = statSync(fullPath)
          if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
          files.push({
            path: fullPath,
            relPath: relative(baseDir, fullPath),
            mtimeIso: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
          })
        } catch {
          // Ignore unreadable/broken files
        }
      }
    }
  }

  visit(baseDir, 0)
  return { files, truncated }
}

function readSafeFile(filePath: string, rootReal: string): { content: string; mtimeIso: string } | null {
  const name = basename(filePath)
  if (isForbiddenFile(name)) return null
  if (!isWithinRoot(filePath, rootReal)) return null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
    return {
      content: readFileSync(filePath, "utf-8"),
      mtimeIso: st.mtime.toISOString(),
    }
  } catch {
    return null
  }
}

// ── Group indexers ──

const MD_EXTS = new Set([".md"])
const JSON_EXTS = new Set([".json"])
const HOOK_EXTS = new Set([".ts", ".sh", ".js"])
const HTML_EXTS = new Set([".html", ".htm"])
const USER_PAGE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const SERVICE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i

function indexNavPages(docs: IndexedDoc[], deadlineMs: number): boolean {
  for (const entry of NAV_ENTRIES) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    const sectionLabel = SECTION_LABELS[entry.section] ?? entry.section
    const subtitleParts = [
      "Side",
      sectionLabel,
      entry.subgroup ?? null,
      entry.goKey ? `g ${entry.goKey}` : null,
    ].filter(Boolean)

    docs.push(
      makeDoc({
        id: `page:${entry.href}`,
        shortId: entry.href.replace(/^\//, "") || "home",
        title: entry.label,
        subtitle: subtitleParts.join(" · "),
        plainBody: entry.keywords.join(", "),
        keywords: [
          "page",
          "side",
          entry.href,
          entry.section,
          entry.subgroup,
          entry.module,
          ...entry.keywords,
        ]
          .filter(Boolean)
          .join(" "),
        href: entry.href,
        group: "pages",
        kind: "page",
        module: entry.module,
        sensitive: entry.observerScope === "full",
      }),
    )
  }

  for (const hidden of HIDDEN_ROUTES) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    if (REDIRECT_HIDDEN_ROUTES.has(hidden.href)) continue
    docs.push(
      makeDoc({
        id: `page:${hidden.href}`,
        shortId: hidden.href.replace(/^\//, ""),
        title: hidden.label,
        subtitle: hidden.parentHref ? `Underside · ${hidden.parentHref}` : "Underside",
        plainBody: `${hidden.label} ${hidden.href}`,
        keywords: ["page", "side", hidden.href, hidden.parentHref, hidden.module]
          .filter(Boolean)
          .join(" "),
        href: hidden.href,
        group: "pages",
        kind: "subpage",
        module: hidden.module,
        sensitive: hidden.observerScope === "full",
      }),
    )
  }

  return false
}

function indexTelos(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  const telosDir = join(roots.userDir, "TELOS")
  const { files, truncated } = walkSafeFiles(telosDir, MD_EXTS, deadlineMs)
  const rootReal = safeRealpath(telosDir)
  if (!rootReal) return truncated

  for (const f of files) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    const data = readSafeFile(f.path, rootReal)
    if (!data) continue
    const { fm, body } = stripFrontmatter(data.content)
    const stem = basename(f.path, ".md")
    const relSlug = f.relPath.replace(/\.md$/i, "").replace(/[\\/]+/g, "/")
    const docTitle = (typeof fm.title === "string" && fm.title) || extractH1(body) || stem
    const plainBody = cleanMarkdownText(body)

    docs.push(
      makeDoc({
        id: `telos:${relSlug}`,
        shortId: stem,
        title: docTitle,
        subtitle: `TELOS · ${f.relPath}`,
        plainBody,
        keywords: `telos ${relSlug}`,
        href: "/telos",
        group: "telos",
        kind: "telos-doc",
        module: "telos",
        sensitive: true,
        updatedAt: data.mtimeIso,
      }),
    )

    const lines = body.split(/\r?\n/)
    let currentHeading: string | null = null
    let sectionLines: string[] = []

    const flushSection = () => {
      if (!currentHeading) return
      const sectionText = cleanMarkdownText(sectionLines.join("\n"))
      if (
        sectionText.length > 10 &&
        normalizeSearchText(currentHeading) !== normalizeSearchText(docTitle)
      ) {
        docs.push(
          makeDoc({
            id: `telos:${relSlug}#${slugify(currentHeading)}`,
            title: currentHeading,
            subtitle: `${docTitle} · TELOS`,
            plainBody: sectionText,
            keywords: `telos ${stem}`,
            href: "/telos",
            group: "telos",
            kind: "telos-section",
            module: "telos",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
      currentHeading = null
      sectionLines = []
    }

    for (const rawLine of lines) {
      if (docs.length >= MAX_INDEXED_DOCS) break
      const h2 = rawLine.match(/^##\s+(.+)$/)
      if (h2) {
        flushSection()
        currentHeading = h2[1].replace(/[*_`]/g, "").trim()
        continue
      }
      if (currentHeading) sectionLines.push(rawLine)

      const codeBullet = rawLine.match(/^\s*[-*]\s+\*\*([A-Z]{1,4}\d+):?\*\*:?\s*(.+)$/)
      if (codeBullet) {
        const code = codeBullet[1].trim()
        const rest = cleanMarkdownText(codeBullet[2])
        const shortDesc = truncateClean(rest.split(/(?<=[.!?])\s+/)[0] || rest, 84)
        docs.push(
          makeDoc({
            id: `telos:${stem}:${code}`,
            shortId: code,
            title: `${code}: ${shortDesc}`,
            subtitle: `TELOS · ${basename(f.path)}`,
            plainBody: rest,
            keywords: `telos ${code} ${stem}`,
            href: "/telos",
            group: "telos",
            kind: "telos-item",
            module: "telos",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
    }
    flushSection()
  }

  return truncated
}

function indexProjects(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  const userReal = safeRealpath(roots.userDir)
  if (!userReal) return false

  const sources = [
    { file: join(roots.userDir, "PROJECTS.md"), retired: false },
    { file: join(roots.userDir, "PROJECTS_RETIRED.md"), retired: true },
  ]

  for (const src of sources) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    if (!existsSync(src.file)) continue
    const data = readSafeFile(src.file, userReal)
    if (!data) continue
    const { body } = stripFrontmatter(data.content)
    const lines = body.split(/\r?\n/)

    let currentSection = ""
    let sectionBuf: string[] = []
    let sawTableInSection = false

    const flushProseSection = () => {
      if (!currentSection || sawTableInSection) {
        sectionBuf = []
        return
      }
      const text = cleanMarkdownText(sectionBuf.join("\n"))
      if (text.length > 15) {
        docs.push(
          makeDoc({
            id: `projects:section:${slugify(currentSection)}`,
            title: currentSection,
            subtitle: src.retired ? "Prosjekter · Arkivert" : "Prosjekter",
            plainBody: text,
            keywords: "projects prosjekter",
            href: "/work?tab=live",
            group: "projects",
            kind: "project-section",
            module: "projects",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
      sectionBuf = []
    }

    for (const rawLine of lines) {
      if (docs.length >= MAX_INDEXED_DOCS) break
      const h2 = rawLine.match(/^##\s+(.+)$/)
      if (h2) {
        flushProseSection()
        currentSection = h2[1].replace(/[*_`]/g, "").trim()
        sawTableInSection = false
        continue
      }

      const trimmed = rawLine.trim()
      if (trimmed.startsWith("|")) {
        sawTableInSection = true
        if (isTableSeparator(trimmed)) continue
        const cells = splitTableRow(trimmed)
        if (cells.length < 2) continue
        if (/^project$/i.test(cells[0]) || /^prosjekt$/i.test(cells[0])) continue

        const name = cleanProjectName(cells[0])
        if (!name) continue
        const pathCol = (cells[1] ?? "").replace(/`/g, "").trim()
        const urlCol = (cells[2] ?? "").replace(/[*~`]/g, "").trim()
        const deployCol = (cells[3] ?? "").replace(/`/g, "").trim()
        const stackCol = cells.slice(4).join(" | ").replace(/\*\*/g, "").trim()

        const subtitleParts = [
          src.retired ? "Arkivert" : null,
          stackCol ? truncateClean(stackCol, 64) : urlCol && urlCol !== "—" ? urlCol : null,
        ].filter(Boolean)

        docs.push(
          makeDoc({
            id: `projects:${src.retired ? "retired:" : ""}${slugify(name)}`,
            shortId: slugify(name),
            title: name,
            subtitle: subtitleParts.join(" · ") || "Prosjekt",
            plainBody: [stackCol, pathCol, urlCol, deployCol].filter(Boolean).join(" · "),
            keywords: `project prosjekt ${currentSection}`,
            href: "/work?tab=live",
            group: "projects",
            kind: src.retired ? "project-retired" : "project",
            module: "projects",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      } else if (currentSection) {
        sectionBuf.push(rawLine)
      }
    }
    flushProseSection()
  }

  return false
}

function indexWork(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  let truncated = false

  // 1. USER/WORK/**/*.md
  const userWorkDir = join(roots.userDir, "WORK")
  const userWalk = walkSafeFiles(userWorkDir, MD_EXTS, deadlineMs)
  if (userWalk.truncated) truncated = true
  const userWorkReal = safeRealpath(userWorkDir)

  if (userWorkReal) {
    for (const f of userWalk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, userWorkReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const stem = basename(f.path, ".md")
      const relSlug = f.relPath.replace(/\.md$/i, "").replace(/[\\/]+/g, "/")
      const parts = relSlug.split("/")
      const fallbackTitle =
        stem.toLowerCase() === "readme" && parts.length > 1
          ? parts[parts.length - 2]
          : stem
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || fallbackTitle

      docs.push(
        makeDoc({
          id: `work:user:${relSlug}`,
          shortId: fallbackTitle,
          title,
          subtitle: `Arbeid · ${f.relPath}`,
          plainBody: cleanMarkdownText(body),
          keywords: `work arbeid ${relSlug}`,
          href: "/work",
          group: "work",
          kind: "work-doc",
          module: "work",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // 2. MEMORY/WORK/*/ISA.md (and other .md files)
  const memWorkDir = join(roots.memoryDir, "WORK")
  const memWorkReal = safeRealpath(memWorkDir)
  if (memWorkReal && existsSync(memWorkDir)) {
    const memWalk = walkSafeFiles(memWorkDir, MD_EXTS, deadlineMs, { maxDepth: 2 })
    if (memWalk.truncated) truncated = true

    for (const f of memWalk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, memWorkReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const parts = f.relPath.split(/[\\/]+/)
      const slug = parts.length > 1 ? parts[0] : basename(f.path, ".md")
      const isIsa = basename(f.path).toUpperCase() === "ISA.MD"
      const statedGoal = typeof fm.principal_stated_goal === "string" ? fm.principal_stated_goal : ""
      const title =
        (typeof fm.title === "string" && fm.title) ||
        extractH1(body) ||
        slug.replace(/^\d{8}-\d{6}_/, "").replace(/[-_]+/g, " ")
      const plainBody = [statedGoal, cleanMarkdownText(body)].filter(Boolean).join(" ")

      docs.push(
        makeDoc({
          id: `work:isa:${slug}${isIsa ? "" : `:${basename(f.path, ".md")}`}`,
          shortId: slug,
          title,
          subtitle: isIsa ? `ISA · ${slug}` : `Arbeid · ${f.relPath}`,
          plainBody,
          keywords: `work arbeid isa ${slug} ${Array.isArray(fm.tags) ? fm.tags.join(" ") : ""}`,
          href: "/work",
          group: "work",
          kind: isIsa ? "isa" : "work-note",
          module: "work",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // 3. Cached work issues in PULSE/state/work-cache.json
  const stateReal = safeRealpath(roots.pulseStateDir)
  const workCachePath = join(roots.pulseStateDir, "work-cache.json")
  if (stateReal && existsSync(workCachePath) && isWithinRoot(workCachePath, stateReal)) {
    try {
      const st = statSync(workCachePath)
      if (st.isFile() && st.size <= MAX_FILE_BYTES * 4) {
        const parsed = JSON.parse(readFileSync(workCachePath, "utf-8")) as {
          issues?: Array<{
            number?: number
            title?: string
            state?: string
            column?: string
            labels?: string[]
            body?: string
            slug?: string
            updatedAt?: string
            principal_stated_goal?: string
          }>
        }
        for (const issue of parsed.issues ?? []) {
          if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
          if (!issue.title) continue
          const cleanTitle = issue.title.replace(/\s*\[slug:[^\]]+\]\s*/g, " ").trim()
          const num = issue.number != null ? `#${issue.number}` : ""
          docs.push(
            makeDoc({
              id: `work:issue:${issue.number ?? slugify(cleanTitle)}`,
              shortId: num || undefined,
              title: cleanTitle,
              subtitle: [issue.column || issue.state, num].filter(Boolean).join(" · "),
              plainBody: cleanMarkdownText(
                [issue.principal_stated_goal, issue.body].filter(Boolean).join(" "),
              ),
              keywords: [
                "work",
                "arbeid",
                num,
                issue.slug,
                ...(issue.labels ?? []),
              ]
                .filter(Boolean)
                .join(" "),
              href: "/work",
              group: "work",
              kind: "work-issue",
              module: "work",
              sensitive: true,
              updatedAt: issue.updatedAt,
            }),
          )
        }
      }
    } catch {
      // Ignore malformed work cache
    }
  }

  return truncated
}

function indexDocsPortal(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  let truncated = false
  const portalDir = join(roots.docsDir, "portal")
  const docsReal = safeRealpath(roots.docsDir)
  if (!docsReal || !existsSync(portalDir) || !isWithinRoot(portalDir, docsReal)) return false

  // 1. Portal chapters: DOCUMENTATION/portal/chapters/*.json
  const chaptersDir = join(portalDir, "chapters")
  if (existsSync(chaptersDir) && isWithinRoot(chaptersDir, docsReal)) {
    const walk = walkSafeFiles(chaptersDir, JSON_EXTS, deadlineMs, { maxDepth: 1 })
    if (walk.truncated) truncated = true

    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, docsReal)
      if (!data) continue
      try {
        const chapter = JSON.parse(data.content) as {
          id?: string
          number?: string
          title?: string
          summary?: string
          pages?: string[]
          sections?: Array<{ heading?: string; body?: string }>
          rules?: Array<{ id?: string; title?: string; detail?: string }>
          terms?: string[]
        }
        const id = (typeof chapter.id === "string" && chapter.id.trim()) || basename(f.path, ".json")
        const title = (typeof chapter.title === "string" && chapter.title.trim()) || id
        const bodyParts: string[] = []
        if (typeof chapter.summary === "string") bodyParts.push(chapter.summary)
        for (const sec of chapter.sections ?? []) {
          if (sec.heading) bodyParts.push(sec.heading)
          if (sec.body) bodyParts.push(sec.body)
        }
        for (const rule of chapter.rules ?? []) {
          if (rule.title) bodyParts.push(rule.title)
          if (rule.detail) bodyParts.push(rule.detail)
        }
        const plainBody = cleanMarkdownText(bodyParts.join(" "))
        const subtitle = chapter.number
          ? `Dokumentasjonsportal · Kapittel ${chapter.number}`
          : "Dokumentasjonsportal"

        docs.push(
          makeDoc({
            id: `wiki:portal:chapter:${id}`,
            shortId: id,
            title,
            subtitle,
            plainBody,
            keywords: [
              "docs",
              "portal",
              "kapittel",
              id,
              ...(chapter.terms ?? []),
              ...(chapter.pages ?? []),
            ]
              .filter(Boolean)
              .join(" "),
            href: `/docs#chapter-${encodeURIComponent(id)}`,
            group: "wiki",
            kind: "portal-chapter",
            module: "docs",
            sensitive: false,
            updatedAt: data.mtimeIso,
          }),
        )
      } catch {
        // Isolate malformed chapter JSON
      }
    }
  }

  // 2. Portal glossary: DOCUMENTATION/portal/glossary.json
  const glossaryPath = join(portalDir, "glossary.json")
  if (existsSync(glossaryPath) && isWithinRoot(glossaryPath, docsReal)) {
    const data = readSafeFile(glossaryPath, docsReal)
    if (data) {
      try {
        const raw = JSON.parse(data.content) as unknown
        type GlossaryEntry = {
          id?: string
          key?: string
          term?: string
          label?: string
          definition?: string
          description?: string
          summary?: string
          chapterId?: string
          related?: string[]
        }
        let entries: GlossaryEntry[] = []
        if (Array.isArray(raw)) {
          entries = raw as GlossaryEntry[]
        } else if (raw && typeof raw === "object") {
          const obj = raw as Record<string, unknown>
          if (Array.isArray(obj.entries)) {
            entries = obj.entries as GlossaryEntry[]
          } else if (Array.isArray(obj.terms)) {
            entries = obj.terms as GlossaryEntry[]
          } else {
            for (const [k, v] of Object.entries(obj)) {
              if (v && typeof v === "object" && !Array.isArray(v)) {
                entries.push({ id: k, ...(v as GlossaryEntry) })
              }
            }
          }
        }

        for (const entry of entries) {
          if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
          const term = (entry.term ?? entry.label ?? entry.id ?? entry.key ?? "").trim()
          if (!term) continue
          const id = (entry.id ?? entry.key ?? slugify(term)).trim()
          const def = (entry.definition ?? entry.description ?? entry.summary ?? "").trim()
          docs.push(
            makeDoc({
              id: `wiki:portal:glossary:${id}`,
              shortId: id,
              title: term,
              subtitle: "Ordliste · Dokumentasjonsportal",
              plainBody: cleanMarkdownText(def),
              keywords: [
                "ordliste",
                "glossary",
                "docs",
                id,
                term,
                entry.chapterId,
                ...(entry.related ?? []),
              ]
                .filter(Boolean)
                .join(" "),
              href: "/docs#ordliste",
              group: "wiki",
              kind: "portal-glossary",
              module: "docs",
              sensitive: false,
              updatedAt: data.mtimeIso,
            }),
          )
        }
      } catch {
        // Isolate malformed glossary.json
      }
    }
  }

  return truncated
}

function indexWiki(
  roots: SearchRoots,
  docs: IndexedDoc[],
  deadlineMs: number,
  observer: boolean,
): boolean {
  let truncated = false

  // 1. System docs in DOCUMENTATION/ + LIFEOS_SYSTEM_PROMPT.md + ALGORITHM/
  const lifeosReal = safeRealpath(roots.lifeosDir)
  if (lifeosReal) {
    const sysPrompt = join(roots.lifeosDir, "LIFEOS_SYSTEM_PROMPT.md")
    if (existsSync(sysPrompt)) {
      const data = readSafeFile(sysPrompt, lifeosReal)
      if (data) {
        const { fm, body } = stripFrontmatter(data.content)
        docs.push(
          makeDoc({
            id: "wiki:doc:LIFEOS_SYSTEM_PROMPT",
            shortId: "LIFEOS_SYSTEM_PROMPT",
            title:
              (typeof fm.title === "string" && fm.title) ||
              extractH1(body) ||
              "LifeOS System Prompt",
            subtitle: "Docs · Overview",
            plainBody: cleanMarkdownText(body),
            keywords: "system prompt docs overview",
            href: "/docs?doc=LIFEOS_SYSTEM_PROMPT",
            group: "wiki",
            kind: "doc",
            module: "docs",
            sensitive: false,
            updatedAt: data.mtimeIso,
          }),
        )
      }
    }
  }

  const docsReal = safeRealpath(roots.docsDir)
  if (docsReal) {
    const walk = walkSafeFiles(roots.docsDir, MD_EXTS, deadlineMs)
    if (walk.truncated) truncated = true
    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, docsReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const parts = f.relPath.split(/[\\/]+/).filter(Boolean)
      const bareSlug = basename(f.path, ".md")
      const docGroup = parts.length === 1 ? "Overview" : parts[parts.length - 2]
      const slug = parts.length === 1 ? bareSlug : `${docGroup}__${bareSlug}`
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || bareSlug

      docs.push(
        makeDoc({
          id: `wiki:doc:${slug}`,
          shortId: bareSlug,
          title,
          subtitle: `Docs · ${docGroup}`,
          plainBody: cleanMarkdownText(body),
          keywords: `docs wiki ${docGroup} ${Array.isArray(fm.tags) ? fm.tags.join(" ") : ""}`,
          href: `/docs?doc=${encodeURIComponent(slug)}`,
          group: "wiki",
          kind: "doc",
          module: "docs",
          sensitive: false,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  const algoReal = safeRealpath(roots.algorithmDir)
  if (algoReal) {
    const walk = walkSafeFiles(roots.algorithmDir, MD_EXTS, deadlineMs, { maxDepth: 1 })
    if (walk.truncated) truncated = true
    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, algoReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const bareSlug = basename(f.path, ".md")
      const slug = `Algorithm__${bareSlug}`
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || bareSlug

      docs.push(
        makeDoc({
          id: `wiki:doc:${slug}`,
          shortId: bareSlug,
          title,
          subtitle: "Docs · Algorithm",
          plainBody: cleanMarkdownText(body),
          keywords: `algorithm docs wiki ${bareSlug}`,
          href: `/docs?doc=${encodeURIComponent(slug)}`,
          group: "wiki",
          kind: "doc",
          module: "docs",
          sensitive: false,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // Personal MEMORY/KNOWLEDGE, MEMORY/LEARNING, MEMORY/WISDOM, USER/WIKI excluded in Observer mode
  if (observer) return truncated

  // 2. Knowledge archive in MEMORY/KNOWLEDGE/{People,Companies,Ideas,Blogs,Books,Research}
  const knowledgeDomains: ReadonlyArray<{ dir: string; category: string }> = [
    { dir: "People", category: "person" },
    { dir: "Companies", category: "company" },
    { dir: "Ideas", category: "idea" },
    { dir: "Blogs", category: "blog" },
    { dir: "Books", category: "book" },
    { dir: "Research", category: "research" },
  ]
  for (const { dir, category } of knowledgeDomains) {
    const domainDir = join(roots.memoryDir, "KNOWLEDGE", dir)
    const domainReal = safeRealpath(domainDir)
    if (!domainReal) continue
    const walk = walkSafeFiles(domainDir, MD_EXTS, deadlineMs, { maxDepth: 2 })
    if (walk.truncated) truncated = true

    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, domainReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const slug = basename(f.path, ".md")
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || slug

      docs.push(
        makeDoc({
          id: `wiki:${category}:${slug}`,
          shortId: slug,
          title,
          subtitle: `Kunnskap · ${dir}`,
          plainBody: cleanMarkdownText(body),
          keywords: `wiki knowledge kunnskap ${dir} ${category} ${Array.isArray(fm.tags) ? fm.tags.join(" ") : ""}`,
          href: `/memory/knowledge?category=${encodeURIComponent(category)}&slug=${encodeURIComponent(slug)}`,
          group: "wiki",
          kind: category,
          module: "memory",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // 3. Learning, Wisdom, Research silos in MEMORY/
  const silos: ReadonlyArray<{
    base: string
    subs: readonly string[]
    category: string
    label: string
  }> = [
    {
      base: join(roots.memoryDir, "LEARNING"),
      subs: ["SYSTEM", "ALGORITHM", "SYNTHESIS"],
      category: "lesson",
      label: "Læring",
    },
    {
      base: join(roots.memoryDir, "WISDOM"),
      subs: ["FRAMES", "PRINCIPLES", "META"],
      category: "wisdom",
      label: "Visdom",
    },
  ]
  for (const silo of silos) {
    for (const sub of silo.subs) {
      const subDir = join(silo.base, sub)
      const subReal = safeRealpath(subDir)
      if (!subReal) continue
      const walk = walkSafeFiles(subDir, MD_EXTS, deadlineMs)
      if (walk.truncated) truncated = true

      for (const f of walk.files) {
        if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
        const data = readSafeFile(f.path, subReal)
        if (!data) continue
        const { fm, body } = stripFrontmatter(data.content)
        const rel = f.relPath.replace(/\.md$/i, "").replace(/[\\/]+/g, "--")
        const slug = `${sub}--${rel}`
        const title =
          (typeof fm.title === "string" && fm.title) || extractH1(body) || basename(f.path, ".md")

        docs.push(
          makeDoc({
            id: `wiki:${silo.category}:${slug}`,
            shortId: basename(f.path, ".md"),
            title,
            subtitle: `${silo.label} · ${sub}`,
            plainBody: cleanMarkdownText(body),
            keywords: `wiki ${silo.category} ${sub} ${Array.isArray(fm.tags) ? fm.tags.join(" ") : ""}`,
            href: `/memory/knowledge?category=${encodeURIComponent(silo.category)}&slug=${encodeURIComponent(slug)}`,
            group: "wiki",
            kind: silo.category,
            module: "memory",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
    }
  }

  // 4. Optional USER/WIKI or USER/KNOWLEDGE
  for (const extra of ["WIKI", "KNOWLEDGE"]) {
    const extraDir = join(roots.userDir, extra)
    const extraReal = safeRealpath(extraDir)
    if (!extraReal) continue
    const walk = walkSafeFiles(extraDir, MD_EXTS, deadlineMs)
    if (walk.truncated) truncated = true
    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, extraReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const slug = basename(f.path, ".md")
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || slug
      docs.push(
        makeDoc({
          id: `wiki:user:${extra}:${f.relPath}`,
          shortId: slug,
          title,
          subtitle: `Wiki · ${extra}`,
          plainBody: cleanMarkdownText(body),
          keywords: `wiki ${extra} ${slug}`,
          href: extra === "WIKI" ? "/docs" : "/memory/knowledge",
          group: "wiki",
          kind: "wiki",
          module: extra === "WIKI" ? "docs" : "memory",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  return truncated
}

function indexMemory(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  let truncated = false
  const userReal = safeRealpath(roots.userDir)
  if (!userReal) return false

  const subdirs: ReadonlyArray<{
    dir: string
    href: string
    kind: string
    label: string
    module: string
    overrideHref?: Record<string, string>
  }> = [
    { dir: "SETUP", href: "/memory", kind: "setup", label: "Oppsett", module: "memory" },
    { dir: "PRINCIPAL", href: "/memory", kind: "principal", label: "Prinsipal", module: "memory" },
    {
      dir: "DIGITAL_ASSISTANT",
      href: "/assistant",
      kind: "assistant",
      label: "Assistent",
      module: "da",
    },
    { dir: "HEALTH", href: "/health", kind: "health", label: "Helse", module: "health" },
    { dir: "FINANCES", href: "/finances", kind: "finances", label: "Økonomi", module: "finances" },
    {
      dir: "CONFIG",
      href: "/memory",
      kind: "config",
      label: "Konfigurasjon",
      module: "memory",
      overrideHref: { "OPERATIONAL_RULES.md": "/algorithm" },
    },
    { dir: "BUSINESS", href: "/business", kind: "business", label: "Virksomhet", module: "business" },
    {
      dir: "CONTINUOUS",
      href: "/harness",
      kind: "harness",
      label: "Kontinuerlig",
      module: "harness",
    },
    { dir: "HARNESS", href: "/harness", kind: "harness", label: "Harness", module: "harness" },
    { dir: "LOCAL", href: "/local", kind: "local", label: "Lokalt", module: "local" },
    { dir: "SECURITY", href: "/security", kind: "security", label: "Sikkerhet", module: "memory" },
  ]

  for (const sub of subdirs) {
    const dirPath = join(roots.userDir, sub.dir)
    const dirReal = safeRealpath(dirPath)
    if (!dirReal) continue
    const walk = walkSafeFiles(dirPath, MD_EXTS, deadlineMs, { maxDepth: 3 })
    if (walk.truncated) truncated = true

    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, dirReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const fname = basename(f.path)
      const stem = basename(f.path, ".md")
      const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || stem
      const href = sub.overrideHref?.[fname] ?? sub.href

      docs.push(
        makeDoc({
          id: `memory:${sub.dir}:${f.relPath}`,
          shortId: stem,
          title,
          subtitle: `${sub.label} · ${sub.dir}/${f.relPath}`,
          plainBody: cleanMarkdownText(body),
          keywords: `memory minne ${sub.dir} ${sub.label} ${stem}`,
          href,
          group: "memory",
          kind: sub.kind,
          module: sub.module,
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // Top-level .md files in USER/ (excluding PROJECTS.md & PROJECTS_RETIRED.md)
  const topLevelHrefMap: Record<
    string,
    { href: string; kind: string; label: string; module: string }
  > = {
    "GEAR.md": { href: "/gear", kind: "gear", label: "Utstyr", module: "gear" },
    "BOOKS.md": { href: "/books", kind: "books", label: "Bøker", module: "books" },
    "ARCHITECTURE.md": { href: "/docs", kind: "architecture", label: "Arkitektur", module: "docs" },
  }

  let topEntries: Dirent[] = []
  try {
    topEntries = readdirSync(roots.userDir, { withFileTypes: true })
  } catch {
    return truncated
  }

  for (const entry of topEntries) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (isForbiddenFile(entry.name)) continue
    if (!entry.name.toLowerCase().endsWith(".md")) continue
    if (entry.name.startsWith("_")) continue
    const upper = entry.name.toUpperCase()
    if (upper === "PROJECTS.MD" || upper === "PROJECTS_RETIRED.MD") continue

    const fullPath = join(roots.userDir, entry.name)
    const data = readSafeFile(fullPath, userReal)
    if (!data) continue
    const { fm, body } = stripFrontmatter(data.content)
    const stem = basename(entry.name, ".md")
    const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || stem
    const mapped = topLevelHrefMap[entry.name] ?? {
      href: "/memory",
      kind: "user-doc",
      label: "USER",
      module: "memory",
    }

    docs.push(
      makeDoc({
        id: `memory:user:${stem}`,
        shortId: stem,
        title,
        subtitle: `${mapped.label} · ${entry.name}`,
        plainBody: cleanMarkdownText(body),
        keywords: `memory minne user ${stem} ${mapped.label}`,
        href: mapped.href,
        group: "memory",
        kind: mapped.kind,
        module: mapped.module,
        sensitive: true,
        updatedAt: data.mtimeIso,
      }),
    )
  }

  return truncated
}

const VOICE_AUX_BLOG_FILES = new Set(["transcript.md", "cover-brief.md"])

function expandTildePath(raw: string, home: string): string {
  const trimmed = raw.trim()
  if (trimmed === "~") return home
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2))
  }
  return expandHomeEnv(trimmed, home) ?? trimmed
}

function indexVoiceInbox(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  let truncated = false
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()

  let cfgOutputDir: string | null = null
  let cfgBlogDir: string | null = null
  let cfgBaseDir: string | null = null
  const cfgPath = join(roots.userDir, "VOICE_INBOX", "config.json")
  const userReal = safeRealpath(roots.userDir)
  if (userReal && existsSync(cfgPath) && isWithinRoot(cfgPath, userReal)) {
    try {
      const st = statSync(cfgPath)
      if (st.isFile() && st.size <= MAX_FILE_BYTES) {
        const parsed = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>
        if (typeof parsed.outputDir === "string" && parsed.outputDir.trim()) {
          cfgOutputDir = expandTildePath(parsed.outputDir, home)
        } else if (typeof parsed.doneDir === "string" && parsed.doneDir.trim()) {
          cfgOutputDir = expandTildePath(parsed.doneDir, home)
        }
        if (typeof parsed.blogDir === "string" && parsed.blogDir.trim()) {
          cfgBlogDir = expandTildePath(parsed.blogDir, home)
        } else if (typeof parsed.draftsDir === "string" && parsed.draftsDir.trim()) {
          cfgBlogDir = expandTildePath(parsed.draftsDir, home)
        }
        if (typeof parsed.baseDir === "string" && parsed.baseDir.trim()) {
          cfgBaseDir = expandTildePath(parsed.baseDir, home)
        } else if (typeof parsed.rootDir === "string" && parsed.rootDir.trim()) {
          cfgBaseDir = expandTildePath(parsed.rootDir, home)
        }
      }
    } catch {
      // Ignore malformed config
    }
  }

  const baseDir = roots.voiceInboxDir ?? cfgBaseDir
  if (!baseDir && !cfgOutputDir && !cfgBlogDir) return false

  const noteDirs = cfgOutputDir
    ? [cfgOutputDir]
    : baseDir
      ? [join(baseDir, "ut"), join(baseDir, "ferdig")]
      : []
  const blogDirs = cfgBlogDir
    ? [cfgBlogDir]
    : baseDir
      ? [join(baseDir, "blogg"), join(baseDir, "utkast")]
      : []

  const seenReal = new Set<string>()

  const indexDirList = (
    dirs: string[],
    kind: "note" | "blog",
    subtitlePrefix: string,
    extraKeywords: string,
  ) => {
    for (const dir of dirs) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) {
        truncated = true
        return
      }
      const dirReal = safeRealpath(dir)
      if (!dirReal) continue
      const walk = walkSafeFiles(dir, MD_EXTS, deadlineMs, { maxDepth: 2 })
      if (walk.truncated) truncated = true

      for (const f of walk.files) {
        if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) {
          truncated = true
          return
        }
        const relNormalized = f.relPath.replace(/[\\/]+/g, "/")
        if (
          kind === "blog" &&
          relNormalized.includes("/") &&
          VOICE_AUX_BLOG_FILES.has(basename(f.path).toLowerCase())
        ) {
          continue
        }
        const fileReal = safeRealpath(f.path)
        if (!fileReal || seenReal.has(fileReal)) continue
        seenReal.add(fileReal)

        const data = readSafeFile(f.path, dirReal)
        if (!data) continue
        const { fm, body } = stripFrontmatter(data.content)
        const stem = basename(f.path, ".md")
        const relParts = relNormalized.split("/").filter(Boolean)
        const fallbackTitle =
          stem.toLowerCase() === "draft" && relParts.length >= 2
            ? relParts[relParts.length - 2]
            : stem
        const title = (typeof fm.title === "string" && fm.title) || extractH1(body) || fallbackTitle
        const itemId = `${kind}:${relNormalized}`

        docs.push(
          makeDoc({
            id: `voice:${itemId}`,
            shortId: fallbackTitle,
            title,
            subtitle: `${subtitlePrefix} · ${basename(f.path)}`,
            plainBody: cleanMarkdownText(body),
            keywords: `voice opptak ${extraKeywords} ${fallbackTitle}`,
            href: `/voice?item=${encodeURIComponent(itemId)}`,
            group: "memory",
            kind: kind === "note" ? "voice-note" : "voice-blog",
            module: "voice",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
    }
  }

  indexDirList(noteDirs, "note", "Voice Inbox · Notat", "notat note tale")
  indexDirList(blogDirs, "blog", "Voice Inbox · Bloggutkast", "blogg blog utkast draft")

  return truncated
}

function indexServices(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  if (!roots.servicesDir) return false
  const pluginsDir = join(roots.servicesDir, "plugins")
  if (!existsSync(pluginsDir)) return false
  const pluginsReal = safeRealpath(pluginsDir)
  if (!pluginsReal) return false

  let pluginEntries: string[] = []
  try {
    pluginEntries = readdirSync(pluginsDir).filter((name) => !isForbiddenDir(name))
  } catch {
    return false
  }

  for (const plugin of pluginEntries.sort()) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
    const pkgFile = join(pluginsDir, plugin, "packages.json")
    if (!existsSync(pkgFile) || !isWithinRoot(pkgFile, pluginsReal)) continue
    const data = readSafeFile(pkgFile, pluginsReal)
    if (!data) continue
    try {
      const parsed = JSON.parse(data.content) as { packages?: unknown[] }
      const list = Array.isArray(parsed?.packages) ? parsed.packages : []
      for (const raw of list) {
        if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
        if (!raw || typeof raw !== "object") continue
        const item = raw as Record<string, unknown>
        if (String(item.kind ?? "").toLowerCase() !== "service") continue
        const key = String(item.key ?? "").trim()
        if (!SERVICE_KEY_RE.test(key)) continue
        const offer =
          item.offer && typeof item.offer === "object"
            ? (item.offer as Record<string, unknown>)
            : null
        if (!offer) continue
        const offerTitle = String(offer.title ?? item.title ?? key).trim()
        if (!offerTitle) continue
        const offerServices = Array.isArray(offer.services)
          ? (offer.services as Array<Record<string, unknown>>)
              .map((s) => String(s?.title ?? "").trim())
              .filter(Boolean)
          : []
        const audiences = Array.isArray(offer.audiences)
          ? offer.audiences.map((a) => String(a ?? "").trim()).filter(Boolean)
          : []
        const bodyParts = [
          String(offer.summary ?? "").trim(),
          String(item.description ?? "").trim(),
          ...audiences,
          ...offerServices,
        ].filter(Boolean)

        docs.push(
          makeDoc({
            id: `services:${plugin}:${key}`,
            shortId: key,
            title: offerTitle,
            subtitle: `Tjenester · ${plugin}`,
            plainBody: bodyParts.join(" · "),
            keywords: `services tjenester tilbud ${plugin} ${key}`,
            href: "/services",
            group: "memory",
            kind: "service",
            module: "services",
            sensitive: true,
            updatedAt: data.mtimeIso,
          }),
        )
      }
    } catch {
      // Skip malformed packages.json
    }
  }

  return false
}

function indexTravel(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  if (!roots.travelPath || !existsSync(roots.travelPath)) return false
  const travelDirReal = safeRealpath(join(roots.travelPath, ".."))
  if (!travelDirReal) return false
  const data = readSafeFile(roots.travelPath, travelDirReal)
  if (!data) return false

  try {
    const raw = JSON.parse(data.content) as {
      places?: Array<Record<string, unknown>>
      visits?: Array<Record<string, unknown>>
      aliases?: Array<Record<string, unknown>>
    }
    const visitsByPlace = new Map<number, string[]>()
    for (const v of raw.visits ?? []) {
      const pid = Number(v.place_id ?? 0)
      const text = [v.title, v.purpose, v.training_focus, v.notes]
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .join(" ")
      if (!text) continue
      const list = visitsByPlace.get(pid) ?? []
      list.push(text)
      visitsByPlace.set(pid, list)
    }

    const aliasesByPlace = new Map<number, string[]>()
    for (const a of raw.aliases ?? []) {
      const pid = Number(a.place_id ?? 0)
      const alias = typeof a.alias === "string" ? a.alias.trim() : ""
      if (!alias) continue
      const list = aliasesByPlace.get(pid) ?? []
      list.push(alias)
      aliasesByPlace.set(pid, list)
    }

    for (const p of raw.places ?? []) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const id = Number(p.id ?? 0)
      const placeKey = String(p.place_key ?? id).trim()
      const label = String(p.label ?? p.city ?? placeKey).trim()
      if (!label) continue
      const country = typeof p.country_name === "string" ? p.country_name.trim() : ""
      const region = typeof p.region === "string" ? p.region.trim() : ""
      const city = typeof p.city === "string" ? p.city.trim() : ""
      const status = typeof p.status === "string" ? p.status.trim() : ""
      const notes = typeof p.notes === "string" ? p.notes.trim() : ""
      const aliases = aliasesByPlace.get(id) ?? []
      const visits = visitsByPlace.get(id) ?? []

      docs.push(
        makeDoc({
          id: `travel:place:${placeKey || slugify(label)}`,
          shortId: placeKey || undefined,
          title: label,
          subtitle: ["Reisekart", country || region, status].filter(Boolean).join(" · "),
          plainBody: [city, region, country, notes, ...aliases, ...visits]
            .filter(Boolean)
            .join(" · "),
          keywords: `travel reise reisekart ${country} ${region} ${aliases.join(" ")}`,
          href: "/travel",
          group: "memory",
          kind: "travel-place",
          module: "travel",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  } catch {
    // Isolate malformed travel.json
  }

  return false
}

function indexUserPages(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  const userReal = safeRealpath(roots.userDir)
  if (!userReal) return false
  const cfgPath = join(roots.userDir, "CONFIG", "pages.yaml")
  if (!existsSync(cfgPath) || !isWithinRoot(cfgPath, userReal)) return false

  const data = readSafeFile(cfgPath, userReal)
  if (!data) return false

  try {
    const parsed = Bun.YAML.parse(data.content) as { pages?: unknown } | null
    const list = Array.isArray(parsed?.pages) ? parsed.pages : []
    const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
    const seen = new Set<string>()

    for (const raw of list) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      if (!raw || typeof raw !== "object") continue
      const { slug, title, path } = raw as Record<string, unknown>
      if (typeof slug !== "string" || !USER_PAGE_SLUG_RE.test(slug) || seen.has(slug)) continue
      if (typeof path !== "string") continue
      const expanded = expandTildePath(path, home)
      if (!isAbsolute(expanded) || !HTML_EXTS.has(extname(expanded).toLowerCase())) continue
      seen.add(slug)
      const label = typeof title === "string" && title.trim() ? title.trim() : slug

      // Never expose raw filesystem paths in search results or body
      docs.push(
        makeDoc({
          id: `userpage:${slug}`,
          shortId: slug,
          title: label,
          subtitle: "Egen side · /pages",
          plainBody: `${label} ${slug}`,
          keywords: `pages sider html user-page ${slug}`,
          href: `/pages?p=${encodeURIComponent(slug)}`,
          group: "pages",
          kind: "user-page",
          module: "pages",
          sensitive: true,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  } catch {
    // Isolate malformed pages.yaml
  }

  return false
}

function indexXLikes(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  if (!roots.xLikesDbPath || !existsSync(roots.xLikesDbPath)) return false
  let db: Database | null = null
  try {
    db = new Database(roots.xLikesDbPath, { readonly: true })
    const rows = db
      .query(
        `SELECT id, author_handle, author_name, text, article_title, theme, created_at
         FROM x_like_posts
         ORDER BY in_latest DESC, liked_order ASC
         LIMIT 400`,
      )
      .all() as Array<{
      id: string | number
      author_handle: string | null
      author_name: string | null
      text: string | null
      article_title: string | null
      theme: string | null
      created_at: string | null
    }>

    for (const row of rows) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const id = String(row.id)
      const handle = String(row.author_handle ?? "").trim()
      const authorName = String(row.author_name ?? "").trim()
      const text = String(row.text ?? "").trim()
      const articleTitle = String(row.article_title ?? "").trim()
      const theme = String(row.theme ?? "").trim()
      const title =
        articleTitle ||
        (text ? truncateClean(text, 84) : handle ? `@${handle}` : `X-innlegg ${id}`)

      docs.push(
        makeDoc({
          id: `xlikes:${id}`,
          shortId: handle ? `@${handle}` : id,
          title,
          subtitle: ["X Likes", handle ? `@${handle}` : authorName, theme]
            .filter(Boolean)
            .join(" · "),
          plainBody: [articleTitle, text, authorName, handle].filter(Boolean).join(" "),
          keywords: `x-likes xlikes twitter bookmarks ${handle} ${theme}`,
          href: handle ? `/x-likes?author=${encodeURIComponent(handle)}` : "/x-likes",
          group: "memory",
          kind: "x-like",
          module: "xlikes",
          sensitive: true,
          updatedAt: row.created_at ?? undefined,
        }),
      )
    }
  } catch {
    // Fail-soft when DB is corrupt or table missing
  } finally {
    db?.close()
  }

  return false
}

function indexDashboards(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  const dbPath = join(roots.pulseStateDir, "ai-studio.sqlite")
  if (!existsSync(dbPath)) return false
  const stateReal = safeRealpath(roots.pulseStateDir)
  if (!stateReal || !isWithinRoot(dbPath, stateReal)) return false

  let db: Database | null = null
  try {
    db = new Database(dbPath, { readonly: true })
    const tableCheck = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dashboards'")
      .get()
    if (!tableCheck) return false

    const rows = db
      .query(
        `SELECT id, title, description, status, updated_at
         FROM dashboards
         ORDER BY updated_at DESC
         LIMIT 200`,
      )
      .all() as Array<{
      id: string
      title: string
      description: string | null
      status: string | null
      updated_at: string | null
    }>

    for (const row of rows) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const title = String(row.title ?? "").trim()
      if (!title) continue
      const isDraft = String(row.status ?? "").toLowerCase() === "draft"
      docs.push(
        makeDoc({
          id: `dashboard:${row.id}`,
          shortId: row.id,
          title,
          subtitle: isDraft ? "Dashbord · Utkast" : "Dashbord",
          plainBody: String(row.description ?? "").trim(),
          keywords: `dashboard dashbord ${row.id}`,
          href: `/dashboards?id=${encodeURIComponent(row.id)}`,
          group: "dashboards",
          kind: "dashboard",
          module: "dashboards",
          sensitive: false,
          updatedAt: row.updated_at ?? undefined,
        }),
      )
    }
  } catch {
    // Fail-soft when ai-studio.sqlite is missing/corrupt
  } finally {
    db?.close()
  }

  return false
}

function indexWishes(
  roots: SearchRoots,
  docs: IndexedDoc[],
  deadlineMs: number,
  observer: boolean,
): boolean {
  // Never open or decrypt wishes in Observer / read-only mode
  if (observer) return false

  const dbPath = join(roots.pulseStateDir, "wishes.sqlite")
  if (!existsSync(dbPath)) return false
  const stateReal = safeRealpath(roots.pulseStateDir)
  if (!stateReal || !isWithinRoot(dbPath, stateReal)) return false

  // Strictly read-only: never generate a new .data-key file during search
  const hasEnvKey = Boolean(process.env.LIFEOS_DATA_KEY && process.env.LIFEOS_DATA_KEY.trim())
  const hasKeyFile = existsSync(resolveKeyPath(roots.pulseStateDir))
  if (!roots.keyRing && !hasEnvKey && !hasKeyFile) return false

  let ring: KeyRing
  try {
    ring = roots.keyRing ?? loadKeyRing({ stateDir: roots.pulseStateDir })
  } catch {
    return false
  }

  let db: Database | null = null
  try {
    db = new Database(dbPath, { readonly: true })
    const tableCheck = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wishes'")
      .get()
    if (!tableCheck) return false

    const rows = db
      .query(
        `SELECT id, public_id, kind, importance, place_key, title_enc, status, updated_at
         FROM wishes
         WHERE status IN ('new', 'needs_answer', 'in_progress')
         ORDER BY id DESC
         LIMIT 200`,
      )
      .all() as Array<{
      id: number
      public_id: string
      kind: string
      importance: string
      place_key: string
      title_enc: string
      status: string
      updated_at: string | null
    }>

    for (const row of rows) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      let title = ""
      try {
        title = decryptText(row.title_enc, ring).trim()
      } catch {
        // Isolate individual undecryptable row
        continue
      }
      if (!title) continue

      docs.push(
        makeDoc({
          id: `wish:${row.public_id}`,
          shortId: row.public_id,
          title,
          subtitle: `Ønske · ${row.public_id} · ${row.importance}`,
          plainBody: [row.public_id, row.kind, row.importance, row.place_key, row.status].join(" "),
          keywords: `wish ønske endringsønske ${row.public_id} ${row.place_key} ${row.kind}`,
          href: `/wishes?id=${encodeURIComponent(row.public_id)}`,
          group: "wishes",
          kind: "wish",
          module: "wishes",
          sensitive: true,
          updatedAt: row.updated_at ?? undefined,
        }),
      )
    }
  } catch {
    // Fail-soft when wishes.sqlite is missing or corrupt
  } finally {
    db?.close()
  }

  return false
}

function indexSystem(roots: SearchRoots, docs: IndexedDoc[], deadlineMs: number): boolean {
  let truncated = false

  // 1. Skills: ~/.claude/skills/*/SKILL.md
  const skillsReal = safeRealpath(roots.skillsDir)
  if (skillsReal && existsSync(roots.skillsDir)) {
    let entries: Dirent[] = []
    try {
      entries = readdirSync(roots.skillsDir, { withFileTypes: true })
    } catch {
      entries = []
    }

    for (const entry of entries) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      if (isForbiddenDir(entry.name)) continue
      const skillDir = join(roots.skillsDir, entry.name)
      const skillDirReal = safeRealpath(skillDir)
      if (!skillDirReal) continue
      const skillFile = join(skillDir, "SKILL.md")
      if (!existsSync(skillFile)) continue
      const data = readSafeFile(skillFile, skillDirReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const name = (typeof fm.name === "string" && fm.name) || entry.name
      const desc = typeof fm.description === "string" ? fm.description : ""
      const plainBody = [desc, cleanMarkdownText(body).slice(0, 2000)].filter(Boolean).join(" ")

      docs.push(
        makeDoc({
          id: `system:skill:${entry.name}`,
          shortId: entry.name,
          title: name,
          subtitle: "Skill",
          plainBody,
          keywords: `skill skills ${entry.name} ${name}`,
          href: "/skills",
          group: "system",
          kind: "skill",
          sensitive: false,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // 2. Hooks: ~/.claude/hooks/*.{ts,sh,js}
  const hooksReal = safeRealpath(roots.hooksDir)
  if (hooksReal && existsSync(roots.hooksDir)) {
    const walk = walkSafeFiles(roots.hooksDir, HOOK_EXTS, deadlineMs, { maxDepth: 0 })
    if (walk.truncated) truncated = true

    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, hooksReal)
      if (!data) continue
      const filename = basename(f.path)
      const cleanName = filename
        .replace(/\.hook\.(ts|sh|js)$/i, "")
        .replace(/\.(ts|sh|js)$/i, "")

      const headerSlice = data.content.slice(0, 1500)
      const commentLines = headerSlice
        .split(/\r?\n/)
        .slice(0, 35)
        .filter((l) => /^\s*(\/\*\*|\*|\/\/|#)/.test(l) && !l.startsWith("#!"))
        .map((l) => l.replace(/^\s*(\/\*\*|\*\/|\*|\/\/|#)\s?/, "").trim())
        .filter(Boolean)
        .join(" ")

      docs.push(
        makeDoc({
          id: `system:hook:${filename}`,
          shortId: cleanName,
          title: cleanName,
          subtitle: `Hook · ${filename}`,
          plainBody: commentLines || filename,
          keywords: `hook hooks ${filename} ${cleanName}`,
          href: "/hooks",
          group: "system",
          kind: "hook",
          sensitive: false,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  // 3. Agents: ~/.claude/agents/*.md
  const agentsReal = safeRealpath(roots.agentsDir)
  if (agentsReal && existsSync(roots.agentsDir)) {
    const walk = walkSafeFiles(roots.agentsDir, MD_EXTS, deadlineMs, { maxDepth: 1 })
    if (walk.truncated) truncated = true

    for (const f of walk.files) {
      if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) return true
      const data = readSafeFile(f.path, agentsReal)
      if (!data) continue
      const { fm, body } = stripFrontmatter(data.content)
      const stem = basename(f.path, ".md")
      const title = (typeof fm.name === "string" && fm.name) || extractH1(body) || stem
      const desc = typeof fm.description === "string" ? fm.description : ""
      const plainBody = [desc, cleanMarkdownText(body).slice(0, 2000)].filter(Boolean).join(" ")

      docs.push(
        makeDoc({
          id: `system:agent:${stem}`,
          shortId: stem,
          title,
          subtitle: "Agent",
          plainBody,
          keywords: `agent agents ${stem} ${title}`,
          href: "/agents",
          group: "system",
          kind: "agent",
          sensitive: false,
          updatedAt: data.mtimeIso,
        }),
      )
    }
  }

  return truncated
}

function runIsolatedIndexer(fn: () => boolean): boolean {
  try {
    return fn()
  } catch {
    return false
  }
}

function getOrBuildIndex(
  roots: SearchRoots,
  deadlineMs: number,
  observer: boolean,
): { docs: IndexedDoc[]; truncated: boolean } {
  const key = rootsCacheKey(roots, observer)
  const now = Date.now()
  const cached = indexCache.get(key)
  if (cached && now - cached.builtAt < INDEX_TTL_MS) {
    return { docs: cached.docs, truncated: cached.truncated }
  }

  const docs: IndexedDoc[] = []
  let truncated = false

  const sources: Array<() => boolean> = [
    () => indexNavPages(docs, deadlineMs),
    () => indexDocsPortal(roots, docs, deadlineMs),
    () => indexWiki(roots, docs, deadlineMs, observer),
    () => indexDashboards(roots, docs, deadlineMs),
    () => indexSystem(roots, docs, deadlineMs),
  ]

  if (!observer) {
    sources.push(
      () => indexTelos(roots, docs, deadlineMs),
      () => indexProjects(roots, docs, deadlineMs),
      () => indexWork(roots, docs, deadlineMs),
      () => indexMemory(roots, docs, deadlineMs),
      () => indexVoiceInbox(roots, docs, deadlineMs),
      () => indexServices(roots, docs, deadlineMs),
      () => indexTravel(roots, docs, deadlineMs),
      () => indexUserPages(roots, docs, deadlineMs),
      () => indexXLikes(roots, docs, deadlineMs),
      () => indexWishes(roots, docs, deadlineMs, observer),
    )
  }

  for (const sourceFn of sources) {
    if (performance.now() > deadlineMs || docs.length >= MAX_INDEXED_DOCS) {
      truncated = true
      break
    }
    if (runIsolatedIndexer(sourceFn)) {
      truncated = true
    }
  }

  // Guarantee unique IDs across all indexed items for stable UI keys
  const seenIds = new Map<string, number>()
  for (const doc of docs) {
    const count = seenIds.get(doc.id) ?? 0
    seenIds.set(doc.id, count + 1)
    if (count > 0) {
      doc.id = `${doc.id}:${count + 1}`
      doc.normId = normalizeSearchText(doc.id)
    }
  }

  // Only cache complete (non-budget-aborted) builds when we actually had positive budget
  if (!truncated) {
    indexCache.set(key, { builtAt: now, docs, truncated })
  }
  return { docs, truncated }
}

// ── Visibility & scoring ──

function isDocAllowedByModules(
  doc: IndexedDoc,
  enabledModules?: Record<string, boolean>,
): boolean {
  if (!enabledModules) return true
  if (doc.module && enabledModules[doc.module] === false) return false
  if (!doc.module) {
    const manifestEntry = findManifestEntry(doc.href)
    if (manifestEntry?.module && enabledModules[manifestEntry.module] === false) {
      return false
    }
  }
  return true
}

function isDocAllowedInObserver(doc: IndexedDoc, observer: boolean): boolean {
  if (!observer) return true
  if (OBSERVER_HIDDEN_GROUPS.has(doc.group)) return false
  if (doc.sensitive) return false
  return true
}

function scoreDocument(
  doc: IndexedDoc,
  normQuery: string,
  tokens: string[],
  areaGroup: SearchGroupId | null,
): number {
  for (const token of tokens) {
    if (!doc.normHaystack.includes(token)) return 0
  }

  let score = 30
  if (
    doc.normTitle === normQuery ||
    doc.normId === normQuery ||
    (doc.normShortId && doc.normShortId === normQuery)
  ) {
    score = 100
  } else if (
    doc.normTitle.startsWith(normQuery) ||
    (doc.normShortId && doc.normShortId.startsWith(normQuery))
  ) {
    score = 80
  } else if (
    doc.normTitleWords.some((w) => w.startsWith(normQuery)) ||
    (tokens.length > 1 && tokens.every((t) => doc.normTitleWords.some((w) => w.startsWith(t))))
  ) {
    score = 60
  }

  if (areaGroup && doc.group === areaGroup) {
    score += 25
  }

  return score
}

export function searchCorpus(
  opts: SearchQueryOptions,
  rootOverrides?: Partial<SearchRoots>,
): SearchResponse {
  const startMs = performance.now()
  const budgetMs = opts.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS
  const deadlineMs = startMs + budgetMs
  const rawQuery = (opts.q ?? "").trim().slice(0, MAX_QUERY_CHARS)
  const areaGroup = resolveAreaGroup(opts.area)
  const scopeGroup = resolveScopeGroup(opts.scope)
  const maxAllowedLimit = scopeGroup ? MAX_SCOPED_LIMIT : MAX_LIMIT
  const defaultLimit = scopeGroup ? MAX_SCOPED_LIMIT : DEFAULT_LIMIT
  const limit = Math.max(1, Math.min(maxAllowedLimit, Math.floor(opts.limit ?? defaultLimit)))
  const observerActive = Boolean(opts.observer) || isReadOnly()
  const enabledModules = opts.enabledModules ?? moduleState.enabledModules

  const normQuery = normalizeSearchText(rawQuery)
  const tokens = normQuery.split(/\s+/).filter(Boolean)

  if (tokens.length === 0) {
    return {
      query: rawQuery,
      area: areaGroup,
      scope: scopeGroup,
      tookMs: Math.max(0, Math.round((performance.now() - startMs) * 10) / 10),
      truncated: false,
      cutReason: null,
      indexedCount: 0,
      total: 0,
      groups: [],
    }
  }

  const roots = resolveRoots(rootOverrides)
  const { docs, truncated: indexBudgetHit } = getOrBuildIndex(roots, deadlineMs, observerActive)
  let budgetHit = indexBudgetHit

  const buckets = new Map<SearchGroupId, SearchItem[]>()
  let eligibleDocs = 0

  for (let i = 0; i < docs.length; i++) {
    if ((i & 63) === 0 && performance.now() > deadlineMs) {
      budgetHit = true
      break
    }
    const doc = docs[i]
    if (!isDocAllowedInObserver(doc, observerActive)) continue
    if (!isDocAllowedByModules(doc, enabledModules)) continue
    eligibleDocs += 1

    if (scopeGroup && doc.group !== scopeGroup) continue

    const score = scoreDocument(doc, normQuery, tokens, areaGroup)
    if (score <= 0) continue

    const item: SearchItem = {
      id: doc.id,
      title: doc.title,
      ...(doc.subtitle ? { subtitle: doc.subtitle } : {}),
      ...(doc.plainBody ? { excerpt: buildExcerpt(doc.plainBody, tokens) } : {}),
      href: safeLocalUrl(doc.href, "/"),
      group: doc.group,
      kind: doc.kind,
      score,
      ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
    }

    const list = buckets.get(doc.group)
    if (list) list.push(item)
    else buckets.set(doc.group, [item])
  }

  const groups: SearchGroup[] = []
  let totalMatches = 0

  for (const groupId of GROUP_ORDER) {
    const items = buckets.get(groupId)
    if (!items || items.length === 0) continue
    items.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.updatedAt && b.updatedAt && a.updatedAt !== b.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt)
      }
      return a.title.localeCompare(b.title, "nb-NO")
    })
    totalMatches += items.length
    groups.push({
      id: groupId,
      label: GROUP_LABELS[groupId],
      count: items.length,
      more: false,
      bestScore: items[0].score,
      items,
    })
  }

  groups.sort((a, b) => {
    if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore
    return GROUP_ORDER.indexOf(a.id) - GROUP_ORDER.indexOf(b.id)
  })

  const perGroupCap = scopeGroup ? limit : Math.min(MAX_PER_GROUP, limit)
  let remaining = limit
  let returnedItems = 0
  let limitHit = false
  const trimmedGroups: SearchGroup[] = []

  for (const g of groups) {
    if (remaining <= 0) {
      limitHit = true
      break
    }
    const take = Math.min(g.items.length, perGroupCap, remaining)
    const more = take < g.items.length
    if (more) limitHit = true
    trimmedGroups.push({
      ...g,
      more,
      items: g.items.slice(0, take),
    })
    remaining -= take
    returnedItems += take
  }

  if (returnedItems < totalMatches) limitHit = true

  const cutReason: SearchCutReason = budgetHit ? "budget" : limitHit ? "limit" : null
  const truncated = cutReason !== null

  return {
    query: rawQuery,
    area: areaGroup,
    scope: scopeGroup,
    tookMs: Math.max(0, Math.round((performance.now() - startMs) * 10) / 10),
    truncated,
    cutReason,
    indexedCount: eligibleDocs,
    total: totalMatches,
    groups: trimmedGroups,
  }
}

// ── Freshness summary (real filesystem + Pulse state, zero synthetic values) ──

function formatLocalDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function formatDayLabel(d: Date): string {
  const weekday = NB_WEEKDAYS[d.getDay()]
  const dayNum = String(d.getDate()).padStart(2, "0")
  return `${weekday} ${dayNum}`
}

function daysBetween(olderMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - olderMs) / 86_400_000))
}

function scanNewestMtime(
  dirsOrFiles: string[],
  extensions: Set<string>,
  deadlineMs: number,
): { newestMs: number | null; fileCount: number } {
  let newestMs: number | null = null
  let fileCount = 0

  for (const target of dirsOrFiles) {
    if (performance.now() > deadlineMs) break
    if (!existsSync(target)) continue
    try {
      const st = statSync(target)
      if (st.isFile()) {
        if (isForbiddenFile(basename(target))) continue
        fileCount += 1
        if (newestMs === null || st.mtimeMs > newestMs) newestMs = st.mtimeMs
      } else if (st.isDirectory()) {
        const { files } = walkSafeFiles(target, extensions, deadlineMs, { maxDepth: 3 })
        for (const f of files) {
          fileCount += 1
          if (newestMs === null || f.mtimeMs > newestMs) newestMs = f.mtimeMs
        }
      }
    } catch {
      // Skip inaccessible targets
    }
  }

  return { newestMs, fileCount }
}

interface PulseStateJson {
  startedAt?: number
  jobs?: Record<
    string,
    {
      lastRun?: number
      lastResult?: string
      consecutiveFailures?: number
    }
  >
}

function readPulseState(pulseStateDir: string): {
  state: PulseStateJson | null
  mtimeMs: number | null
  corrupt: boolean
} {
  const statePath = join(pulseStateDir, "state.json")
  if (!existsSync(statePath)) return { state: null, mtimeMs: null, corrupt: false }
  const stateReal = safeRealpath(pulseStateDir)
  if (!stateReal || !isWithinRoot(statePath, stateReal)) {
    return { state: null, mtimeMs: null, corrupt: true }
  }
  try {
    const st = statSync(statePath)
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as PulseStateJson
    return { state: parsed, mtimeMs: st.mtimeMs, corrupt: false }
  } catch {
    return { state: null, mtimeMs: null, corrupt: true }
  }
}

export function buildFreshnessSummary(
  rootOverrides?: Partial<SearchRoots>,
  now: Date = new Date(),
): FreshnessSummaryResponse {
  const roots = resolveRoots(rootOverrides)
  const key = `${rootsCacheKey(roots, false)}|${formatLocalDate(now)}`
  const nowMs = now.getTime()

  const useCache = Math.abs(Date.now() - nowMs) < 5_000
  if (useCache) {
    const cached = freshnessCache.get(key)
    if (cached && Date.now() - cached.builtAt < FRESHNESS_TTL_MS) {
      return cached.payload
    }
  }

  const deadlineMs = performance.now() + 250
  const docExts = new Set([".md", ".yaml", ".yml", ".json", ".toml"])
  const sources: FreshnessSource[] = []

  // 1. Pulse daemon state
  const pulseRead = readPulseState(roots.pulseStateDir)
  let pulseOk = true
  {
    const jobs = pulseRead.state?.jobs ? Object.entries(pulseRead.state.jobs) : []
    const failingJobs = jobs.filter(([, j]) => (j.consecutiveFailures ?? 0) >= 3)
    const warningJobs = jobs.filter(
      ([, j]) => (j.consecutiveFailures ?? 0) > 0 && (j.consecutiveFailures ?? 0) < 3,
    )
    let latestJobMs = pulseRead.mtimeMs
    for (const [, j] of jobs) {
      if (typeof j.lastRun === "number" && (latestJobMs === null || j.lastRun > latestJobMs)) {
        latestJobMs = j.lastRun
      }
    }

    let status: "ok" | "warn" | "err" = "ok"
    let detail = "Pulse aktiv"
    if (pulseRead.corrupt) {
      status = "err"
      pulseOk = false
      detail = "state.json uleselig"
    } else if (failingJobs.length > 0) {
      status = "err"
      pulseOk = false
      detail = `${failingJobs.length} jobb feiler gjentatt`
    } else if (warningJobs.length > 0) {
      status = "warn"
      detail = `${warningJobs.length} jobb med nylig feil`
    } else if (jobs.length > 0) {
      const okCount = jobs.filter(([, j]) => j.lastResult === "ok").length
      detail = `${okCount}/${jobs.length} jobber ok`
    } else if (!pulseRead.state) {
      status = "warn"
      detail = "Ingen state.json funnet"
    }

    sources.push({
      id: "pulse",
      label: "Pulse",
      updatedAt: latestJobMs ? new Date(latestJobMs).toISOString() : null,
      status,
      detail,
    })
  }

  // 2. TELOS
  {
    const telosScan = scanNewestMtime([join(roots.userDir, "TELOS")], docExts, deadlineMs)
    let status: "ok" | "warn" | "err" = "err"
    let detail = "Ingen TELOS-filer funnet"
    if (telosScan.newestMs !== null && telosScan.fileCount > 0) {
      const ageDays = daysBetween(telosScan.newestMs, nowMs)
      status = ageDays <= 14 ? "ok" : "warn"
      detail = `${telosScan.fileCount} filer · ${ageDays === 0 ? "i dag" : `${ageDays} d siden`}`
    }
    sources.push({
      id: "telos",
      label: "TELOS",
      updatedAt: telosScan.newestMs ? new Date(telosScan.newestMs).toISOString() : null,
      status,
      detail,
    })
  }

  // 3. Projects
  {
    const projScan = scanNewestMtime([join(roots.userDir, "PROJECTS.md")], docExts, deadlineMs)
    let status: "ok" | "warn" | "err" = "err"
    let detail = "PROJECTS.md mangler"
    if (projScan.newestMs !== null) {
      const ageDays = daysBetween(projScan.newestMs, nowMs)
      status = ageDays <= 30 ? "ok" : "warn"
      detail = ageDays === 0 ? "Oppdatert i dag" : `Oppdatert for ${ageDays} d siden`
    }
    sources.push({
      id: "projects",
      label: "Prosjekter",
      updatedAt: projScan.newestMs ? new Date(projScan.newestMs).toISOString() : null,
      status,
      detail,
    })
  }

  // 4. Work (work-cache.json + USER/WORK + MEMORY/WORK)
  {
    const workCachePath = join(roots.pulseStateDir, "work-cache.json")
    const workScan = scanNewestMtime(
      [workCachePath, join(roots.userDir, "WORK"), join(roots.memoryDir, "WORK")],
      docExts,
      deadlineMs,
    )
    let issueCount: number | null = null
    const stateReal = safeRealpath(roots.pulseStateDir)
    if (stateReal && existsSync(workCachePath) && isWithinRoot(workCachePath, stateReal)) {
      try {
        const parsed = JSON.parse(readFileSync(workCachePath, "utf-8")) as { issues?: unknown[] }
        if (Array.isArray(parsed.issues)) issueCount = parsed.issues.length
      } catch {
        // Ignore parse error
      }
    }
    let status: "ok" | "warn" | "err" = "err"
    let detail = "Ingen arbeidsdata funnet"
    if (workScan.newestMs !== null && workScan.fileCount > 0) {
      const ageDays = daysBetween(workScan.newestMs, nowMs)
      status = ageDays <= 7 ? "ok" : "warn"
      detail =
        issueCount !== null
          ? `${issueCount} saker i cache · ${workScan.fileCount} filer`
          : `${workScan.fileCount} arbeidsfiler`
    }
    sources.push({
      id: "work",
      label: "Arbeid",
      updatedAt: workScan.newestMs ? new Date(workScan.newestMs).toISOString() : null,
      status,
      detail,
    })
  }

  // 5. Memory (PRINCIPAL, DIGITAL_ASSISTANT, SETUP, MEMORY/OBSERVABILITY)
  {
    const memScan = scanNewestMtime(
      [
        join(roots.userDir, "PRINCIPAL"),
        join(roots.userDir, "DIGITAL_ASSISTANT"),
        join(roots.userDir, "SETUP"),
        join(roots.memoryDir, "OBSERVABILITY", "review-state.json"),
      ],
      docExts,
      deadlineMs,
    )
    let status: "ok" | "warn" | "err" = "err"
    let detail = "Ingen minnefiler funnet"
    if (memScan.newestMs !== null && memScan.fileCount > 0) {
      const ageDays = daysBetween(memScan.newestMs, nowMs)
      status = ageDays <= 14 ? "ok" : "warn"
      detail = `${memScan.fileCount} filer · ${ageDays === 0 ? "i dag" : `${ageDays} d siden`}`
    }
    sources.push({
      id: "memory",
      label: "Minne",
      updatedAt: memScan.newestMs ? new Date(memScan.newestMs).toISOString() : null,
      status,
      detail,
    })
  }

  // 6. Real 7-day activity track
  const dayCounts = new Map<string, number>()
  const days: Array<{ date: string; label: string; isToday: boolean }> = []
  const todayDate = formatLocalDate(now)

  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset)
    const dateStr = formatLocalDate(d)
    days.push({
      date: dateStr,
      label: formatDayLabel(d),
      isToday: dateStr === todayDate,
    })
    dayCounts.set(dateStr, 0)
  }

  const seenPaths = new Set<string>()
  const trackExts = new Set([".md", ".json", ".jsonl", ".yaml", ".yml", ".toml"])
  for (const dir of [roots.userDir, roots.memoryDir]) {
    if (!existsSync(dir)) continue
    const walk = walkSafeFiles(dir, trackExts, deadlineMs, { maxDepth: 4 })
    for (const f of walk.files) {
      const real = safeRealpath(f.path) ?? f.path
      if (seenPaths.has(real)) continue
      seenPaths.add(real)
      const dateStr = formatLocalDate(new Date(f.mtimeMs))
      if (dayCounts.has(dateStr)) {
        dayCounts.set(dateStr, (dayCounts.get(dateStr) ?? 0) + 1)
      }
    }
  }

  if (pulseRead.state?.jobs) {
    for (const job of Object.values(pulseRead.state.jobs)) {
      if (typeof job.lastRun !== "number") continue
      const dateStr = formatLocalDate(new Date(job.lastRun))
      if (dayCounts.has(dateStr)) {
        dayCounts.set(dateStr, (dayCounts.get(dateStr) ?? 0) + 1)
      }
    }
  }

  const track7d: FreshnessDayTrack[] = days.map((d) => {
    const count = dayCounts.get(d.date) ?? 0
    const status: "ok" | "empty" | "today" = d.isToday ? "today" : count > 0 ? "ok" : "empty"
    return {
      date: d.date,
      label: d.label,
      count,
      status,
    }
  })

  let latestSourceMs: number | null = null
  for (const s of sources) {
    if (!s.updatedAt) continue
    const ms = Date.parse(s.updatedAt)
    if (!Number.isNaN(ms) && (latestSourceMs === null || ms > latestSourceMs)) {
      latestSourceMs = ms
    }
  }

  const updatedAt = latestSourceMs ? new Date(latestSourceMs).toISOString() : now.toISOString()

  const thresholds: Record<string, number> = {
    pulse: 1,
    telos: 14,
    projects: 30,
    work: 7,
    memory: 14,
  }
  const gradeFromPct = (pct: number): string => {
    if (pct >= 90) return "A"
    if (pct >= 75) return "B"
    if (pct >= 60) return "C"
    if (pct >= 40) return "D"
    return "F"
  }

  const files: FreshnessFileCompat[] = sources.map((s) => {
    const threshold = thresholds[s.id] ?? 14
    const parsedMs = s.updatedAt ? Date.parse(s.updatedAt) : NaN
    const ageDays = Number.isNaN(parsedMs) ? threshold * 2 : daysBetween(parsedMs, nowMs)
    const pct =
      s.status === "err"
        ? 0
        : s.status === "ok"
          ? Math.max(70, Math.min(100, Math.round(100 - (ageDays / Math.max(1, threshold)) * 25)))
          : Math.max(
              20,
              Math.min(69, Math.round(70 - (ageDays / Math.max(1, threshold * 2)) * 40)),
            )
    return {
      slug: s.id,
      name: s.label,
      age_days: ageDays,
      threshold_days: threshold,
      pct,
      grade: gradeFromPct(pct),
      stale: s.status !== "ok",
      why: s.detail,
    }
  })

  const total = files.length
  const freshCount = files.filter((f) => !f.stale).length
  const staleCount = total - freshCount
  const overallPct =
    total > 0 ? Math.round(files.reduce((sum, f) => sum + f.pct, 0) / total) : 0
  const mostStale =
    files
      .filter((f) => f.stale)
      .sort((a, b) => b.age_days - a.age_days)[0] ?? null

  const payload: FreshnessSummaryResponse = {
    pulseOk,
    updatedAt,
    sources,
    track7d,
    total,
    fresh_count: freshCount,
    stale_count: staleCount,
    overall_pct: overallPct,
    overall_grade: gradeFromPct(overallPct),
    updated_at: updatedAt,
    activity_7d: track7d.map((d) => d.count),
    most_stale: mostStale,
    files,
  }

  if (useCache) {
    freshnessCache.set(key, { builtAt: Date.now(), payload })
  }

  return payload
}

// ── Lifecycle & HTTP handler ──

export async function start(opts?: { enabledModules?: Record<string, boolean> }): Promise<void> {
  moduleState.running = true
  moduleState.startedAt = new Date()
  if (opts?.enabledModules) {
    moduleState.enabledModules = { ...opts.enabledModules }
  }
  console.log(`[${MODULE_NAME}] started`)
}

export async function stop(): Promise<void> {
  moduleState.running = false
  moduleState.enabledModules = undefined
  invalidateSearchIndex()
}

export function setEnabledModules(modules: Record<string, boolean> | undefined): void {
  moduleState.enabledModules = modules ? { ...modules } : undefined
}

export function invalidateSearchIndex(): void {
  indexCache.clear()
  freshnessCache.clear()
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      uptime_s: moduleState.startedAt
        ? Math.floor((Date.now() - moduleState.startedAt.getTime()) / 1000)
        : 0,
      cached_indexes: indexCache.size,
    },
  }
}

function isObserverHeader(req: Request): boolean {
  const raw = (req.headers.get("x-lifeos-observer") ?? "").trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes"
}

export async function handleRequest(
  req: Request,
  pathname: string,
  rootOverrides?: SearchHandleOptions,
  extraOpts?: { enabledModules?: Record<string, boolean>; observer?: boolean },
): Promise<Response | null> {
  const enabledModules = extraOpts?.enabledModules ?? rootOverrides?.enabledModules
  const explicitObserver = extraOpts?.observer ?? rootOverrides?.observer

  if (pathname === "/api/freshness/summary") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed")
    }
    const summary = buildFreshnessSummary(rootOverrides)
    return Response.json(summary, {
      status: 200,
      headers: NO_STORE_HEADERS,
    })
  }

  if (pathname === "/api/search/refresh") {
    if (req.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed")
    }
    invalidateSearchIndex()
    return Response.json(
      { ok: true, cleared: true, refreshedAt: new Date().toISOString() },
      { status: 200, headers: NO_STORE_HEADERS },
    )
  }

  if (pathname !== "/api/search") return null

  const headerObserver = isObserverHeader(req)

  if (req.method === "POST") {
    let rawText = ""
    try {
      rawText = await req.text()
    } catch {
      return errorResponse(400, "invalid_json", "Unable to read request body")
    }
    if (rawText.length > MAX_POST_BODY_BYTES) {
      return errorResponse(413, "payload_too_large", "Request body too large")
    }

    let body: Record<string, unknown> = {}
    if (rawText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawText)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return errorResponse(400, "invalid_json", "JSON body must be an object")
        }
        body = parsed as Record<string, unknown>
      } catch {
        return errorResponse(400, "invalid_json", "Invalid JSON body")
      }
    }

    const q = typeof body.q === "string" ? body.q : ""
    const area = typeof body.area === "string" ? body.area : undefined
    const scope = typeof body.scope === "string" ? body.scope : undefined
    const limit =
      typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined
    const bodyObserver = body.observer === true
    const observer = Boolean(explicitObserver) || headerObserver || bodyObserver || isReadOnly()

    const result = searchCorpus(
      { q, area, scope, limit, enabledModules, observer },
      rootOverrides,
    )
    return Response.json(result, {
      status: 200,
      headers: NO_STORE_HEADERS,
    })
  }

  if (req.method === "GET") {
    const url = new URL(req.url)
    const q = url.searchParams.get("q") ?? ""
    const area = url.searchParams.get("area") ?? undefined
    const scope = url.searchParams.get("scope") ?? undefined
    const limitParam = url.searchParams.get("limit")
    const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : undefined
    const limit = parsedLimit && Number.isFinite(parsedLimit) ? parsedLimit : undefined
    const queryObserver = url.searchParams.get("observer") === "1"
    const observer = Boolean(explicitObserver) || headerObserver || queryObserver || isReadOnly()

    const result = searchCorpus(
      { q, area, scope, limit, enabledModules, observer },
      rootOverrides,
    )
    return Response.json(result, {
      status: 200,
      headers: NO_STORE_HEADERS,
    })
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed")
}
