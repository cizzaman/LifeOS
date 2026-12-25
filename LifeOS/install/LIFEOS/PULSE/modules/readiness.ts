/**
 * Pulse Readiness Module (`GET /api/readiness`) & Shared Readiness Engine
 *
 * Performs 11 structured operational checks without side effects:
 *   1. Bun runtime version
 *   2. Observability/out/index.html existence, integrity (no __next_error__), and freshness
 *   3. USER/ and MEMORY/ symlinks/directories exist and are writable
 *   4. Disk space on stateDir (< 10 GB warn, < 2 GB fail)
 *   5. SQLite WAL + integrity_check + /proc/mounts via inspectAllLifeosDatabases()
 *   6. PULSE.toml (+ optional PULSE.user.toml) valid TOML + resolveModules()
 *   7. Security guards (host-guard, tailnet-guard configuration, LIFEOS_PULSE_BIND_ALL !== "1")
 *   8. Encryption key availability via loadKeyRing()
 *   9. Optional integrations: mail transport + Chromium PDF renderer (non-fatal pass/warn)
 *  10. Latest backup age in LIFEOS_BACKUP_DIR / ~/.cache/lifeos-backups (> 48h -> warn)
 *  11. Local clock NTP sync via timedatectl (fail-soft warn if unavailable)
 */

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statfsSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  loadKeyRing,
  resolveKeyPath,
  resolvePulseStateDir,
} from "../lib/crypto.ts"
import { isLoopbackHostHeader } from "../lib/host-guard.ts"
import { resolveMailTransport, type MailTransport } from "../lib/mail-transport.ts"
import { resolveModules } from "../lib/modules.ts"
import { isReadOnly } from "../lib/read-only.ts"
import { errorResponse } from "../lib/security-headers.ts"
import { inspectAllLifeosDatabases } from "../lib/sqlite-inspector.ts"

export type ReadinessStatus = "pass" | "warn" | "fail"

export interface ReadinessCheck {
  id: string
  label: string
  status: ReadinessStatus
  detail: string
}

export interface ReadinessReport {
  status: ReadinessStatus
  checkedAt: string
  checks: ReadinessCheck[]
}

export interface ReadinessOptions {
  bunVersion?: string
  pulseDir?: string
  outDir?: string
  srcDir?: string
  userDir?: string
  memoryDir?: string
  stateDir?: string
  pulseTomlPath?: string
  pulseUserTomlPath?: string
  backupDir?: string
  env?: Record<string, string | undefined>
  mountsContent?: string
  now?: Date
  getFreeDiskBytes?: (dir: string) => number | null
  probeNtp?: () => Promise<string | null>
  findChromium?: () => string | null
  mailTransport?: MailTransport
  allowCreateKey?: boolean
}

const MODULE_NAME = "readiness"
const GB = 1024 ** 3
const DISK_WARN_BYTES = 10 * GB
const DISK_FAIL_BYTES = 2 * GB
const BACKUP_WARN_HOURS = 48
const BUILD_STALE_DAYS = 30

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const

const moduleState = {
  running: false,
  startedAt: null as Date | null,
}

function defaultHomeDir(env: Record<string, string | undefined>): string {
  return env.HOME ?? env.USERPROFILE ?? homedir()
}

function defaultPulseDir(env: Record<string, string | undefined>): string {
  if (env.LIFEOS_PULSE_DIR?.trim()) return resolve(env.LIFEOS_PULSE_DIR.trim())
  return resolve(import.meta.dir, "..")
}

function defaultLifeosDir(env: Record<string, string | undefined>): string {
  const home = defaultHomeDir(env)
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude")
  if (env.LIFEOS_DIR?.trim()) return resolve(env.LIFEOS_DIR.trim())
  return join(claudeDir, "LIFEOS")
}

export function defaultBackupDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.LIFEOS_BACKUP_DIR?.trim()
  if (explicit) return resolve(explicit)
  return join(defaultHomeDir(env), ".cache", "lifeos-backups")
}

