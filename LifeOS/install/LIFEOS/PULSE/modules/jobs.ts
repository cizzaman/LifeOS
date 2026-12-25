/**
 * Scheduled Jobs & Run History module (`job_runs` in `ops.sqlite`).
 *
 * Unifies all LifeOS schedulers (Pulse cron, Linux systemd --user timers,
 * macOS launchd, Arbol Cloudflare Workers, Hermes sidecar) and exposes:
 *   - GET   /api/scheduled
 *   - GET   /api/jobs
 *   - GET   /api/jobs/runs?name=&days=7
 *   - POST  /api/jobs/:name/run
 *   - PATCH /api/jobs/:name/schedule   (writes ONLY to PULSE.user.toml)
 *
 * Also exports `recordJobRun()` so `pulse.ts` persists every cron execution
 * with sanitized summaries (max 200 chars, no secrets) and 30d retention.
 */

import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  loadConfig,
  matchesCron,
  spawnClaude,
  spawnScript,
  USER_CRON_PATH,
  validateCron,
  type Job,
} from "../lib";
import {
  emitNotificationSafe,
  logOpsEvent,
  openOpsDb,
  redactObject,
} from "../lib/ops-events";
import { isReadOnly } from "../lib/read-only";
import { errorResponse, readJsonBodyWithLimit } from "../lib/security-headers";
import {
  arbolJobs,
  hermesHealth,
  hermesJobs,
  hermesTicker,
  localJobs,
  pulseCronJobs,
  systemdUserJobs,
  type ScheduledJob,
  type SystemdUserJobsOptions,
} from "./scheduled";

const MODULE_NAME = "jobs";
export const JOB_RUNS_RETENTION_DAYS = 30;
const MAX_SUMMARY_CHARS = 200;
const JOB_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}$/i;
const DEFAULT_PULSE_DIR = join(homedir(), ".claude", "LIFEOS", "PULSE");

export type JobRunStatus = "ok" | "error" | "timeout" | "skipped";

export interface JobRunInput {
  jobName: string;
  executor: string;
  startedAt: string;
  finishedAt?: string | null;
  status: JobRunStatus;
  durationMs?: number | null;
  exitCode?: number | null;
  summary?: string | null;
  notifyOnError?: boolean;
}

export interface JobRunRow {
  id: number;
  job_name: string;
  executor: string;
  started_at: string;
  finished_at: string | null;
  status: JobRunStatus;
  duration_ms: number | null;
  exit_code: number | null;
  summary: string | null;
}

export interface DayScheduleRow {
  id: string;
  title: string;
  executor: string;
  cadence: string;
  schedule: string;
  minutes: number[];
  runsPerDay: number;
  dense: boolean;
}

export interface WindowRunStats {
  total: number;
  ok: number;
  failed: number;
  avgDurationMs: number | null;
}

export interface JobsModuleOptions {
  stateDir?: string;
  daemonDir?: string;
  userTomlPath?: string;
  stateJsonPath?: string;
  systemdOpts?: SystemdUserJobsOptions;
  includeLocal?: boolean;
  includeArbol?: boolean;
  includeHermes?: boolean;
  /** Optional custom job runner for hermetic testing of POST /api/jobs/:name/run. */
  runJob?: (job: Job) => Promise<{
    status: JobRunStatus;
    exitCode?: number | null;
    summary?: string | null;
  }>;
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  opts: JobsModuleOptions;
} = {
  running: false,
  startedAt: null,
  opts: {},
};

