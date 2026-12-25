#!/usr/bin/env bun
/**
 * Backup.ts — Consistent SQLite (VACUUM INTO) + Pulse state/config backup & verifier.
 *
 * Security & durability invariants:
 *   - Default backup directory: `$LIFEOS_BACKUP_DIR` or `~/.cache/lifeos-backups` (never `/tmp`).
 *   - Uses SQLite `VACUUM INTO ?` for consistent hot backups of all `*.sqlite` files in `stateDir`.
 *   - Copies `PULSE/state/*.json` and `PULSE.toml`, strictly excluding `.data-key`, `.env*`,
 *     keys/tokens/secrets, and any symlink escaping its allowed root.
 *   - Creates backup directories with `0700` and backup files with `0600`.
 *   - Writes atomic `manifest.json` with SHA-256 and byte sizes for every backed-up file.
 *   - `verify <backup-dir>` validates every SHA-256 + size against `manifest.json` and runs
 *     read-only `PRAGMA integrity_check` on every SQLite backup copy.
 *   - Rotates old backup directories to `BACKUP_HISTORY_KEEP` (default 7) and logs
 *     `backup.completed` to `ops-events`.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/Backup.ts backup [--dest <dir>] [--keep 7] [--state-dir <dir>] [--pulse-toml <path>] [--json]
 *   bun LifeOS/install/LIFEOS/TOOLS/Backup.ts verify <backup-dir> [--json]
 */

import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, extname, join, resolve, sep } from "node:path"
import { resolvePulseStateDir } from "../PULSE/lib/crypto.ts"
import { logOpsEvent } from "../PULSE/lib/ops-events.ts"

export type BackupFileKind = "sqlite" | "state-json" | "config"

export interface BackupManifestEntry {
  path: string
  kind: BackupFileKind
  sizeBytes: number
  sha256: string
}

export interface BackupManifest {
  version: 1
  createdAt: string
  files: BackupManifestEntry[]
}

export interface CreateBackupOptions {
  destDir?: string
  keep?: number
  stateDir?: string
  pulseTomlPath?: string
  now?: Date
  logEvent?: boolean
}

export interface CreateBackupResult {
  ok: boolean
  backupDir: string
  manifestPath: string
  createdAt: string
  filesCount: number
  sqliteCount: number
  totalBytes: number
  prunedDirs: string[]
  manifest: BackupManifest
}

export interface VerifyBackupResult {
  ok: boolean
  backupDir: string
  checkedAt: string
  filesChecked: number
  sqliteChecked: number
  errors: string[]
}

export type ParsedBackupArgs =
  | {
      command: "backup"
      destDir?: string
      keep?: number
      stateDir?: string
      pulseTomlPath?: string
      json: boolean
    }
  | {
      command: "verify"
      backupDir: string
      json: boolean
    }
  | {
      command: "help"
      json: boolean
    }

const DEFAULT_KEEP = 7

const EXCLUDED_SECRET_RE =
  /(?:^\.|^env$|\.env(?:\.|$)|\.(?:key|pem|p12|pfx|token|secret|secrets|credentials)$|(?:^|[-_])(?:data-key|secret|password|credential|token))/i

export function resolveBackupRootDir(override?: string): string {
  if (override && override.trim()) return resolve(override.trim())
  const envDir = process.env.LIFEOS_BACKUP_DIR?.trim()
  if (envDir) return resolve(envDir)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  return join(home, ".cache", "lifeos-backups")
}

export function resolveDefaultKeep(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 1) {
    return Math.floor(override)
  }
  const raw = Number(process.env.BACKUP_HISTORY_KEEP ?? "")
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw)
  return DEFAULT_KEEP
}

function defaultPulseTomlPath(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude")
  const lifeosDir = process.env.LIFEOS_DIR?.trim() || join(claudeDir, "LIFEOS")
  const installed = join(lifeosDir, "PULSE", "PULSE.toml")
  if (existsSync(installed)) return installed
  return resolve(import.meta.dir, "..", "PULSE", "PULSE.toml")
}

function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const data = readFileSync(filePath)
  const sha256 = createHash("sha256").update(data).digest("hex")
  return { sha256, sizeBytes: data.byteLength }
}

function isExcludedBackupFile(fileName: string): boolean {
  const base = basename(fileName)
  if (!base || base.startsWith(".")) return true
  return EXCLUDED_SECRET_RE.test(base)
}

function isRealpathInside(targetPath: string, rootReal: string): boolean {
  try {
    const real = realpathSync(targetPath)
    return real === rootReal || real.startsWith(rootReal + sep)
  } catch {
    return false
  }
}

