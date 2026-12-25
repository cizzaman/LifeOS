#!/usr/bin/env bun
/**
 * PruneRuntime.ts — Scheduled nightly runtime pruning & JSONL log truncation.
 *
 * Actions:
 *   1. Truncates `.jsonl` files larger than 25 MB under `MEMORY/OBSERVABILITY/` and
 *      `MEMORY/STATE/` to the last 5 MB aligned on a newline boundary via atomic rename.
 *   2. Applies retention pruning across local SQLite databases (only when file + table exist):
 *        - job_runs (ops.sqlite):              30d
 *        - worklist_notices (wishes.sqlite):   30d
 *        - ops_events (ops.sqlite):            90d
 *        - traffic_events (ops.sqlite):        90d
 *        - security_signals (ops.sqlite):      90d
 *        - notifications (ops.sqlite):         90d
 *        - mail_deliveries (ops.sqlite):       90d
 *        - ai_refs (ai-studio.sqlite):         90d
 *        - automation_runs (ai-studio.sqlite): 90d
 *        - dashboard_reports (ai-studio.sqlite): 14d
 *        - workshop_reports (ai-studio.sqlite):  14d
 *        - pending_actions (ai-studio.sqlite):   expired > 30d past expires_at
 *   3. Runs `PRAGMA wal_checkpoint(TRUNCATE)` on modified SQLite databases.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/PruneRuntime.ts [--dry-run] [--json] [--state-dir <dir>] [--memory-dir <dir>]
 */

import { Database } from "bun:sqlite"
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { extname, join, resolve, sep } from "node:path"
import { resolvePulseStateDir } from "../PULSE/lib/crypto.ts"

export const DEFAULT_MAX_JSONL_BYTES = 25 * 1024 * 1024
export const DEFAULT_KEEP_JSONL_BYTES = 5 * 1024 * 1024

export interface RetentionRule {
  dbFile: "ops.sqlite" | "wishes.sqlite" | "ai-studio.sqlite"
  table: string
  timeColumn: string
  retentionDays: number
}

export const RETENTION_RULES: readonly RetentionRule[] = [
  { dbFile: "ops.sqlite", table: "job_runs", timeColumn: "started_at", retentionDays: 30 },
  { dbFile: "wishes.sqlite", table: "worklist_notices", timeColumn: "created_at", retentionDays: 30 },
  { dbFile: "ops.sqlite", table: "ops_events", timeColumn: "ts", retentionDays: 90 },
  { dbFile: "ops.sqlite", table: "traffic_events", timeColumn: "ts", retentionDays: 90 },
  { dbFile: "ops.sqlite", table: "security_signals", timeColumn: "hour_bucket", retentionDays: 90 },
  { dbFile: "ops.sqlite", table: "notifications", timeColumn: "created_at", retentionDays: 90 },
  { dbFile: "ops.sqlite", table: "mail_deliveries", timeColumn: "created_at", retentionDays: 90 },
  { dbFile: "ai-studio.sqlite", table: "ai_refs", timeColumn: "created_at", retentionDays: 90 },
  { dbFile: "ai-studio.sqlite", table: "automation_runs", timeColumn: "started_at", retentionDays: 90 },
  { dbFile: "ai-studio.sqlite", table: "dashboard_reports", timeColumn: "created_at", retentionDays: 14 },
  { dbFile: "ai-studio.sqlite", table: "workshop_reports", timeColumn: "created_at", retentionDays: 14 },
  { dbFile: "ai-studio.sqlite", table: "pending_actions", timeColumn: "expires_at", retentionDays: 30 },
] as const

export interface JsonlPruneItem {
  path: string
  bytesBefore: number
  bytesAfter: number
  action: "truncated" | "would-truncate"
}

export interface SqliteTablePruneItem {
  dbFile: string
  table: string
  retentionDays: number
  cutoffIso: string
  rowsPruned: number
  dryRun: boolean
}

export interface SqliteDbPruneSummary {
  dbFile: string
  path: string
  exists: boolean
  rowsPruned: number
  checkpointed: boolean
  tables: SqliteTablePruneItem[]
  error?: string
}