export function ensureJobRunsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_name TEXT NOT NULL,
      executor TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      duration_ms INTEGER,
      exit_code INTEGER,
      summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_job_runs_name_started
      ON job_runs(job_name, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_job_runs_started
      ON job_runs(started_at DESC);
  `);
}

const SECRET_TOKEN_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp)-[A-Za-z0-9._-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:api[_-]?key|token|secret|password|passwd)\s*[:=]\s*[^\s,;]+/gi,
];

/**
 * Strip control characters, secret patterns, and clamp to 200 characters.
 */
export function sanitizeJobSummary(raw?: string | null): string | null {
  if (raw === null || raw === undefined) return null;
  let cleaned = String(redactObject(String(raw)));
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED]");
  }
  cleaned = cleaned
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_SUMMARY_CHARS);
}

export function recordJobRun(
  input: JobRunInput,
  opts?: { stateDir?: string },
): number | null {
  const stateDir = opts?.stateDir ?? moduleState.opts.stateDir;
  const summary = sanitizeJobSummary(input.summary);
  const durationMs =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : null;
  const exitCode =
    typeof input.exitCode === "number" && Number.isInteger(input.exitCode)
      ? input.exitCode
      : null;

  let runId: number | null = null;
  const db = openOpsDb(stateDir);
  try {
    ensureJobRunsTable(db);
    const res = db
      .query(
        `INSERT INTO job_runs (
           job_name, executor, started_at, finished_at, status, duration_ms, exit_code, summary
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobName.slice(0, 100),
        input.executor.slice(0, 32),
        input.startedAt,
        input.finishedAt ?? null,
        input.status,
        durationMs,
        exitCode,
        summary,
      );
    runId = Number(res.lastInsertRowid);
  } catch {
    return null;
  } finally {
    db.close();
  }

  if (input.status === "error" || input.status === "timeout") {
    logOpsEvent({
      eventType: "job.failed",
      category: "jobs",
      severity: "error",
      durationMs,
      detail: {
        jobName: input.jobName,
        executor: input.executor,
        status: input.status,
        exitCode,
      },
      stateDir,
    });
    if (input.notifyOnError !== false) {
      emitNotificationSafe(
        {
          category: "cron_failed",
          title: `Scheduled job ${input.jobName} failed`,
          href: "/jobs",
          severity: "error",
          source: input.jobName,
        },
        { stateDir },
      );
    }
  }

  return runId;
}