function formatBackupStamp(date: Date): string {
  // Sortable filesystem-safe UTC timestamp: 2026-12-16T03-30-00-123Z
  return date.toISOString().replace(/[:.]/g, "-")
}

function makeUniqueBackupDir(destRoot: string, now: Date): string {
  const baseStamp = formatBackupStamp(now)
  let candidate = join(destRoot, baseStamp)
  let seq = 1
  while (existsSync(candidate)) {
    candidate = join(destRoot, `${baseStamp}-${seq}`)
    seq += 1
  }
  mkdirSync(candidate, { recursive: true, mode: 0o700 })
  chmodSync(candidate, 0o700)
  return candidate
}

function vacuumSqliteInto(srcPath: string, destPath: string): void {
  let db: Database | null = null
  try {
    db = new Database(srcPath, { readonly: true })
    db.exec("PRAGMA busy_timeout = 5000;")
    db.query("VACUUM INTO ?").run(destPath)
  } finally {
    db?.close()
  }
  chmodSync(destPath, 0o600)
}

export function rotateOldBackups(destRoot: string, keep: number): string[] {
  const keepCount = Math.max(1, Math.floor(keep))
  if (!existsSync(destRoot)) return []

  const backupDirs: Array<{ name: string; fullPath: string; sortKey: string }> = []
  for (const entry of readdirSync(destRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const fullPath = join(destRoot, entry.name)
    const manifestPath = join(fullPath, "manifest.json")
    if (!existsSync(manifestPath)) continue

    let sortKey = entry.name
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf-8")) as { createdAt?: string }
      if (typeof parsed.createdAt === "string" && parsed.createdAt) {
        sortKey = `${parsed.createdAt}|${entry.name}`
      }
    } catch {
      // Fall back to directory name
    }
    backupDirs.push({ name: entry.name, fullPath, sortKey })
  }

  // Newest first
  backupDirs.sort((a, b) => b.sortKey.localeCompare(a.sortKey))

  const pruned: string[] = []
  for (const old of backupDirs.slice(keepCount)) {
    rmSync(old.fullPath, { recursive: true, force: true })
    pruned.push(old.fullPath)
  }
  return pruned
}

export function createBackup(opts?: CreateBackupOptions): CreateBackupResult {
  const now = opts?.now ?? new Date()
  const createdAt = now.toISOString()
  const destRoot = resolveBackupRootDir(opts?.destDir)
  const keep = resolveDefaultKeep(opts?.keep)
  const stateDir = resolvePulseStateDir(opts?.stateDir)
  const pulseTomlPath = opts?.pulseTomlPath ? resolve(opts.pulseTomlPath) : defaultPulseTomlPath()

  mkdirSync(destRoot, { recursive: true, mode: 0o700 })
  chmodSync(destRoot, 0o700)

  const backupDir = makeUniqueBackupDir(destRoot, now)
  const files: BackupManifestEntry[] = []

  // 1. Hot-backup SQLite databases from stateDir via VACUUM INTO + copy stateDir/*.json
  if (existsSync(stateDir)) {
    const stateReal = realpathSync(stateDir)
    const entries = readdirSync(stateDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )

    for (const entry of entries) {
      if (isExcludedBackupFile(entry.name)) continue
      const srcPath = join(stateDir, entry.name)

      let ls
      try {
        ls = lstatSync(srcPath)
      } catch {
        continue
      }
      if (ls.isSymbolicLink() || !ls.isFile()) continue
      if (!isRealpathInside(srcPath, stateReal)) continue

      const ext = extname(entry.name).toLowerCase()
      if (ext === ".sqlite" || ext === ".db") {
        const sqliteOutDir = join(backupDir, "sqlite")
        mkdirSync(sqliteOutDir, { recursive: true, mode: 0o700 })
        chmodSync(sqliteOutDir, 0o700)

        const destPath = join(sqliteOutDir, entry.name)
        vacuumSqliteInto(srcPath, destPath)
        const { sha256, sizeBytes } = sha256File(destPath)
        files.push({
          path: `sqlite/${entry.name}`,
          kind: "sqlite",
          sizeBytes,
          sha256,
        })
      } else if (ext === ".json") {
        const stateOutDir = join(backupDir, "state")
        mkdirSync(stateOutDir, { recursive: true, mode: 0o700 })
        chmodSync(stateOutDir, 0o700)

        const destPath = join(stateOutDir, entry.name)
        copyFileSync(srcPath, destPath)
        chmodSync(destPath, 0o600)
        const { sha256, sizeBytes } = sha256File(destPath)
        files.push({
          path: `state/${entry.name}`,
          kind: "state-json",
          sizeBytes,
          sha256,
        })
      }
    }
  }

  // 2. Copy PULSE.toml (never .env or .data-key)
  if (pulseTomlPath && existsSync(pulseTomlPath) && !isExcludedBackupFile(pulseTomlPath)) {
    try {
      const st = statSync(pulseTomlPath)
      if (st.isFile()) {
        const configOutDir = join(backupDir, "config")
        mkdirSync(configOutDir, { recursive: true, mode: 0o700 })
        chmodSync(configOutDir, 0o700)

        const destName = basename(pulseTomlPath)
        const destPath = join(configOutDir, destName)
        copyFileSync(pulseTomlPath, destPath)
        chmodSync(destPath, 0o600)
        const { sha256, sizeBytes } = sha256File(destPath)
        files.push({
          path: `config/${destName}`,
          kind: "config",
          sizeBytes,
          sha256,
        })
      }
    } catch {
      // Non-fatal if config cannot be read
    }
  }

  const manifest: BackupManifest = {
    version: 1,
    createdAt,
    files,
  }

  const manifestPath = join(backupDir, "manifest.json")
  const tmpManifest = `${manifestPath}.tmp`
  writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  })
  chmodSync(tmpManifest, 0o600)
  renameSync(tmpManifest, manifestPath)

  const prunedDirs = rotateOldBackups(destRoot, keep)

  const sqliteCount = files.filter((f) => f.kind === "sqlite").length
  const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0)

  if (opts?.logEvent !== false) {
    logOpsEvent({
      eventType: "backup.completed",
      category: "backup",
      severity: "info",
      detail: {
        filesCount: files.length,
        sqliteCount,
        totalBytes,
        prunedCount: prunedDirs.length,
      },
      stateDir: opts?.stateDir,
    })
  }

  return {
    ok: true,
    backupDir,
    manifestPath,
    createdAt,
    filesCount: files.length,
    sqliteCount,
    totalBytes,
    prunedDirs,
    manifest,
  }
}