export interface PruneRuntimeOptions {
  dryRun?: boolean
  stateDir?: string
  memoryDir?: string
  maxJsonlBytes?: number
  keepJsonlBytes?: number
  now?: Date
}

export interface PruneRuntimeReport {
  ok: boolean
  dryRun: boolean
  ranAt: string
  jsonlFilesScanned: number
  jsonlPruned: JsonlPruneItem[]
  databases: SqliteDbPruneSummary[]
  totalRowsPruned: number
  errors: string[]
}

export interface ParsedPruneArgs {
  dryRun: boolean
  json: boolean
  help: boolean
  stateDir?: string
  memoryDir?: string
}

function defaultMemoryDir(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude")
  const lifeosDir = process.env.LIFEOS_DIR?.trim() || join(claudeDir, "LIFEOS")
  return join(lifeosDir, "MEMORY")
}

function isRealpathInside(targetPath: string, rootReal: string): boolean {
  try {
    const real = realpathSync(targetPath)
    return real === rootReal || real.startsWith(rootReal + sep)
  } catch {
    return false
  }
}

function collectJsonlFiles(rootDir: string, maxDepth = 3): string[] {
  if (!existsSync(rootDir)) return []
  let rootReal: string
  try {
    rootReal = realpathSync(rootDir)
  } catch {
    return []
  }

  const out: string[] = []
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const full = join(dir, entry.name)
      let ls
      try {
        ls = lstatSync(full)
      } catch {
        continue
      }
      if (ls.isSymbolicLink()) continue
      if (!isRealpathInside(full, rootReal)) continue
      if (ls.isDirectory()) {
        visit(full, depth + 1)
      } else if (ls.isFile() && extname(entry.name).toLowerCase() === ".jsonl") {
        out.push(full)
      }
    }
  }

  visit(rootDir, 0)
  return out.sort()
}

/**
 * Extracts the tail of a JSONL file up to `keepBytes`, aligned cleanly on a
 * newline boundary so the resulting file never starts mid-line.
 */
export function extractLineAlignedTail(filePath: string, fileSize: number, keepBytes: number): Buffer {
  const targetKeep = Math.max(1, Math.min(fileSize, Math.floor(keepBytes)))
  const startOffset = Math.max(0, fileSize - targetKeep)
  // Read 1 extra preceding byte when startOffset > 0 so we know if startOffset is already on a line boundary
  const readFrom = startOffset > 0 ? startOffset - 1 : 0
  const readLen = fileSize - readFrom
  const buf = Buffer.allocUnsafe(readLen)

  const fd = openSync(filePath, "r")
  let totalRead = 0
  try {
    while (totalRead < readLen) {
      const n = readSync(fd, buf, totalRead, readLen - totalRead, readFrom + totalRead)
      if (n <= 0) break
      totalRead += n
    }
  } finally {
    closeSync(fd)
  }

  const actual = buf.subarray(0, totalRead)
  if (startOffset === 0) {
    return actual
  }

  // If the byte immediately preceding startOffset is '\n', startOffset is already a line start.
  if (actual[0] === 0x0a) {
    return actual.subarray(1)
  }

  // Otherwise advance past the partial line to the first newline inside the tail window.
  const firstNl = actual.indexOf(0x0a, 1)
  if (firstNl !== -1 && firstNl + 1 <= actual.length) {
    return actual.subarray(firstNl + 1)
  }

  // Single line longer than keepBytes — keep the raw tail chunk rather than emptying the file.
  return actual.subarray(1)
}