export function queryJobRuns(opts?: {
  name?: string;
  days?: number;
  limit?: number;
  stateDir?: string;
  now?: Date;
}): JobRunRow[] {
  const stateDir = opts?.stateDir ?? moduleState.opts.stateDir;
  const now = opts?.now ?? new Date();
  const days = Math.min(90, Math.max(1, Math.floor(opts?.days ?? 7)));
  const limit = Math.min(500, Math.max(1, Math.floor(opts?.limit ?? 100)));
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();

  const clauses = ["started_at >= ?"];
  const params: Array<string | number> = [cutoff];
  if (opts?.name && opts.name.trim()) {
    clauses.push("job_name = ?");
    params.push(opts.name.trim());
  }
  params.push(limit);

  const db = openOpsDb(stateDir);
  try {
    ensureJobRunsTable(db);
    return db
      .query(
        `SELECT id, job_name, executor, started_at, finished_at, status, duration_ms, exit_code, summary
         FROM job_runs
         WHERE ${clauses.join(" AND ")}
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params) as JobRunRow[];
  } finally {
    db.close();
  }
}

export function pruneJobRuns(
  maxAgeDays = JOB_RUNS_RETENTION_DAYS,
  stateDir?: string,
  now: Date = new Date(),
): number {
  const days = Math.max(1, Math.floor(maxAgeDays));
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const db = openOpsDb(stateDir ?? moduleState.opts.stateDir);
  try {
    ensureJobRunsTable(db);
    const res = db.query("DELETE FROM job_runs WHERE started_at < ?").run(cutoff);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

/**
 * Compute all minute offsets [0..1439] in a 24-hour day when a 5-field cron
 * schedule fires (evaluating the minute and hour fields so weekly/monthly jobs
 * still plot cleanly on a 24h day-schedule band).
 */
export function computeDayScheduleMinutes(cronExpr: string): number[] {
  if (validateCron(cronExpr) !== null) return [];
  const parts = cronExpr.trim().split(/\s+/);
  // Evaluate minute + hour fields on a neutral day (2026-01-05)
  const dailyExpr = `${parts[0]} ${parts[1]} * * *`;
  const minutes: number[] = [];
  const base = new Date(2026, 0, 5, 0, 0, 0, 0);
  for (let m = 0; m < 1440; m++) {
    const candidate = new Date(base.getTime() + m * 60_000);
    if (matchesCron(dailyExpr, candidate)) {
      minutes.push(m);
    }
  }
  return minutes;
}

function summarizeWindowStats(
  db: Database,
  sinceIso: string,
): WindowRunStats {
  const row = db
    .query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
         SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END) AS fail_count,
         AVG(duration_ms) AS avg_ms
       FROM job_runs
       WHERE started_at >= ?`,
    )
    .get(sinceIso) as {
    total: number;
    ok_count: number | null;
    fail_count: number | null;
    avg_ms: number | null;
  } | null;

  return {
    total: Number(row?.total ?? 0),
    ok: Number(row?.ok_count ?? 0),
    failed: Number(row?.fail_count ?? 0),
    avgDurationMs:
      row?.avg_ms !== null && row?.avg_ms !== undefined
        ? Math.round(Number(row.avg_ms))
        : null,
  };
}

export async function getScheduledOverview(
  opts?: JobsModuleOptions & { now?: Date },
): Promise<{
  updatedAt: string;
  jobs: ScheduledJob[];
  executors: Record<string, number>;
  daySchedule: DayScheduleRow[];
  stats24h: WindowRunStats;
  stats7d: WindowRunStats;
  hermesHealth: ReturnType<typeof hermesHealth>;
  hermesTicker: ReturnType<typeof hermesTicker>;
}> {
  const merged = { ...moduleState.opts, ...opts };
  const now = opts?.now ?? new Date();
  const daemonDir = merged.daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;

  const pulse = await pulseCronJobs(daemonDir, {
    userPath: merged.userTomlPath,
    statePath: merged.stateJsonPath,
  });
  const systemd = systemdUserJobs(merged.systemdOpts);
  const local = merged.includeLocal === false ? [] : localJobs();
  const arbol = merged.includeArbol === false ? [] : arbolJobs();
  const hermes = merged.includeHermes === false ? [] : hermesJobs();

  const jobs: ScheduledJob[] = [...pulse, ...systemd, ...local, ...arbol, ...hermes];
  const executors: Record<string, number> = {
    pulse: pulse.length,
    systemd: systemd.length,
    local: local.length,
    arbol: arbol.length,
    hermes: hermes.length,
  };

  const daySchedule: DayScheduleRow[] = [];
  for (const job of jobs) {
    if (!job.schedule || job.enabled === false || job.scheduleError) continue;
    const minutes = computeDayScheduleMinutes(job.schedule);
    if (minutes.length === 0) continue;
    daySchedule.push({
      id: job.id,
      title: job.title,
      executor: job.executor,
      cadence: job.cadence,
      schedule: job.schedule,
      minutes,
      runsPerDay: minutes.length,
      dense: minutes.length > 48,
    });
  }

  const db = openOpsDb(merged.stateDir);
  let stats24h: WindowRunStats;
  let stats7d: WindowRunStats;
  try {
    ensureJobRunsTable(db);
    stats24h = summarizeWindowStats(
      db,
      new Date(now.getTime() - 24 * 3_600_000).toISOString(),
    );
    stats7d = summarizeWindowStats(
      db,
      new Date(now.getTime() - 7 * 86_400_000).toISOString(),
    );
  } finally {
    db.close();
  }

  return {
    updatedAt: now.toISOString(),
    jobs,
    executors,
    daySchedule,
    stats24h,
    stats7d,
    hermesHealth: merged.includeHermes === false ? null : hermesHealth(),
    hermesTicker:
      merged.includeHermes === false ? { present: false } : hermesTicker(),
  };
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(", ")}]`;
  }
  return JSON.stringify(String(value));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
}

function isArrayOfTables(v: unknown): v is Array<Record<string, unknown>> {
  return Array.isArray(v) && v.length > 0 && v.every(isPlainObject);
}

function emitTomlTable(
  obj: Record<string, unknown>,
  pathParts: string[],
  out: string[],
): void {
  const scalars: Array<[string, unknown]> = [];
  const subTables: Array<[string, Record<string, unknown>]> = [];
  const arrayTables: Array<[string, Array<Record<string, unknown>>]> = [];

  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (isPlainObject(v)) {
      subTables.push([k, v]);
    } else if (isArrayOfTables(v)) {
      arrayTables.push([k, v]);
    } else {
      scalars.push([k, v]);
    }
  }

  if (pathParts.length > 0 && (scalars.length > 0 || (subTables.length === 0 && arrayTables.length === 0))) {
    if (out.length > 0) out.push("");
    out.push(`[${pathParts.map(formatTomlKey).join(".")}]`);
  }

  for (const [k, v] of scalars) {
    out.push(`${formatTomlKey(k)} = ${formatTomlValue(v)}`);
  }

  for (const [k, v] of subTables) {
    emitTomlTable(v, [...pathParts, k], out);
  }

  for (const [k, items] of arrayTables) {
    const header = [...pathParts, k].map(formatTomlKey).join(".");
    for (const item of items) {
      if (out.length > 0) out.push("");
      out.push(`[[${header}]]`);
      for (const [ik, iv] of Object.entries(item)) {
        if (iv === undefined) continue;
        if (isPlainObject(iv)) {
          emitTomlTable(iv, [...pathParts, k, ik], out);
        } else {
          out.push(`${formatTomlKey(ik)} = ${formatTomlValue(iv)}`);
        }
      }
    }
  }
}

export function stringifyTomlDoc(doc: Record<string, unknown>): string {
  const out: string[] = [];
  emitTomlTable(doc, [], out);
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

/**
 * Safely override a Pulse job's cron schedule (and optional enabled flag)
 * exclusively in `PULSE.user.toml` — NEVER modifies `PULSE.toml`.
 *
 * Uses raw `Bun.TOML.parse` (without env expansion) so `${VAR}` placeholders
 * in unrelated sections of `PULSE.user.toml` are preserved intact.
 */
export async function updatePulseJobSchedule(params: {
  name: string;
  schedule: string;
  enabled?: boolean;
  daemonDir?: string;
  userTomlPath?: string;
}): Promise<
  | { ok: true; job: { name: string; schedule: string; enabled: boolean; userTomlPath: string } }
  | { ok: false; status: number; code: string; message: string }
> {
  const name = params.name.trim();
  if (!JOB_NAME_RE.test(name)) {
    return { ok: false, status: 400, code: "invalid_job_name", message: "Invalid job name" };
  }

  const schedule = params.schedule.trim();
  const cronError = validateCron(schedule);
  if (cronError) {
    return {
      ok: false,
      status: 400,
      code: "invalid_cron",
      message: `Invalid cron expression: ${cronError}`,
    };
  }

  const daemonDir =
    params.daemonDir || moduleState.opts.daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;
  const userTomlPath =
    params.userTomlPath || moduleState.opts.userTomlPath || USER_CRON_PATH;

  if (!existsSync(join(daemonDir, "PULSE.toml"))) {
    return {
      ok: false,
      status: 404,
      code: "config_missing",
      message: "PULSE.toml not found",
    };
  }

  const loaded = await loadConfig(daemonDir, userTomlPath);
  const existing = loaded.jobs.find((j) => j.name === name);
  if (!existing) {
    return {
      ok: false,
      status: 404,
      code: "job_not_found",
      message: `Pulse job '${name}' not found`,
    };
  }

  let rawDoc: Record<string, unknown> = {};
  if (existsSync(userTomlPath)) {
    try {
      rawDoc = Bun.TOML.parse(readFileSync(userTomlPath, "utf-8")) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        status: 500,
        code: "invalid_user_toml",
        message: "Existing PULSE.user.toml could not be parsed safely",
      };
    }
  }

  const existingUserJobs = Array.isArray(rawDoc.job)
    ? (rawDoc.job as Array<Record<string, unknown>>).map((j) => ({ ...j }))
    : [];

  const nextEnabled =
    typeof params.enabled === "boolean" ? params.enabled : existing.enabled;

  const entry: Record<string, unknown> = {
    name: existing.name,
    schedule,
    type: existing.type,
    output: existing.output,
    enabled: nextEnabled,
  };
  if (existing.command !== undefined) entry.command = existing.command;
  if (existing.prompt !== undefined) entry.prompt = existing.prompt;
  if (existing.model !== undefined && existing.type === "claude") entry.model = existing.model;
  if (existing.timeout_ms !== undefined) entry.timeout_ms = existing.timeout_ms;

  const idx = existingUserJobs.findIndex((j) => j.name === name);
  if (idx >= 0) {
    existingUserJobs[idx] = { ...existingUserJobs[idx], ...entry };
  } else {
    existingUserJobs.push(entry);
  }
  rawDoc.job = existingUserJobs;

  const serialized = stringifyTomlDoc(rawDoc);
  mkdirSync(dirname(userTomlPath), { recursive: true });
  const tmpPath = `${userTomlPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, serialized, "utf-8");
  renameSync(tmpPath, userTomlPath);

  return {
    ok: true,
    job: {
      name,
      schedule,
      enabled: nextEnabled,
      userTomlPath,
    },
  };
}