export function verifyBackup(backupDirInput: string): VerifyBackupResult {
  const backupDir = resolve(backupDirInput)
  const checkedAt = new Date().toISOString()
  const errors: string[] = []

  if (!existsSync(backupDir)) {
    return {
      ok: false,
      backupDir,
      checkedAt,
      filesChecked: 0,
      sqliteChecked: 0,
      errors: [`Backup directory does not exist: ${backupDir}`],
    }
  }

  const realRoot = realpathSync(backupDir)
  const manifestPath = join(realRoot, "manifest.json")
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      backupDir: realRoot,
      checkedAt,
      filesChecked: 0,
      sqliteChecked: 0,
      errors: [`manifest.json not found in ${realRoot}`],
    }
  }

  let manifest: BackupManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as BackupManifest
    if (!manifest || !Array.isArray(manifest.files)) {
      throw new Error("manifest.files must be an array")
    }
  } catch (err) {
    return {
      ok: false,
      backupDir: realRoot,
      checkedAt,
      filesChecked: 0,
      sqliteChecked: 0,
      errors: [`Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    }
  }

  let filesChecked = 0
  let sqliteChecked = 0

  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
      errors.push("Manifest contains an entry with missing path")
      continue
    }
    if (entry.path.includes("..") || entry.path.startsWith("/") || entry.path.includes("\\")) {
      errors.push(`Invalid manifest path (traversal rejected): ${entry.path}`)
      continue
    }

    const filePath = resolve(realRoot, entry.path)
    if (!filePath.startsWith(realRoot + sep)) {
      errors.push(`Manifest entry escapes backup directory: ${entry.path}`)
      continue
    }

    if (!existsSync(filePath)) {
      errors.push(`Missing backed-up file: ${entry.path}`)
      continue
    }

    if (!isRealpathInside(filePath, realRoot)) {
      errors.push(`Symlink escapes backup directory: ${entry.path}`)
      continue
    }

    filesChecked += 1
    const actual = sha256File(filePath)
    if (actual.sizeBytes !== entry.sizeBytes) {
      errors.push(
        `Size mismatch for ${entry.path}: expected ${entry.sizeBytes}, got ${actual.sizeBytes}`,
      )
    }
    if (actual.sha256 !== entry.sha256) {
      errors.push(`SHA-256 mismatch for ${entry.path}`)
    }

    const isSqlite =
      entry.kind === "sqlite" ||
      extname(entry.path).toLowerCase() === ".sqlite" ||
      extname(entry.path).toLowerCase() === ".db"
    if (isSqlite) {
      sqliteChecked += 1
      let db: Database | null = null
      try {
        db = new Database(filePath, { readonly: true })
        const rows = db.query("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>
        const values = rows
          .map((r) => String(Object.values(r)[0] ?? "").trim())
          .filter(Boolean)
        const ok = values.length === 1 && values[0]!.toLowerCase() === "ok"
        if (!ok) {
          errors.push(`SQLite integrity_check failed for ${entry.path}: ${values.join("; ")}`)
        }
      } catch (err) {
        errors.push(
          `Failed to open SQLite backup ${entry.path}: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        db?.close()
      }
    }
  }

  return {
    ok: errors.length === 0,
    backupDir: realRoot,
    checkedAt,
    filesChecked,
    sqliteChecked,
    errors,
  }
}