export function truncateJsonlFileAtomic(
  filePath: string,
  keepBytes: number,
  dryRun: boolean,
): JsonlPruneItem {
  const st = statSync(filePath)
  const tail = extractLineAlignedTail(filePath, st.size, keepBytes)
  if (dryRun) {
    return {
      path: filePath,
      bytesBefore: st.size,
      bytesAfter: tail.byteLength,
      action: "would-truncate",
    }
  }

  const tmpPath = `${filePath}.prune.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmpPath, tail)
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }

  return {
    path: filePath,
    bytesBefore: st.size,
    bytesAfter: tail.byteLength,
    action: "truncated",
  }
}

function tableHasColumn(db: Database, table: string, column: string): boolean {
  const exists = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table)
  if (!exists) return false
  const cols = db.query(`PRAGMA table_info("${table}")`).all() as Array<{ name?: string }>
  return cols.some((c) => c.name === column)
}

export function runPruneRuntime(opts?: PruneRuntimeOptions): PruneRuntimeReport {
  const dryRun = Boolean(opts?.dryRun)
  const now = opts?.now ?? new Date()
  const nowMs = now.getTime()
  const stateDir = resolvePulseStateDir(opts?.stateDir)
  const memoryDir = opts?.memoryDir ? resolve(opts.memoryDir) : defaultMemoryDir()
  const maxJsonlBytes = Math.max(1, Math.floor(opts?.maxJsonlBytes ?? DEFAULT_MAX_JSONL_BYTES))
  const keepJsonlBytes = Math.max(
    1,
    Math.min(maxJsonlBytes, Math.floor(opts?.keepJsonlBytes ?? DEFAULT_KEEP_JSONL_BYTES)),
  )

  const errors: string[] = []
  const jsonlPruned: JsonlPruneItem[] = []

  // 1. JSONL log rotation in MEMORY/OBSERVABILITY and MEMORY/STATE
  const jsonlDirs = [join(memoryDir, "OBSERVABILITY"), join(memoryDir, "STATE")]
  const jsonlFiles = jsonlDirs.flatMap((dir) => collectJsonlFiles(dir, 3))

  for (const filePath of jsonlFiles) {
    try {
      const st = statSync(filePath)
      if (st.size > maxJsonlBytes) {
        const item = truncateJsonlFileAtomic(filePath, keepJsonlBytes, dryRun)
        jsonlPruned.push(item)
      }
    } catch (err) {
      errors.push(
        `Failed to prune JSONL ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  // 2. Group retention rules by SQLite DB file
  const rulesByDb = new Map<string, RetentionRule[]>()
  for (const rule of RETENTION_RULES) {
    const list = rulesByDb.get(rule.dbFile) ?? []
    list.push(rule)
    rulesByDb.set(rule.dbFile, list)
  }

  const databases: SqliteDbPruneSummary[] = []
  let totalRowsPruned = 0

  for (const [dbFile, rules] of rulesByDb.entries()) {
    const dbPath = join(stateDir, dbFile)
    if (!existsSync(dbPath)) {
      databases.push({
        dbFile,
        path: dbPath,
        exists: false,
        rowsPruned: 0,
        checkpointed: false,
        tables: [],
      })
      continue
    }

    const summary: SqliteDbPruneSummary = {
      dbFile,
      path: dbPath,
      exists: true,
      rowsPruned: 0,
      checkpointed: false,
      tables: [],
    }

    let db: Database | null = null
    try {
      db = new Database(dbPath, dryRun ? { readonly: true } : undefined)
      db.exec("PRAGMA busy_timeout = 5000;")

      const activeRules = rules.filter((r) => tableHasColumn(db!, r.table, r.timeColumn))

      if (dryRun) {
        for (const rule of activeRules) {
          const cutoffIso = new Date(nowMs - rule.retentionDays * 86_400_000).toISOString()
          const row = db
            .query(`SELECT COUNT(*) AS n FROM "${rule.table}" WHERE "${rule.timeColumn}" < ?`)
            .get(cutoffIso) as { n?: number } | null
          const count = Number(row?.n ?? 0)
          summary.tables.push({
            dbFile,
            table: rule.table,
            retentionDays: rule.retentionDays,
            cutoffIso,
            rowsPruned: count,
            dryRun: true,
          })
          summary.rowsPruned += count
          totalRowsPruned += count
        }
      } else {
        if (activeRules.length > 0) {
          db.exec("BEGIN IMMEDIATE;")
          try {
            for (const rule of activeRules) {
              const cutoffIso = new Date(nowMs - rule.retentionDays * 86_400_000).toISOString()
              const res = db
                .query(`DELETE FROM "${rule.table}" WHERE "${rule.timeColumn}" < ?`)
                .run(cutoffIso)
              const changes = Number(res.changes ?? 0)
              summary.tables.push({
                dbFile,
                table: rule.table,
                retentionDays: rule.retentionDays,
                cutoffIso,
                rowsPruned: changes,
                dryRun: false,
              })
              summary.rowsPruned += changes
              totalRowsPruned += changes
            }
            db.exec("COMMIT;")
          } catch (err) {
            try {
              db.exec("ROLLBACK;")
            } catch {
              // ignore rollback error
            }
            throw err
          }
        }

        // Run WAL checkpoint after pruning
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
        summary.checkpointed = true
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      summary.error = msg
      errors.push(`SQLite prune failed for ${dbFile}: ${msg}`)
    } finally {
      db?.close()
    }

    databases.push(summary)
  }

  return {
    ok: errors.length === 0,
    dryRun,
    ranAt: now.toISOString(),
    jsonlFilesScanned: jsonlFiles.length,
    jsonlPruned,
    databases,
    totalRowsPruned,
    errors,
  }
}

export function parsePruneArgs(argv: string[]): ParsedPruneArgs {
  const out: ParsedPruneArgs = {
    dryRun: false,
    json: false,
    help: false,
  }

  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1]
    if (!val || val.startsWith("--")) throw new Error(`Missing value for ${flag}`)
    return resolve(val)
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--help" || arg === "-h") {
      out.help = true
    } else if (arg === "--dry-run") {
      out.dryRun = true
    } else if (arg === "--json") {
      out.json = true
    } else if (arg === "--state-dir") {
      out.stateDir = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--state-dir=")) {
      out.stateDir = resolve(arg.slice("--state-dir=".length))
    } else if (arg === "--memory-dir") {
      out.memoryDir = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--memory-dir=")) {
      out.memoryDir = resolve(arg.slice("--memory-dir=".length))
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return out
}

