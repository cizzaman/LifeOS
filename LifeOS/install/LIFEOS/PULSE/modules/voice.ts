/**
 * Pulse Voice Hub Module (Voice Inbox, Tex / Relay, Desktop Dictation)
 *
 * Strictly read-only status and item inspection API for the three voice and
 * messaging subsystems:
 *   - GET /api/voice/status          -> combined status for Voice Inbox, Relay, Dictation
 *   - GET /api/voice/items           -> recent processed Voice Inbox notes & blog drafts
 *   - GET /api/voice/item?id=...     -> single Voice Inbox markdown document (preview)
 *
 * Security invariants:
 *   - Strictly read-only. Never writes to disk.
 *   - Never returns secrets, tokens, keys, or secret file paths.
 *   - Enforces realpath confinement inside configured directories (no traversal or symlink escape).
 *   - Degrades gracefully when configs, directories, or systemctl are unavailable.
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"

// ── Types ──

export type SystemdState =
  | "active"
  | "inactive"
  | "activating"
  | "failed"
  | "not-installed"
  | "unavailable"

export interface SystemdUnitStatus {
  unit: string
  state: SystemdState
  active: boolean
  installed: boolean
}

export interface VoiceInboxQueueCounts {
  inn: number
  ut: number
  blogg: number
  arkiv: number
  feil: number
}

export interface VoiceInboxDirSummary {
  inn: string
  ut: string
  blogg: string
  arkiv: string
  feil: string
}

export interface VoiceInboxStatus {
  configured: boolean
  baseDir: string
  baseDirExists: boolean
  dirs: VoiceInboxDirSummary
  counts: VoiceInboxQueueCounts
  totalProcessed: number
  service: SystemdUnitStatus
  gpuVenvReady: boolean
  gpuVenvPath: string
  whisperModel: string
  whisperBackend: string
  whisperLanguage: string
  defaultMode: string
}

export interface RelayApprovalSummary {
  id: string
  category: string
  summary: string
  status: string
  createdAt: string
  expiresAt: string
}

export interface RelayThreadSummary {
  threadId: string
  transport: string
  messageCount: number
  updatedAt: string
  summaryPreview: string
}

export interface RelayStatus {
  configured: boolean
  transport: string | null
  guardScope: string | null
  allowedSendersCount: number
  workerConfigured: boolean
  telegramConfigured: boolean
  voiceReplyEnabled: boolean
  whisperModel: string | null
  whisperBackend: string | null
  service: SystemdUnitStatus
  pendingApprovalsCount: number
  totalApprovalsCount: number
  pendingApprovals: RelayApprovalSummary[]
  threadCount: number
  recentThreads: RelayThreadSummary[]
}

export interface DictationStatus {
  configured: boolean
  platform: string
  tapThresholdMs: number
  prerollMs: number
  ringBufferSeconds: number
  whisperModel: string
  service: SystemdUnitStatus
  prerollSocketExists: boolean
  prerollSocketPath: string
}

export interface VoiceStatusResponse {
  updatedAt: string
  voiceInbox: VoiceInboxStatus
  relay: RelayStatus
  dictation: DictationStatus
}

export type VoiceItemKind = "note" | "blog"

export interface VoiceInboxItem {
  id: string
  title: string
  kind: VoiceItemKind
  filename: string
  relPath: string
  modifiedAt: string
  sizeBytes: number
  excerpt: string
}

export interface VoiceInboxItemDetail extends VoiceInboxItem {
  content: string
}

export interface VoiceItemsResponse {
  total: number
  items: VoiceInboxItem[]
}

export interface VoiceModuleOptions {
  homeDir?: string
  userDir?: string
  voiceInboxConfigPath?: string
  voiceInboxBaseDir?: string
  voiceInboxVenvPython?: string
  relayConfigPath?: string
  relayStateDir?: string
  dictationConfigPath?: string
  dictationCacheDir?: string
  checkUnit?: (unitName: string) => SystemdUnitStatus
  now?: Date
}

// ── Constants ──

const MODULE_NAME = "voice"
const MAX_MD_BYTES = 256 * 1024
const MAX_JSON_BYTES = 512 * 1024
const MAX_EXCERPT_CHARS = 300
const DEFAULT_ITEMS_LIMIT = 50
const MAX_ITEMS_LIMIT = 200
const SYSTEMCTL_TIMEOUT_MS = 1500

const FORBIDDEN_DIRS = new Set([
  ".git",
  ".next",
  ".cache",
  "node_modules",
  "credentials",
  "secrets",
  "__pycache__",
  ".ssh",
  ".gnupg",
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

const AUXILIARY_BLOG_FILES = new Set(["transcript.md", "cover-brief.md"])

let moduleState = {
  running: false,
  startedAt: null as Date | null,
}

// ── Security & path helpers ──

function expandHome(raw: string | undefined, home: string): string {
  if (!raw) return ""
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (trimmed === "~") return home
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2))
  }
  if (/^\$\{?HOME\}?(\/|$)/.test(trimmed)) {
    return trimmed.replace(/^\$\{?HOME\}?/, home)
  }
  return trimmed
}

function collapseHome(absPath: string, home: string): string {
  if (absPath === home) return "~"
  if (absPath.startsWith(home + sep)) {
    return "~/" + absPath.slice(home.length + 1)
  }
  return absPath
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

function isWithinRoot(targetPath: string, rootReal: string): boolean {
  const targetReal = safeRealpath(targetPath)
  if (!targetReal) return false
  return targetReal === rootReal || targetReal.startsWith(rootReal + sep)
}

function isForbiddenDir(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.startsWith(".") || lower.startsWith("_")) return true
  return FORBIDDEN_DIRS.has(lower)
}

function isForbiddenFile(name: string): boolean {
  const lower = name.toLowerCase()
  if (!lower || lower.startsWith(".")) return true
  if (lower === "env" || lower.endsWith(".env") || lower.includes(".env.")) return true
  if (lower.includes(".bak")) return true
  const ext = extname(lower)
  if (SECRET_EXTENSIONS.has(ext)) return true
  if (/\.(token|key|pem|secret|secrets|credentials)(?:\.|$)/.test(lower)) return true
  if (/^(credentials|secrets?|tokens?|auth|passwords?|apikeys?|api_keys?|private_?keys?|id_rsa|id_ed25519)(?:\.|$)/.test(lower)) {
    return true
  }
  return false
}

export function redactSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]")
    .replace(/(bot)[0-9]{6,}:[A-Za-z0-9_-]{20,}/g, "$1[REDACTED]")
    .replace(/\b(token|secret|password|apikey|api_key)\s*[:=]\s*[^\s,"'`}]+/gi, "$1=[REDACTED]")
}

function readJsonFileSafe(filePath: string, maxBytes = MAX_JSON_BYTES): Record<string, unknown> | null {
  if (!filePath || !existsSync(filePath)) return null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size > maxBytes) return null
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function readJsonConfined(filePath: string, rootDir: string, maxBytes = MAX_JSON_BYTES): Record<string, unknown> | null {
  const rootReal = safeRealpath(rootDir)
  if (!rootReal || !existsSync(filePath)) return null
  if (!isWithinRoot(filePath, rootReal)) return null
  return readJsonFileSafe(filePath, maxBytes)
}

function dedupeDirs(candidates: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of candidates) {
    if (!dir) continue
    const resolved = resolve(dir)
    const real = safeRealpath(resolved)
    const key = real ?? resolved
    if (seen.has(key)) continue
    seen.add(key)
    out.push(resolved)
  }
  return out
}

// ── Systemd status helper ──

export function defaultCheckSystemdUnit(unitName: string, homeDir: string): SystemdUnitStatus {
  const unitFile = join(homeDir, ".config", "systemd", "user", unitName)
  const localUnitExists = existsSync(unitFile)

  try {
    const res = Bun.spawnSync(["systemctl", "--user", "is-active", unitName], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: SYSTEMCTL_TIMEOUT_MS,
    })
    const stdout = new TextDecoder().decode(res.stdout).trim().toLowerCase()

    if (stdout === "active") {
      return { unit: unitName, state: "active", active: true, installed: true }
    }
    if (stdout === "activating" || stdout === "reloading") {
      return { unit: unitName, state: "activating", active: false, installed: true }
    }
    if (stdout === "failed") {
      return { unit: unitName, state: "failed", active: false, installed: true }
    }
    if (stdout === "inactive" || stdout === "dead" || stdout === "deactivating") {
      if (localUnitExists) {
        return { unit: unitName, state: "inactive", active: false, installed: true }
      }
      return { unit: unitName, state: "not-installed", active: false, installed: false }
    }

    if (res.exitCode !== 0 && !stdout) {
      return {
        unit: unitName,
        state: localUnitExists ? "inactive" : "unavailable",
        active: false,
        installed: localUnitExists,
      }
    }

    return {
      unit: unitName,
      state: localUnitExists ? "inactive" : "not-installed",
      active: false,
      installed: localUnitExists,
    }
  } catch {
    return {
      unit: unitName,
      state: "unavailable",
      active: false,
      installed: localUnitExists,
    }
  }
}

// ── Voice Inbox directory resolution ──

export interface ResolvedVoiceInboxDirs {
  configPath: string
  configured: boolean
  baseDir: string
  inn: string[]
  ut: string[]
  blogg: string[]
  arkiv: string[]
  feil: string[]
  rawConfig: Record<string, unknown> | null
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined
}

export function resolveVoiceInboxDirs(opts?: VoiceModuleOptions): ResolvedVoiceInboxDirs {
  const home = opts?.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const userDir = opts?.userDir ?? join(home, ".claude", "LIFEOS", "USER")

  const envConfig = !opts?.userDir && !opts?.voiceInboxConfigPath
    ? expandHome(process.env.LIFEOS_VOICE_INBOX_CONFIG, home)
    : ""
  const configPath = opts?.voiceInboxConfigPath ?? (envConfig || join(userDir, "VOICE_INBOX", "config.json"))
  const rawConfig = readJsonFileSafe(configPath)
  const configured = rawConfig !== null

  const cfgBase = asNonEmptyString(rawConfig?.baseDir) ?? asNonEmptyString(rawConfig?.rootDir)
  const cfgInbox = asNonEmptyString(rawConfig?.inboxDir)
  const cfgOutput = asNonEmptyString(rawConfig?.outputDir) ?? asNonEmptyString(rawConfig?.doneDir)
  const cfgBlog = asNonEmptyString(rawConfig?.blogDir) ?? asNonEmptyString(rawConfig?.draftsDir)
  const cfgArchive = asNonEmptyString(rawConfig?.archiveDir)
  const cfgError = asNonEmptyString(rawConfig?.errorDir) ?? asNonEmptyString(rawConfig?.failedDir)

  const envBase = !opts?.voiceInboxBaseDir && !opts?.userDir
    ? expandHome(process.env.LIFEOS_VOICE_INBOX_DIR, home)
    : ""

  const baseDir = resolve(
    opts?.voiceInboxBaseDir
      ? expandHome(opts.voiceInboxBaseDir, home)
      : cfgBase
        ? expandHome(cfgBase, home)
        : cfgInbox
          ? dirname(resolve(expandHome(cfgInbox, home)))
          : envBase || join(home, "Opptak"),
  )

  const inn = dedupeDirs([
    cfgInbox ? expandHome(cfgInbox, home) : join(baseDir, "inn"),
  ])
  const ut = dedupeDirs(
    cfgOutput
      ? [expandHome(cfgOutput, home)]
      : [join(baseDir, "ut"), join(baseDir, "ferdig")],
  )
  const blogg = dedupeDirs(
    cfgBlog
      ? [expandHome(cfgBlog, home)]
      : [join(baseDir, "blogg"), join(baseDir, "utkast")],
  )
  const arkiv = dedupeDirs([
    cfgArchive ? expandHome(cfgArchive, home) : join(baseDir, "arkiv"),
  ])
  const feil = dedupeDirs(
    cfgError
      ? [expandHome(cfgError, home)]
      : [join(baseDir, "feil"), join(baseDir, "feilet")],
  )

  return {
    configPath,
    configured,
    baseDir,
    inn,
    ut,
    blogg,
    arkiv,
    feil,
    rawConfig,
  }
}

// ── File walking & counting ──

interface WalkedEntry {
  fullPath: string
  relPath: string
  baseDir: string
  mtimeIso: string
  mtimeMs: number
  sizeBytes: number
}

function walkConfinedFiles(
  baseDir: string,
  options: { maxDepth?: number; mdOnly?: boolean; skipAuxiliaryBlog?: boolean } = {},
): WalkedEntry[] {
  if (!existsSync(baseDir)) return []
  const rootReal = safeRealpath(baseDir)
  if (!rootReal) return []

  const maxDepth = options.maxDepth ?? 2
  const mdOnly = options.mdOnly ?? false
  const skipAuxiliaryBlog = options.skipAuxiliaryBlog ?? false
  const results: WalkedEntry[] = []

  function visit(dir: string, depth: number) {
    if (depth > maxDepth) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (isForbiddenDir(entry.name)) continue
        if (!isWithinRoot(fullPath, rootReal)) continue
        visit(fullPath, depth + 1)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (isForbiddenFile(entry.name)) continue
        const ext = extname(entry.name).toLowerCase()
        if (mdOnly && ext !== ".md") continue
        if (skipAuxiliaryBlog && depth > 0 && AUXILIARY_BLOG_FILES.has(entry.name.toLowerCase())) {
          continue
        }
        if (!isWithinRoot(fullPath, rootReal)) continue
        try {
          const st = statSync(fullPath)
          if (!st.isFile()) continue
          if (mdOnly && st.size > MAX_MD_BYTES) continue
          results.push({
            fullPath,
            relPath: relative(baseDir, fullPath).replace(/[\\/]+/g, "/"),
            baseDir,
            mtimeIso: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
          })
        } catch {
          // Skip broken/unreadable files
        }
      }
    }
  }

  visit(baseDir, 0)
  return results
}

function countBucketFiles(
  dirs: string[],
  options: { mdOnly?: boolean; skipAuxiliaryBlog?: boolean } = {},
): number {
  const seen = new Set<string>()
  for (const dir of dirs) {
    for (const f of walkConfinedFiles(dir, { maxDepth: 2, ...options })) {
      const real = safeRealpath(f.fullPath) ?? f.fullPath
      seen.add(real)
    }
  }
  return seen.size
}

// ── Markdown parsing helpers ──

function stripFrontmatter(raw: string): { fm: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { fm: {}, body: raw }

  const fm: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    if (!line || line.startsWith(" ") || line.startsWith("\t")) continue
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "")
    if (key) fm[key] = val
  }
  return { fm, body: raw.slice(match[0].length) }
}

function extractH1(body: string): string | null {
  const m = body.match(/^#\s+(.+)$/m)
  return m ? m[1].replace(/[*_`]/g, "").trim() : null
}

function cleanMarkdownForExcerpt(md: string): string {
  return md
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function truncateClean(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxLen) return clean
  const sliced = clean.slice(0, Math.max(0, maxLen - 1))
  const lastSpace = sliced.lastIndexOf(" ")
  const cut = lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced
  return `${cut.trimEnd()}…`
}

function deriveItemTitle(fm: Record<string, string>, body: string, relPath: string): string {
  if (fm.title && fm.title.trim()) return redactSecrets(fm.title.trim())
  const h1 = extractH1(body)
  if (h1) return redactSecrets(h1)

  const parts = relPath.split("/").filter(Boolean)
  const fileStem = basename(relPath, ".md")
  if (fileStem.toLowerCase() === "draft" && parts.length >= 2) {
    return parts[parts.length - 2]
  }
  return fileStem
}

// ── Builders ──

export function buildVoiceStatus(opts?: VoiceModuleOptions): VoiceStatusResponse {
  const home = opts?.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const userDir = opts?.userDir ?? join(home, ".claude", "LIFEOS", "USER")
  const now = opts?.now ?? new Date()
  const nowMs = now.getTime()
  const checkUnit = opts?.checkUnit ?? ((u: string) => defaultCheckSystemdUnit(u, home))

  // 1. Voice Inbox
  const viDirs = resolveVoiceInboxDirs({ ...opts, homeDir: home, userDir })
  const counts: VoiceInboxQueueCounts = {
    inn: countBucketFiles(viDirs.inn),
    ut: countBucketFiles(viDirs.ut, { mdOnly: true }),
    blogg: countBucketFiles(viDirs.blogg, { mdOnly: true, skipAuxiliaryBlog: true }),
    arkiv: countBucketFiles(viDirs.arkiv),
    feil: countBucketFiles(viDirs.feil),
  }

  const gpuVenvPath = resolve(
    opts?.voiceInboxVenvPython
      ? expandHome(opts.voiceInboxVenvPython, home)
      : join(home, ".local", "share", "lifeos-voice-inbox", ".venv", "bin", "python"),
  )
  const gpuVenvReady = existsSync(gpuVenvPath) || existsSync(gpuVenvPath + "3")

  const viWhisper = (viDirs.rawConfig?.whisper ?? {}) as Record<string, unknown>
  const viClaude = (viDirs.rawConfig?.claude ?? {}) as Record<string, unknown>

  const voiceInbox: VoiceInboxStatus = {
    configured: viDirs.configured,
    baseDir: collapseHome(viDirs.baseDir, home),
    baseDirExists: existsSync(viDirs.baseDir),
    dirs: {
      inn: collapseHome(viDirs.inn[0], home),
      ut: collapseHome(viDirs.ut[0], home),
      blogg: collapseHome(viDirs.blogg[0], home),
      arkiv: collapseHome(viDirs.arkiv[0], home),
      feil: collapseHome(viDirs.feil[0], home),
    },
    counts,
    totalProcessed: counts.ut + counts.blogg,
    service: checkUnit("com.lifeos.voice-inbox.path"),
    gpuVenvReady,
    gpuVenvPath: collapseHome(gpuVenvPath, home),
    whisperModel: asNonEmptyString(viWhisper.model) ?? "NbAiLab/nb-whisper-medium",
    whisperBackend: asNonEmptyString(viWhisper.backend) ?? "auto",
    whisperLanguage: asNonEmptyString(viWhisper.language) ?? "auto",
    defaultMode: asNonEmptyString(viClaude.defaultMode) ?? "auto",
  }

  // 2. Tex / Relay (strictly never returns secrets/tokens or token file paths)
  const relayConfigPath =
    opts?.relayConfigPath ??
    (!opts?.userDir && process.env.LIFEOS_RELAY_CONFIG
      ? resolve(expandHome(process.env.LIFEOS_RELAY_CONFIG, home))
      : join(userDir, "RELAY", "config.json"))
  const relayCfg = readJsonFileSafe(relayConfigPath)
  const relayConfigured = relayCfg !== null

  const relayStateDir = resolve(
    opts?.relayStateDir
      ? expandHome(opts.relayStateDir, home)
      : asNonEmptyString(relayCfg?.stateDir)
        ? expandHome(String(relayCfg!.stateDir), home)
        : join(userDir, "RELAY", "state"),
  )

  const approvalsDoc = readJsonConfined(join(relayStateDir, "approvals.json"), relayStateDir)
  const rawApprovals = Array.isArray(approvalsDoc?.approvals) ? approvalsDoc.approvals : []
  const pendingApprovals: RelayApprovalSummary[] = []
  for (const item of rawApprovals) {
    if (!item || typeof item !== "object") continue
    const a = item as Record<string, unknown>
    if (a.status !== "pending") continue
    const expiresAt = typeof a.expiresAt === "string" ? a.expiresAt : ""
    if (expiresAt && !Number.isNaN(Date.parse(expiresAt)) && Date.parse(expiresAt) <= nowMs) {
      continue
    }
    pendingApprovals.push({
      id: typeof a.id === "string" ? a.id : "unknown",
      category: typeof a.category === "string" ? a.category : "action",
      summary: truncateClean(
        redactSecrets(
          typeof a.summary === "string" && a.summary
            ? a.summary
            : typeof a.prompt === "string"
              ? a.prompt
              : "Venter på godkjenning",
        ),
        180,
      ),
      status: "pending",
      createdAt: typeof a.createdAt === "string" ? a.createdAt : "",
      expiresAt,
    })
  }
  pendingApprovals.sort((a, b) => b.createdAt.localeCompare(a.createdAt))

  const threadsDoc = readJsonConfined(join(relayStateDir, "threads.json"), relayStateDir)
  const rawThreadsMap =
    threadsDoc?.threads && typeof threadsDoc.threads === "object" && !Array.isArray(threadsDoc.threads)
      ? (threadsDoc.threads as Record<string, unknown>)
      : {}
  const recentThreads: RelayThreadSummary[] = []
  for (const [key, val] of Object.entries(rawThreadsMap)) {
    if (!val || typeof val !== "object") continue
    const t = val as Record<string, unknown>
    const messages = Array.isArray(t.messages) ? t.messages : []
    const lastMsg = messages.length > 0 ? (messages[messages.length - 1] as Record<string, unknown>) : null
    const rawPreview =
      (typeof lastMsg?.text === "string" && lastMsg.text.trim()) ||
      (typeof t.summary === "string" && t.summary.trim()) ||
      ""
    recentThreads.push({
      threadId: typeof t.threadId === "string" ? t.threadId : key,
      transport: typeof t.transport === "string" ? t.transport : "unknown",
      messageCount: messages.length,
      updatedAt: typeof t.updatedAt === "string" ? t.updatedAt : "",
      summaryPreview: truncateClean(redactSecrets(rawPreview), 180),
    })
  }
  recentThreads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  const relayWhisper = (relayCfg?.whisper ?? {}) as Record<string, unknown>
  const relayVoiceReply = (relayCfg?.voiceReply ?? {}) as Record<string, unknown>
  const relayWorker = relayCfg?.worker && typeof relayCfg.worker === "object" && !Array.isArray(relayCfg.worker)
    ? (relayCfg.worker as Record<string, unknown>)
    : null
  const relayTelegram = relayCfg?.telegram && typeof relayCfg.telegram === "object" && !Array.isArray(relayCfg.telegram)
    ? (relayCfg.telegram as Record<string, unknown>)
    : null

  const relay: RelayStatus = {
    configured: relayConfigured,
    transport: asNonEmptyString(relayCfg?.transport) ?? null,
    guardScope: asNonEmptyString(relayCfg?.guardScope) ?? null,
    allowedSendersCount: Array.isArray(relayCfg?.allowedSenders) ? relayCfg.allowedSenders.length : 0,
    workerConfigured: Boolean(relayWorker && asNonEmptyString(relayWorker.url)),
    telegramConfigured: Boolean(relayTelegram && asNonEmptyString(relayTelegram.botTokenFile)),
    voiceReplyEnabled: Boolean(relayVoiceReply.enabled),
    whisperModel: asNonEmptyString(relayWhisper.model) ?? null,
    whisperBackend: asNonEmptyString(relayWhisper.backend) ?? null,
    service: checkUnit("com.lifeos.relay.service"),
    pendingApprovalsCount: pendingApprovals.length,
    totalApprovalsCount: rawApprovals.length,
    pendingApprovals: pendingApprovals.slice(0, 20),
    threadCount: recentThreads.length,
    recentThreads: recentThreads.slice(0, 20),
  }

  // 3. Desktop Dictation
  const dictCandidatePaths = opts?.dictationConfigPath
    ? [opts.dictationConfigPath]
    : [
        join(userDir, "DICTATION", "config.json"),
        join(userDir, "CUSTOMIZATIONS", "DICTATION", "config.json"),
      ]
  let dictCfg: Record<string, unknown> | null = null
  for (const p of dictCandidatePaths) {
    dictCfg = readJsonFileSafe(p)
    if (dictCfg) break
  }

  const dictInner =
    dictCfg?.config && typeof dictCfg.config === "object" && !Array.isArray(dictCfg.config)
      ? (dictCfg.config as Record<string, unknown>)
      : dictCfg ?? {}
  const dictLinux =
    dictCfg?.linux && typeof dictCfg.linux === "object" && !Array.isArray(dictCfg.linux)
      ? (dictCfg.linux as Record<string, unknown>)
      : {}

  const dictCacheDir = resolve(
    opts?.dictationCacheDir
      ? expandHome(opts.dictationCacheDir, home)
      : asNonEmptyString(dictInner.cacheDir)
        ? expandHome(String(dictInner.cacheDir), home)
        : join(home, ".cache", "lifeos-dictation"),
  )
  const prerollSocketPath = join(dictCacheDir, "preroll.sock")
  const prerollSocketExists = existsSync(prerollSocketPath)

  const dictation: DictationStatus = {
    configured: dictCfg !== null,
    platform: asNonEmptyString(dictInner.platform) ?? (process.platform === "darwin" ? "macos" : "linux"),
    tapThresholdMs:
      typeof dictInner.tapThresholdMs === "number" && Number.isFinite(dictInner.tapThresholdMs)
        ? dictInner.tapThresholdMs
        : 400,
    prerollMs:
      typeof dictInner.prerollMs === "number" && Number.isFinite(dictInner.prerollMs)
        ? dictInner.prerollMs
        : 350,
    ringBufferSeconds:
      typeof dictInner.ringBufferSeconds === "number" && Number.isFinite(dictInner.ringBufferSeconds)
        ? dictInner.ringBufferSeconds
        : 2,
    whisperModel: asNonEmptyString(dictLinux.whisperModel) ?? asNonEmptyString(dictInner.whisperModel) ?? "NbAiLab/nb-whisper-medium",
    service: checkUnit("com.lifeos.dictation-preroll.service"),
    prerollSocketExists,
    prerollSocketPath: collapseHome(prerollSocketPath, home),
  }

  return {
    updatedAt: now.toISOString(),
    voiceInbox,
    relay,
    dictation,
  }
}

export function listVoiceItems(
  opts?: VoiceModuleOptions & { kind?: VoiceItemKind | null; q?: string; limit?: number },
): VoiceItemsResponse {
  const dirs = resolveVoiceInboxDirs(opts)
  const items: VoiceInboxItem[] = []
  const seenReal = new Set<string>()

  const scanGroup = (groupDirs: string[], kind: VoiceItemKind, skipAux: boolean) => {
    for (const dir of groupDirs) {
      const entries = walkConfinedFiles(dir, { maxDepth: 2, mdOnly: true, skipAuxiliaryBlog: skipAux })
      for (const entry of entries) {
        const real = safeRealpath(entry.fullPath)
        if (!real || seenReal.has(real)) continue
        seenReal.add(real)

        let raw = ""
        try {
          raw = readFileSync(entry.fullPath, "utf-8")
        } catch {
          continue
        }

        const { fm, body } = stripFrontmatter(raw)
        const title = deriveItemTitle(fm, body, entry.relPath)
        const cleanedBody = redactSecrets(cleanMarkdownForExcerpt(body))
        const excerpt = truncateClean(cleanedBody, MAX_EXCERPT_CHARS)

        items.push({
          id: `${kind}:${entry.relPath}`,
          title,
          kind,
          filename: basename(entry.fullPath),
          relPath: entry.relPath,
          modifiedAt: entry.mtimeIso,
          sizeBytes: entry.sizeBytes,
          excerpt,
        })
      }
    }
  }

  if (!opts?.kind || opts.kind === "note") {
    scanGroup(dirs.ut, "note", false)
  }
  if (!opts?.kind || opts.kind === "blog") {
    scanGroup(dirs.blogg, "blog", true)
  }

  items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))

  const query = (opts?.q ?? "").trim().toLowerCase()
  const filtered = query
    ? items.filter(
        (it) =>
          it.title.toLowerCase().includes(query) ||
          it.filename.toLowerCase().includes(query) ||
          it.excerpt.toLowerCase().includes(query),
      )
    : items

  const limit = Math.max(1, Math.min(MAX_ITEMS_LIMIT, Math.floor(opts?.limit ?? DEFAULT_ITEMS_LIMIT)))
  return {
    total: filtered.length,
    items: filtered.slice(0, limit),
  }
}

export function getVoiceItemDetail(
  itemId: string,
  opts?: VoiceModuleOptions,
): { status: 200; item: VoiceInboxItemDetail } | { status: 400 | 403 | 404; error: string } {
  const raw = (itemId ?? "").trim()
  if (!raw || raw.includes("\0") || raw.includes("\\")) {
    return { status: 400, error: "Invalid item id" }
  }

  const colonIdx = raw.indexOf(":")
  if (colonIdx <= 0) {
    return { status: 400, error: "Invalid item id format" }
  }

  const kind = raw.slice(0, colonIdx)
  const relPath = raw.slice(colonIdx + 1)
  if (kind !== "note" && kind !== "blog") {
    return { status: 400, error: "Unsupported item kind" }
  }

  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.startsWith("~") ||
    relPath.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    return { status: 403, error: "Path traversal rejected" }
  }

  const fname = basename(relPath)
  if (isForbiddenFile(fname) || extname(fname).toLowerCase() !== ".md") {
    return { status: 403, error: "File type not allowed" }
  }

  const dirs = resolveVoiceInboxDirs(opts)
  const allowedDirs = kind === "note" ? dirs.ut : dirs.blogg

  for (const dir of allowedDirs) {
    const rootReal = safeRealpath(dir)
    if (!rootReal) continue
    const candidate = resolve(dir, relPath)
    if (!existsSync(candidate)) continue

    if (!isWithinRoot(candidate, rootReal)) {
      return { status: 403, error: "Symlink escape rejected" }
    }

    try {
      const st = statSync(candidate)
      if (!st.isFile() || st.size > MAX_MD_BYTES) {
        return { status: 404, error: "Item unavailable" }
      }
      const rawContent = readFileSync(candidate, "utf-8")
      const safeContent = redactSecrets(rawContent)
      const { fm, body } = stripFrontmatter(safeContent)
      const title = deriveItemTitle(fm, body, relPath)
      const excerpt = truncateClean(cleanMarkdownForExcerpt(body), MAX_EXCERPT_CHARS)

      return {
        status: 200,
        item: {
          id: `${kind}:${relPath}`,
          title,
          kind,
          filename: fname,
          relPath,
          modifiedAt: st.mtime.toISOString(),
          sizeBytes: st.size,
          excerpt,
          content: safeContent,
        },
      }
    } catch {
      return { status: 404, error: "Unable to read item" }
    }
  }

  return { status: 404, error: "Item not found" }
}

// ── Lifecycle & HTTP handler ──

export async function start(): Promise<void> {
  moduleState.running = true
  moduleState.startedAt = new Date()
  console.log(`[${MODULE_NAME}] hub started`)
}

export async function stop(): Promise<void> {
  moduleState.running = false
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      uptime_s: moduleState.startedAt
        ? Math.floor((Date.now() - moduleState.startedAt.getTime()) / 1000)
        : 0,
    },
  }
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: VoiceModuleOptions,
): Promise<Response | null> {
  if (
    pathname !== "/api/voice/status" &&
    pathname !== "/api/voice/items" &&
    pathname !== "/api/voice/item"
  ) {
    return null
  }

  if (req.method !== "GET") {
    return Response.json({ error: "Method not allowed" }, { status: 405 })
  }

  const headers = { "Cache-Control": "no-store" }

  if (pathname === "/api/voice/status") {
    const payload = buildVoiceStatus(opts)
    return Response.json(payload, { status: 200, headers })
  }

  const url = new URL(req.url)

  if (pathname === "/api/voice/item") {
    const id = url.searchParams.get("id") ?? ""
    const res = getVoiceItemDetail(id, opts)
    if (res.status !== 200) {
      return Response.json({ error: res.error }, { status: res.status, headers })
    }
    return Response.json({ item: res.item }, { status: 200, headers })
  }

  // GET /api/voice/items (supports ?item=<id> detail lookup or filtered list)
  const itemParam = url.searchParams.get("item")
  if (itemParam !== null) {
    const res = getVoiceItemDetail(itemParam, opts)
    if (res.status !== 200) {
      return Response.json({ error: res.error }, { status: res.status, headers })
    }
    return Response.json({ item: res.item }, { status: 200, headers })
  }

  const rawKind = url.searchParams.get("kind")
  const kind: VoiceItemKind | null = rawKind === "note" || rawKind === "blog" ? rawKind : null
  const q = url.searchParams.get("q") ?? undefined
  const limitParam = url.searchParams.get("limit")
  const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : undefined
  const limit = parsedLimit && Number.isFinite(parsedLimit) ? parsedLimit : undefined

  const payload = listVoiceItems({ ...opts, kind, q, limit })
  return Response.json(payload, { status: 200, headers })
}