export function parseBackupArgs(argv: string[]): ParsedBackupArgs {
  const json = argv.includes("--json")
  const filtered = argv.filter((a) => a !== "--json")

  if (filtered.length === 0 || filtered[0] === "--help" || filtered[0] === "-h") {
    return { command: "help", json }
  }

  const cmd = filtered[0]
  const rest = filtered.slice(1)

  if (cmd === "verify") {
    const dir = rest.find((a) => !a.startsWith("-"))
    if (!dir) throw new Error("Missing <backup-dir> argument for verify")
    return { command: "verify", backupDir: resolve(dir), json }
  }

  if (cmd === "backup") {
    let destDir: string | undefined
    let keep: number | undefined
    let stateDir: string | undefined
    let pulseTomlPath: string | undefined

    const nextVal = (i: number, flag: string): string => {
      const val = rest[i + 1]
      if (!val || val.startsWith("--")) throw new Error(`Missing value for ${flag}`)
      return val
    }

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!
      if (arg === "--dest") {
        destDir = resolve(nextVal(i, arg))
        i += 1
      } else if (arg.startsWith("--dest=")) {
        destDir = resolve(arg.slice("--dest=".length))
      } else if (arg === "--keep") {
        const n = Number(nextVal(i, arg))
        if (!Number.isInteger(n) || n < 1) throw new Error("Invalid --keep value")
        keep = n
        i += 1
      } else if (arg.startsWith("--keep=")) {
        const n = Number(arg.slice("--keep=".length))
        if (!Number.isInteger(n) || n < 1) throw new Error("Invalid --keep value")
        keep = n
      } else if (arg === "--state-dir") {
        stateDir = resolve(nextVal(i, arg))
        i += 1
      } else if (arg.startsWith("--state-dir=")) {
        stateDir = resolve(arg.slice("--state-dir=".length))
      } else if (arg === "--pulse-toml") {
        pulseTomlPath = resolve(nextVal(i, arg))
        i += 1
      } else if (arg.startsWith("--pulse-toml=")) {
        pulseTomlPath = resolve(arg.slice("--pulse-toml=".length))
      } else if (arg === "--help" || arg === "-h") {
        return { command: "help", json }
      } else {
        throw new Error(`Unknown option: ${arg}`)
      }
    }

    return { command: "backup", destDir, keep, stateDir, pulseTomlPath, json }
  }

  throw new Error(`Unknown subcommand: ${cmd}`)
}

export function executeBackupCli(
  argv: string[],
): { exitCode: number; output: string; result?: CreateBackupResult | VerifyBackupResult } {
  const parsed = parseBackupArgs(argv)
  if (parsed.command === "help") {
    return {
      exitCode: 0,
      output: [
        "Usage:",
        "  bun LifeOS/install/LIFEOS/TOOLS/Backup.ts backup [--dest <dir>] [--keep 7] [--state-dir <dir>] [--pulse-toml <path>] [--json]",
        "  bun LifeOS/install/LIFEOS/TOOLS/Backup.ts verify <backup-dir> [--json]",
      ].join("\n"),
    }
  }

  if (parsed.command === "backup") {
    const result = createBackup({
      destDir: parsed.destDir,
      keep: parsed.keep,
      stateDir: parsed.stateDir,
      pulseTomlPath: parsed.pulseTomlPath,
    })
    const output = parsed.json
      ? JSON.stringify(result, null, 2)
      : `Backup OK: ${result.backupDir} (${result.filesCount} files, ${result.sqliteCount} SQLite DBs, ${result.totalBytes} bytes, ${result.prunedDirs.length} rotated)`
    return { exitCode: 0, output, result }
  }

  const result = verifyBackup(parsed.backupDir)
  const output = parsed.json
    ? JSON.stringify(result, null, 2)
    : result.ok
      ? `Verify OK: ${result.backupDir} (${result.filesChecked} files, ${result.sqliteChecked} SQLite integrity checks passed)`
      : `Verify FAILED (${result.errors.length} error(s)):\n${result.errors.map((e) => `  - ${e}`).join("\n")}`
  return { exitCode: result.ok ? 0 : 1, output, result }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  try {
    const { exitCode, output } = executeBackupCli(process.argv.slice(2))
    console.log(output)
    process.exit(exitCode)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