export function formatPruneReport(report: PruneRuntimeReport): string {
  const mode = report.dryRun ? "DRY-RUN" : "APPLIED"
  const lines: string[] = [
    `LifeOS PruneRuntime (${mode}) — ${report.ok ? "OK" : "FAILED"} (${report.ranAt})`,
    `  JSONL scanned: ${report.jsonlFilesScanned} · pruned: ${report.jsonlPruned.length}`,
  ]
  for (const j of report.jsonlPruned) {
    lines.push(`    ${j.action}: ${j.path} (${j.bytesBefore} -> ${j.bytesAfter} bytes)`)
  }
  lines.push(`  SQLite rows ${report.dryRun ? "eligible" : "pruned"}: ${report.totalRowsPruned}`)
  for (const d of report.databases) {
    if (!d.exists) continue
    lines.push(
      `    ${d.dbFile}: ${d.rowsPruned} rows (${d.tables.length} tables)${d.checkpointed ? " · wal_checkpoint(TRUNCATE)" : ""}`,
    )
  }
  for (const err of report.errors) {
    lines.push(`  ERROR: ${err}`)
  }
  return lines.join("\n")
}

export function executePruneCli(
  argv: string[],
  overrides?: Partial<PruneRuntimeOptions>,
): { exitCode: number; output: string; report?: PruneRuntimeReport } {
  const parsed = parsePruneArgs(argv)
  if (parsed.help) {
    return {
      exitCode: 0,
      output:
        "Usage: bun LifeOS/install/LIFEOS/TOOLS/PruneRuntime.ts [--dry-run] [--json] [--state-dir <dir>] [--memory-dir <dir>]",
    }
  }

  const report = runPruneRuntime({
    ...overrides,
    dryRun: parsed.dryRun,
    ...(parsed.stateDir ? { stateDir: parsed.stateDir } : {}),
    ...(parsed.memoryDir ? { memoryDir: parsed.memoryDir } : {}),
  })
  const output = parsed.json ? JSON.stringify(report, null, 2) : formatPruneReport(report)
  return { exitCode: report.ok ? 0 : 1, output, report }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  try {
    const { exitCode, output } = executePruneCli(process.argv.slice(2))
    console.log(output)
    process.exit(exitCode)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