export async function triggerPulseJob(params: {
  name: string;
  opts?: JobsModuleOptions;
}): Promise<
  | {
      ok: true;
      job: string;
      runId: number | null;
      status: JobRunStatus;
      durationMs: number;
      summary: string | null;
    }
  | { ok: false; status: number; code: string; message: string }
> {
  const merged = { ...moduleState.opts, ...params.opts };
  const name = params.name.trim();
  if (!JOB_NAME_RE.test(name)) {
    return { ok: false, status: 400, code: "invalid_job_name", message: "Invalid job name" };
  }

  const daemonDir = merged.daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;
  const userTomlPath = merged.userTomlPath || USER_CRON_PATH;
  if (!existsSync(join(daemonDir, "PULSE.toml"))) {
    return { ok: false, status: 404, code: "config_missing", message: "PULSE.toml not found" };
  }

  const loaded = await loadConfig(daemonDir, userTomlPath);
  const job = loaded.jobs.find((j) => j.name === name);
  if (!job) {
    return { ok: false, status: 404, code: "job_not_found", message: `Pulse job '${name}' not found` };
  }

  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  let status: JobRunStatus = "ok";
  let exitCode: number | null = 0;
  let summary: string | null = null;

  try {
    if (merged.runJob) {
      const res = await merged.runJob(job);
      status = res.status;
      exitCode = res.exitCode ?? (status === "ok" ? 0 : 1);
      summary = sanitizeJobSummary(res.summary);
    } else if (job.type === "claude") {
      if (!job.prompt) throw new Error("Job has no prompt configured");
      const out = await spawnClaude(job.prompt, {
        model: job.model ?? "sonnet",
        timeoutMs: job.timeout_ms,
      });
      summary = sanitizeJobSummary(out);
    } else {
      if (!job.command) throw new Error("Job has no command configured");
      const out = await spawnScript(job.command, job.timeout_ms);
      summary = sanitizeJobSummary(out);
    }
  } catch (err) {
    status = /timed out/i.test(String(err)) ? "timeout" : "error";
    exitCode = 1;
    summary = sanitizeJobSummary(err instanceof Error ? err.message : String(err));
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(0, Date.now() - started);
  const runId = recordJobRun(
    {
      jobName: job.name,
      executor: "pulse",
      startedAt,
      finishedAt,
      status,
      durationMs,
      exitCode,
      summary,
    },
    { stateDir: merged.stateDir },
  );

  return {
    ok: true,
    job: job.name,
    runId,
    status,
    durationMs,
    summary,
  };
}

// ── Pulse module lifecycle & HTTP handler ──

export async function start(opts?: JobsModuleOptions): Promise<void> {
  moduleState.opts = opts ?? {};
  moduleState.running = true;
  moduleState.startedAt = new Date();

  const db = openOpsDb(moduleState.opts.stateDir);
  try {
    ensureJobRunsTable(db);
  } finally {
    db.close();
  }
}

export async function stop(): Promise<void> {
  moduleState.running = false;
  moduleState.opts = {};
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      uptime: moduleState.startedAt
        ? Math.floor((Date.now() - moduleState.startedAt.getTime()) / 1000)
        : 0,
    },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: JobsModuleOptions,
): Promise<Response | null> {
  const merged = { ...moduleState.opts, ...opts };
  const method = req.method.toUpperCase();

  // GET /api/scheduled or GET /api/jobs
  if (
    (method === "GET" || method === "HEAD") &&
    (pathname === "/api/scheduled" || pathname === "/api/jobs" || pathname === "/api/jobs/")
  ) {
    const overview = await getScheduledOverview(merged);
    return Response.json(overview, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // GET /api/jobs/runs?name=&days=7
  if ((method === "GET" || method === "HEAD") && pathname === "/api/jobs/runs") {
    const url = new URL(req.url);
    const name = url.searchParams.get("name") ?? undefined;
    const rawDays = url.searchParams.get("days");
    const rawLimit = url.searchParams.get("limit");
    const days = rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const limit = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 100;

    const runs = queryJobRuns({ name, days, limit, stateDir: merged.stateDir });
    return Response.json(
      { runs, days: Math.min(90, Math.max(1, days)), count: runs.length },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  // GET /api/jobs/status
  if ((method === "GET" || method === "HEAD") && pathname === "/api/jobs/status") {
    return Response.json(health(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // POST /api/jobs/:name/run
  const runMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/run$/);
  if (method === "POST" && runMatch) {
    if (isReadOnly()) {
      return errorResponse(
        403,
        "read_only_mode",
        "Triggering scheduled jobs is blocked in read-only mode",
      );
    }
    const name = decodeURIComponent(runMatch[1]!);
    const result = await triggerPulseJob({ name, opts: merged });
    if (!result.ok) {
      return errorResponse(result.status, result.code, result.message);
    }
    return Response.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // PATCH /api/jobs/:name/schedule
  const schedMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/schedule$/);
  if (method === "PATCH" && schedMatch) {
    if (isReadOnly()) {
      return errorResponse(
        403,
        "read_only_mode",
        "Modifying job schedules is blocked in read-only mode",
      );
    }
    const parsed = await readJsonBodyWithLimit<{ schedule?: string; enabled?: boolean }>(req);
    if (!parsed.ok) return parsed.response;
    if (typeof parsed.data.schedule !== "string" || !parsed.data.schedule.trim()) {
      return errorResponse(400, "invalid_cron", "Field 'schedule' is required");
    }

    const name = decodeURIComponent(schedMatch[1]!);
    const result = await updatePulseJobSchedule({
      name,
      schedule: parsed.data.schedule,
      enabled: parsed.data.enabled,
      daemonDir: merged.daemonDir,
      userTomlPath: merged.userTomlPath,
    });
    if (!result.ok) {
      return errorResponse(result.status, result.code, result.message);
    }
    return Response.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