function defaultGetFreeDiskBytes(targetDir: string): number | null {
  let cursor = resolve(targetDir)
  for (let i = 0; i < 12; i++) {
    if (existsSync(cursor)) {
      try {
        const st = statfsSync(cursor)
        const free = Number(st.bavail) * Number(st.bsize)
        return Number.isFinite(free) && free >= 0 ? free : null
      } catch {
        return null
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

function defaultFindChromium(env: Record<string, string | undefined>): string | null {
  const explicit = env.LIFEOS_CHROMIUM_BIN?.trim()
  if (explicit && existsSync(explicit)) return explicit

  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/brave-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  for (const bin of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    try {
      const found = Bun.which(bin)
      if (found) return found
    } catch {
      // ignore
    }
  }
  return null
}

async function defaultProbeNtp(): Promise<string | null> {
  if (process.platform !== "linux") return null
  try {
    const bin = Bun.which("timedatectl")
    if (!bin) return null
    const proc = Bun.spawn([bin, "show", "-p", "NTPSynchronized", "--value"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    })
    const result = await Promise.race([
      (async () => {
        const out = await new Response(proc.stdout).text()
        const code = await proc.exited
        return code === 0 ? out.trim().toLowerCase() : null
      })(),
      new Promise<null>((resolveTimer) =>
        setTimeout(() => {
          try {
            proc.kill(9)
          } catch {
            // already exited
          }
          resolveTimer(null)
        }, 2_000),
      ),
    ])
    return result
  } catch {
    return null
  }
}

function newestMtimeInDir(dir: string, maxDepth = 4): number | null {
  if (!existsSync(dir)) return null
  let newest: number | null = null
  const visit = (cur: string, depth: number) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue
      const full = join(cur, e.name)
      if (e.isDirectory()) {
        visit(full, depth + 1)
      } else if (e.isFile()) {
        try {
          const m = statSync(full).mtimeMs
          if (newest === null || m > newest) newest = m
        } catch {
          // ignore
        }
      }
    }
  }
  visit(dir, 0)
  return newest
}

function checkBunRuntime(bunVersion: string): ReadinessCheck {
  if (!bunVersion) {
    return {
      id: "bun_runtime",
      label: "Bun runtime",
      status: "fail",
      detail: "Bun runtime-versjon kunne ikke leses",
    }
  }
  const match = bunVersion.match(/^(\d+)\.(\d+)/)
  if (!match) {
    return {
      id: "bun_runtime",
      label: "Bun runtime",
      status: "warn",
      detail: `Ukjent Bun-versjonsformat: ${bunVersion}`,
    }
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major < 1) {
    return {
      id: "bun_runtime",
      label: "Bun runtime",
      status: "fail",
      detail: `Bun v${bunVersion} er for gammel (krever >= 1.0)`,
    }
  }
  if (major === 1 && minor < 1) {
    return {
      id: "bun_runtime",
      label: "Bun runtime",
      status: "warn",
      detail: `Bun v${bunVersion} (anbefalt >= 1.1)`,
    }
  }
  return {
    id: "bun_runtime",
    label: "Bun runtime",
    status: "pass",
    detail: `Bun v${bunVersion}`,
  }
}

function checkObservabilityBuild(
  outDir: string,
  srcDir: string | null,
  nowMs: number,
): ReadinessCheck {
  const indexPath = join(outDir, "index.html")
  if (!existsSync(indexPath)) {
    return {
      id: "observability_build",
      label: "Observability-bygg",
      status: "fail",
      detail: `Observability/out/index.html mangler (${indexPath}) — kjør make build`,
    }
  }

  let st
  let html = ""
  try {
    st = statSync(indexPath)
    html = readFileSync(indexPath, "utf-8")
  } catch (err) {
    return {
      id: "observability_build",
      label: "Observability-bygg",
      status: "fail",
      detail: `Kunne ikke lese index.html: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (html.includes("__next_error__")) {
    return {
      id: "observability_build",
      label: "Observability-bygg",
      status: "fail",
      detail: "Observability/out/index.html inneholder __next_error__",
    }
  }

  const ageDays = Math.max(0, Math.floor((nowMs - st.mtimeMs) / 86_400_000))
  if (srcDir && existsSync(srcDir)) {
    const newestSrc = newestMtimeInDir(srcDir, 5)
    if (newestSrc !== null && newestSrc > st.mtimeMs + 60_000) {
      return {
        id: "observability_build",
        label: "Observability-bygg",
        status: "warn",
        detail: `index.html er eldre enn kildefiler i Observability/src (kjør make build)`,
      }
    }
  }

  if (ageDays > BUILD_STALE_DAYS) {
    return {
      id: "observability_build",
      label: "Observability-bygg",
      status: "warn",
      detail: `index.html er ${ageDays} dager gammel (> ${BUILD_STALE_DAYS}d)`,
    }
  }

  return {
    id: "observability_build",
    label: "Observability-bygg",
    status: "pass",
    detail: `index.html fersk (${ageDays === 0 ? "i dag" : `${ageDays}d siden`})`,
  }
}

function checkUserMemoryDirs(userDir: string, memoryDir: string): ReadinessCheck {
  const issues: string[] = []
  const targets = [
    { label: "USER", path: userDir },
    { label: "MEMORY", path: memoryDir },
  ]

  for (const t of targets) {
    if (!existsSync(t.path)) {
      issues.push(`${t.label} mangler (${t.path})`)
      continue
    }
    try {
      const st = statSync(t.path)
      if (!st.isDirectory()) {
        issues.push(`${t.label} er ikke en katalog`)
        continue
      }
      accessSync(t.path, fsConstants.R_OK | fsConstants.W_OK)
    } catch {
      issues.push(`${t.label} er ikke skrivbar`)
    }
  }

  if (issues.length > 0) {
    return {
      id: "user_memory_dirs",
      label: "USER/ og MEMORY/-kataloger",
      status: "fail",
      detail: issues.join("; "),
    }
  }

  return {
    id: "user_memory_dirs",
    label: "USER/ og MEMORY/-kataloger",
    status: "pass",
    detail: "USER/ og MEMORY/ finnes og er skrivbare",
  }
}

function checkDiskSpace(
  stateDir: string,
  getFreeBytes: (dir: string) => number | null,
): ReadinessCheck {
  const freeBytes = getFreeBytes(stateDir)
  if (freeBytes === null) {
    return {
      id: "disk_space",
      label: "Diskplass (stateDir)",
      status: "warn",
      detail: "Kunne ikke lese tilgjengelig diskplass for stateDir",
    }
  }

  const freeGb = Math.round((freeBytes / GB) * 10) / 10
  if (freeBytes < DISK_FAIL_BYTES) {
    return {
      id: "disk_space",
      label: "Diskplass (stateDir)",
      status: "fail",
      detail: `Kritisk lav diskplass: ${freeGb} GB ledig (< 2 GB)`,
    }
  }
  if (freeBytes < DISK_WARN_BYTES) {
    return {
      id: "disk_space",
      label: "Diskplass (stateDir)",
      status: "warn",
      detail: `Lav diskplass: ${freeGb} GB ledig (< 10 GB)`,
    }
  }
  return {
    id: "disk_space",
    label: "Diskplass (stateDir)",
    status: "pass",
    detail: `${freeGb} GB ledig på stateDir`,
  }
}

function checkSqliteStorage(stateDir: string, mountsContent?: string): ReadinessCheck {
  const inspection = inspectAllLifeosDatabases(stateDir, mountsContent)
  if (!inspection.ok) {
    const failed = inspection.databases
      .filter((d) => (d.exists ? !d.ok : !d.localFsOk))
      .map((d) => `${d.name}: ${d.issues.join(", ")}`)
    return {
      id: "sqlite_storage",
      label: "SQLite WAL & integritet",
      status: "fail",
      detail: failed.join(" | ") || "SQLite-lagringskontroll feilet",
    }
  }

  const fsType = inspection.databases.find((d) => d.fsType)?.fsType ?? "lokalt"
  if (inspection.existingCount === 0) {
    return {
      id: "sqlite_storage",
      label: "SQLite WAL & integritet",
      status: "pass",
      detail: `Ingen SQLite-databaser opprettet ennå (${fsType} filsystem ok)`,
    }
  }

  return {
    id: "sqlite_storage",
    label: "SQLite WAL & integritet",
    status: "pass",
    detail: `${inspection.existingCount} SQLite-database(r) ok (WAL + integrity_check + ${fsType})`,
  }
}

function checkPulseConfig(
  pulseTomlPath: string,
  pulseUserTomlPath?: string,
): { check: ReadinessCheck; modules: Record<string, boolean> | null } {
  if (!existsSync(pulseTomlPath)) {
    return {
      check: {
        id: "pulse_config",
        label: "PULSE.toml & moduler",
        status: "fail",
        detail: `PULSE.toml mangler (${pulseTomlPath})`,
      },
      modules: null,
    }
  }

  let systemParsed: Record<string, unknown>
  try {
    systemParsed = Bun.TOML.parse(readFileSync(pulseTomlPath, "utf-8")) as Record<string, unknown>
  } catch (err) {
    return {
      check: {
        id: "pulse_config",
        label: "PULSE.toml & moduler",
        status: "fail",
        detail: `Ugyldig PULSE.toml: ${err instanceof Error ? err.message : String(err)}`,
      },
      modules: null,
    }
  }

  let userParsed: Record<string, unknown> | undefined
  if (pulseUserTomlPath && existsSync(pulseUserTomlPath)) {
    try {
      userParsed = Bun.TOML.parse(readFileSync(pulseUserTomlPath, "utf-8")) as Record<
        string,
        unknown
      >
    } catch (err) {
      return {
        check: {
          id: "pulse_config",
          label: "PULSE.toml & moduler",
          status: "fail",
          detail: `Ugyldig PULSE.user.toml: ${err instanceof Error ? err.message : String(err)}`,
        },
        modules: null,
      }
    }
  }

  const modules = resolveModules(systemParsed, userParsed)
  const enabledCount = Object.values(modules).filter(Boolean).length
  const disabledCount = Object.keys(modules).length - enabledCount

  return {
    check: {
      id: "pulse_config",
      label: "PULSE.toml & moduler",
      status: "pass",
      detail: `Gyldig TOML · ${enabledCount} aktive, ${disabledCount} avslåtte moduler`,
    },
    modules,
  }
}

function checkSecurityGuards(env: Record<string, string | undefined>): ReadinessCheck {
  if ((env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1") {
    return {
      id: "security_guards",
      label: "Sikkerhetsvakter",
      status: "fail",
      detail: "LIFEOS_PULSE_BIND_ALL=1 er satt — Pulse må kun binde til 127.0.0.1",
    }
  }

  // Self-verify host-guard invariant
  const hostGuardOk =
    isLoopbackHostHeader("127.0.0.1:31337", 31337) &&
    !isLoopbackHostHeader("127.0.0.1.evil.example:31337", 31337)
  if (!hostGuardOk) {
    return {
      id: "security_guards",
      label: "Sikkerhetsvakter",
      status: "fail",
      detail: "host-guard selvsjekk feilet",
    }
  }

  const extraHosts = (env.LIFEOS_PULSE_EXTRA_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const allowedLogins = (env.LIFEOS_PULSE_ALLOWED_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  if (extraHosts.length > 0 && allowedLogins.length === 0) {
    return {
      id: "security_guards",
      label: "Sikkerhetsvakter",
      status: "warn",
      detail:
        "LIFEOS_PULSE_EXTRA_HOSTS er satt uten LIFEOS_PULSE_ALLOWED_LOGINS (tailnet-guard avviser proxiede forespørsler)",
    }
  }

  return {
    id: "security_guards",
    label: "Sikkerhetsvakter",
    status: "pass",
    detail:
      allowedLogins.length > 0
        ? `Loopback-binding, host-guard ok, tailnet-guard (${allowedLogins.length} tillatt innlogging)`
        : "Loopback-binding, host-guard ok, tailnet-guard fail-closed",
  }
}

function checkEncryptionKey(
  stateDir: string,
  env: Record<string, string | undefined>,
  allowCreateKey: boolean,
): ReadinessCheck {
  const envKey = env.LIFEOS_DATA_KEY?.trim()
  const keyPath = resolveKeyPath(stateDir)
  const keyFileExists = existsSync(keyPath)

  if (!envKey && !keyFileExists && (!allowCreateKey || isReadOnly())) {
    return {
      id: "encryption_key",
      label: "Krypteringsnøkkel",
      status: "warn",
      detail: "Ingen LIFEOS_DATA_KEY eller state/.data-key funnet ennå (opprettes ved første krypterte skriving)",
    }
  }

  try {
    const ring = loadKeyRing({
      stateDir,
      primaryKey: envKey || undefined,
      previousKeys: env.LIFEOS_DATA_PREVIOUS_KEYS,
    })

    if (ring.source === "file" && ring.keyPath && existsSync(ring.keyPath)) {
      const mode = statSync(ring.keyPath).mode & 0o777
      if ((mode & 0o077) !== 0) {
        return {
          id: "encryption_key",
          label: "Krypteringsnøkkel",
          status: "warn",
          detail: `Nøkkelfil har for åpne rettigheter (${mode.toString(8)}, forventet 600)`,
        }
      }
    }

    const prevInfo = ring.previous.length > 0 ? ` (+ ${ring.previous.length} roterte)` : ""
    return {
      id: "encryption_key",
      label: "Krypteringsnøkkel",
      status: "pass",
      detail: `AES-256-GCM nøkkel tilgjengelig (${ring.source}${prevInfo})`,
    }
  } catch (err) {
    return {
      id: "encryption_key",
      label: "Krypteringsnøkkel",
      status: "fail",
      detail: `Krypteringsnøkkel feilet: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function checkMailAndPdf(
  modules: Record<string, boolean> | null,
  env: Record<string, string | undefined>,
  mailTransportOverride: MailTransport | undefined,
  findChromium: () => string | null,
): ReadinessCheck {
  const transport =
    mailTransportOverride ??
    resolveMailTransport((env.LIFEOS_MAIL_TRANSPORT?.trim() as "disabled" | "memory" | "gws" | "webhook") || undefined)
  const mailConfigured = transport.isConfigured()
  const pdfEnabled = modules?.export_pdf === true
  const chromium = findChromium()

  const mailPart = mailConfigured
    ? `E-post: ${transport.name} (klar)`
    : `E-post: ${transport.name} (valgfri, ikke konfigurert)`
  const pdfPart = chromium
    ? `PDF: Chromium tilgjengelig (${pdfEnabled ? "aktivert" : "valgfri, avslått i modul"})`
    : `PDF: Chromium ikke funnet (${pdfEnabled ? "export_pdf=true mangler binær" : "valgfri"})`

  if (pdfEnabled && !chromium) {
    return {
      id: "mail_and_pdf",
      label: "E-post & PDF-renderer",
      status: "warn",
      detail: `${mailPart} · ${pdfPart}`,
    }
  }

  if (!mailConfigured) {
    return {
      id: "mail_and_pdf",
      label: "E-post & PDF-renderer",
      status: "warn",
      detail: `${mailPart} · ${pdfPart}`,
    }
  }

  return {
    id: "mail_and_pdf",
    label: "E-post & PDF-renderer",
    status: "pass",
    detail: `${mailPart} · ${pdfPart}`,
  }
}

function checkBackupAge(backupDir: string, nowMs: number): ReadinessCheck {
  if (!existsSync(backupDir)) {
    return {
      id: "backup_age",
      label: "Backup-alder",
      status: "warn",
      detail: `Backupkatalog mangler (${backupDir}) — kjør Backup.ts backup`,
    }
  }

  const manifestPaths: string[] = []
  const rootManifest = join(backupDir, "manifest.json")
  if (existsSync(rootManifest)) manifestPaths.push(rootManifest)

  try {
    for (const entry of readdirSync(backupDir)) {
      if (entry.startsWith(".")) continue
      const candidate = join(backupDir, entry, "manifest.json")
      if (existsSync(candidate)) manifestPaths.push(candidate)
    }
  } catch {
    return {
      id: "backup_age",
      label: "Backup-alder",
      status: "warn",
      detail: `Kunne ikke lese backupkatalog (${backupDir})`,
    }
  }

  if (manifestPaths.length === 0) {
    return {
      id: "backup_age",
      label: "Backup-alder",
      status: "warn",
      detail: `Ingen manifest.json funnet i ${backupDir}`,
    }
  }

  let newestMs = -1
  for (const mPath of manifestPaths) {
    try {
      const raw = JSON.parse(readFileSync(mPath, "utf-8")) as {
        createdAt?: string
        created_at?: string
        timestamp?: string
      }
      const ts = raw.createdAt ?? raw.created_at ?? raw.timestamp
      let ms = ts ? Date.parse(ts) : Number.NaN
      if (Number.isNaN(ms)) ms = statSync(mPath).mtimeMs
      if (ms > newestMs) newestMs = ms
    } catch {
      // Skip corrupt manifest
    }
  }

  if (newestMs < 0) {
    return {
      id: "backup_age",
      label: "Backup-alder",
      status: "warn",
      detail: "Ingen gyldig backup-manifest kunne leses",
    }
  }

  const ageHours = Math.max(0, Math.round(((nowMs - newestMs) / 3_600_000) * 10) / 10)
  if (ageHours > BACKUP_WARN_HOURS) {
    return {
      id: "backup_age",
      label: "Backup-alder",
      status: "warn",
      detail: `Siste backup er ${ageHours}t gammel (> ${BACKUP_WARN_HOURS}t)`,
    }
  }

  return {
    id: "backup_age",
    label: "Backup-alder",
    status: "pass",
    detail: `Siste backup for ${ageHours}t siden`,
  }
}

async function checkClockSync(probeNtp: () => Promise<string | null>): Promise<ReadinessCheck> {
  const value = await probeNtp()
  if (value === "yes") {
    return {
      id: "clock_sync",
      label: "Lokal klokkesynk (NTP)",
      status: "pass",
      detail: "NTP synkronisert (NTPSynchronized=yes)",
    }
  }
  if (value === "no") {
    return {
      id: "clock_sync",
      label: "Lokal klokkesynk (NTP)",
      status: "warn",
      detail: "Klokke ikke NTP-synkronisert (NTPSynchronized=no)",
    }
  }
  return {
    id: "clock_sync",
    label: "Lokal klokkesynk (NTP)",
    status: "warn",
    detail: "Kunne ikke verifisere NTP-synk via timedatectl (utilgjengelig)",
  }
}

export async function runReadinessChecks(opts?: ReadinessOptions): Promise<ReadinessReport> {
  const env = opts?.env ?? (process.env as Record<string, string | undefined>)
  const now = opts?.now ?? new Date()
  const nowMs = now.getTime()

  const pulseDir = opts?.pulseDir ?? defaultPulseDir(env)
  const lifeosDir = defaultLifeosDir(env)
  const outDir = opts?.outDir ?? join(pulseDir, "Observability", "out")
  const srcDir = opts?.srcDir ?? join(pulseDir, "Observability", "src")
  const userDir = opts?.userDir ?? env.LIFEOS_USER_DIR?.trim() ?? join(lifeosDir, "USER")
  const memoryDir = opts?.memoryDir ?? join(lifeosDir, "MEMORY")
  const stateDir = opts?.stateDir ?? resolvePulseStateDir()
  const pulseTomlPath = opts?.pulseTomlPath ?? join(pulseDir, "PULSE.toml")
  const pulseUserTomlPath =
    opts?.pulseUserTomlPath ?? join(userDir, "CONFIG", "PULSE.user.toml")
  const backupDir = opts?.backupDir ?? defaultBackupDir(env)
  const bunVersion = opts?.bunVersion ?? (typeof Bun !== "undefined" ? Bun.version : "")

  const configOutcome = checkPulseConfig(pulseTomlPath, pulseUserTomlPath)
  const clockCheck = await checkClockSync(opts?.probeNtp ?? defaultProbeNtp)

  const checks: ReadinessCheck[] = [
    checkBunRuntime(bunVersion),
    checkObservabilityBuild(outDir, srcDir, nowMs),
    checkUserMemoryDirs(userDir, memoryDir),
    checkDiskSpace(stateDir, opts?.getFreeDiskBytes ?? defaultGetFreeDiskBytes),
    checkSqliteStorage(stateDir, opts?.mountsContent),
    configOutcome.check,
    checkSecurityGuards(env),
    checkEncryptionKey(stateDir, env, opts?.allowCreateKey ?? false),
    checkMailAndPdf(
      configOutcome.modules,
      env,
      opts?.mailTransport,
      opts?.findChromium ?? (() => defaultFindChromium(env)),
    ),
    checkBackupAge(backupDir, nowMs),
    clockCheck,
  ]

  let overall: ReadinessStatus = "pass"
  if (checks.some((c) => c.status === "fail")) {
    overall = "fail"
  } else if (checks.some((c) => c.status === "warn")) {
    overall = "warn"
  }

  return {
    status: overall,
    checkedAt: now.toISOString(),
    checks,
  }
}

export function formatReadinessSummaryLine(report: ReadinessReport): string {
  const passCount = report.checks.filter((c) => c.status === "pass").length
  const warnCount = report.checks.filter((c) => c.status === "warn").length
  const failCount = report.checks.filter((c) => c.status === "fail").length
  return `Readiness: ${report.status.toUpperCase()} (${passCount} pass, ${warnCount} warn, ${failCount} fail)`
}

export function formatReadinessTable(report: ReadinessReport): string {
  const icon = (s: ReadinessStatus): string =>
    s === "pass" ? "PASS" : s === "warn" ? "WARN" : "FAIL"

  const lines: string[] = [
    `LifeOS Readiness — ${report.status.toUpperCase()} (${report.checkedAt})`,
    "",
  ]
  const idWidth = Math.max(18, ...report.checks.map((c) => c.id.length))
  for (const c of report.checks) {
    lines.push(`  [${icon(c.status)}]  ${c.id.padEnd(idWidth)}  ${c.label}: ${c.detail}`)
  }
  lines.push("")
  lines.push(formatReadinessSummaryLine(report))
  return lines.join("\n")
}

// ── Pulse Module Lifecycle & HTTP Handler ──

export async function start(): Promise<void> {
  moduleState.running = true
  moduleState.startedAt = new Date()
  console.log(`[${MODULE_NAME}] started`)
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
  opts?: ReadinessOptions,
): Promise<Response | null> {
  if (pathname !== "/api/readiness") return null

  if (req.method !== "GET" && req.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Method not allowed")
  }

  const report = await runReadinessChecks(opts)
  return Response.json(report, {
    status: 200,
    headers: NO_STORE_HEADERS,
  })
}
