/**
 * Scheduled & Condition-Triggered Automations Pulse Module (`F-120` – `F-122`).
 *
 * Stored in `${stateDir}/ai-studio.sqlite` (WAL, `foreign_keys = ON`, `BEGIN IMMEDIATE`).
 *
 * Guarantees:
 *   - Maximum 10 active (`enabled = 1`) automations enforced atomically.
 *   - Time triggers (`daily`, `weekly`, `monthly`, `interval` in local timezone)
 *     and condition triggers (`source_updated`, `metric_threshold`, `new_daily_file`).
 *   - Per-automation single-flight lock preventing overlapping executions.
 *   - Missed-run detection (`> 15m` past `next_run_at`) with single catch-up run.
 *   - Auto-pause after 3 consecutive failures + safe bell notification (`emitNotificationSafe`).
 *   - Delivery modes: `local_only`, `auto_notify` (bell), `approval_required`
 *     (queues a 7-day approval draft via `approvals.ts`, NEVER sends externally directly).
 *   - Automatic dashboard updates ALWAYS write to `draft_spec_json` (pinned draft)
 *     so the published dashboard view is never silently overwritten (`F-122`).
 *
 * Routes:
 *   GET/POST        /api/automations
 *   GET/PATCH/DEL   /api/automations/:id
 *   POST            /api/automations/:id/run
 *   GET             /api/automations/:id/runs
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { resolveActor } from "../lib/actor";
import { resolvePulseStateDir } from "../lib/crypto";
import {
  isAllowedDashboardSource,
  type DashboardOperation,
  type DashboardSourceType,
} from "../lib/dashboard-editor";
import {
  OperationError,
  type McpToolDef,
  type OperationContext,
  type OperationDef,
} from "../lib/operation-catalog";
import { emitNotificationSafe, logOpsEvent } from "../lib/ops-events";
import { isReadOnly } from "../lib/read-only";
import { errorResponse, readJsonBodyWithLimit } from "../lib/security-headers";
import { requestAction, type ApprovalsOptions } from "./approvals";
import {
  getDashboard,
  resolvePulseDataSource,
  writeDashboardDraftFromAutomation,
  type DashboardsModuleOptions,
} from "./dashboards";

const MODULE_NAME = "automations";
export const MAX_ACTIVE_AUTOMATIONS = 10;
export const AUTO_PAUSE_FAILURE_THRESHOLD = 3;
export const MISSED_RUN_THRESHOLD_MS = 15 * 60 * 1000;
export const AUTOMATION_RUNS_RETENTION_DAYS = 90;
export const APPROVAL_DRAFT_DAYS = 7;
export const APPROVAL_DRAFT_MS = APPROVAL_DRAFT_DAYS * 24 * 60 * 60 * 1000;

export const TIME_TRIGGER_TYPES = ["daily", "weekly", "monthly", "interval"] as const;
export const CONDITION_TRIGGER_TYPES = [
  "source_updated",
  "metric_threshold",
  "new_daily_file",
] as const;
export const ALL_TRIGGER_TYPES = [
  ...TIME_TRIGGER_TYPES,
  ...CONDITION_TRIGGER_TYPES,
] as const;

export type TimeTriggerType = (typeof TIME_TRIGGER_TYPES)[number];
export type ConditionTriggerType = (typeof CONDITION_TRIGGER_TYPES)[number];
export type AutomationTriggerType = (typeof ALL_TRIGGER_TYPES)[number];

export const AUTOMATION_ACTION_TYPES = [
  "dashboard_update",
  "summary_report",
  "notify",
  "custom_check",
] as const;
export type AutomationActionType = (typeof AUTOMATION_ACTION_TYPES)[number];

export const AUTOMATION_DELIVERY_MODES = [
  "local_only",
  "auto_notify",
  "approval_required",
] as const;
export type AutomationDeliveryMode = (typeof AUTOMATION_DELIVERY_MODES)[number];

const TRIGGER_SET = new Set<string>(ALL_TRIGGER_TYPES);
const TIME_TRIGGER_SET = new Set<string>(TIME_TRIGGER_TYPES);
const ACTION_SET = new Set<string>(AUTOMATION_ACTION_TYPES);
const DELIVERY_SET = new Set<string>(AUTOMATION_DELIVERY_MODES);
const THRESHOLD_OPS = new Set(["gt", "gte", "lt", "lte", "eq"]);
const FORBIDDEN_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface AutomationRecord {
  id: string;
  name: string;
  triggerType: AutomationTriggerType;
  schedule: Record<string, unknown>;
  actionType: AutomationActionType;
  actionConfig: Record<string, unknown>;
  deliveryMode: AutomationDeliveryMode;
  enabled: boolean;
  pausedReason: string | null;
  consecutiveFailures: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRunRecord {
  id: number;
  automationId: string;
  triggerSource: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  outputSummary: string | null;
  approvalId: string | null;
  error: string | null;
}

export interface AutomationExecutionOutcome {
  ok: boolean;
  summary: string;
  error?: string;
  externalChannel?: string;
  externalTitle?: string;
  externalMessage?: string;
  approvalActionId?: string;
  approvalPayload?: Record<string, unknown>;
}

export type CustomActionExecutor = (
  automation: AutomationRecord,
  ctx: { triggerSource: string; nowMs: number; stateDir: string },
) => Promise<AutomationExecutionOutcome> | AutomationExecutionOutcome;

export interface AutomationsModuleOptions {
  stateDir?: string;
  lifeosRoot?: string;
  allowedDailyFileRoot?: string;
  dashboardsOpts?: DashboardsModuleOptions;
  approvalsOpts?: ApprovalsOptions;
  actionExecutor?: CustomActionExecutor;
  readOnlyFn?: () => boolean;
  nowFn?: () => number;
}

const inFlightAutomations = new Set<string>();

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  defaults: AutomationsModuleOptions;
} = {
  running: false,
  startedAt: null,
  defaults: {},
};

export function configureAutomationsModule(opts: AutomationsModuleOptions): void {
  moduleState.defaults = { ...opts };
}

export function resetAutomationsModuleForTest(): void {
  moduleState.defaults = {};
  inFlightAutomations.clear();
}

function getEffectiveOptions(opts?: AutomationsModuleOptions): AutomationsModuleOptions {
  return {
    ...moduleState.defaults,
    ...opts,
  };
}

function checkReadOnly(opts: AutomationsModuleOptions): boolean {
  return opts.readOnlyFn ? opts.readOnlyFn() : isReadOnly();
}

function getNowMs(opts: AutomationsModuleOptions): number {
  return opts.nowFn ? opts.nowFn() : Date.now();
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

// ── SQLite Schema (`ai-studio.sqlite`) ───────────────────────────────────────

export function openAutomationsDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir ?? moduleState.defaults.stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ai-studio.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      action_type TEXT NOT NULL,
      action_config_json TEXT NOT NULL,
      delivery_mode TEXT NOT NULL DEFAULT 'local_only',
      enabled INTEGER NOT NULL DEFAULT 1,
      paused_reason TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_automations_enabled_next
      ON automations(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS automation_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      trigger_source TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      output_summary TEXT,
      approval_id TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_started
      ON automation_runs(automation_id, started_at DESC);
  `);
  return db;
}

interface AutomationRow {
  id: string;
  name: string;
  trigger_type: string;
  schedule_json: string;
  action_type: string;
  action_config_json: string;
  delivery_mode: string;
  enabled: number;
  paused_reason: string | null;
  consecutive_failures: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AutomationRunRow {
  id: number;
  automation_id: string;
  trigger_source: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  output_summary: string | null;
  approval_id: string | null;
  error: string | null;
}

function mapAutomationRow(row: AutomationRow): AutomationRecord {
  return {
    id: row.id,
    name: row.name,
    triggerType: row.trigger_type as AutomationTriggerType,
    schedule: JSON.parse(row.schedule_json) as Record<string, unknown>,
    actionType: row.action_type as AutomationActionType,
    actionConfig: JSON.parse(row.action_config_json) as Record<string, unknown>,
    deliveryMode: row.delivery_mode as AutomationDeliveryMode,
    enabled: row.enabled === 1,
    pausedReason: row.paused_reason,
    consecutiveFailures: row.consecutive_failures,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunRow(row: AutomationRunRow): AutomationRunRecord {
  return {
    id: row.id,
    automationId: row.automation_id,
    triggerSource: row.trigger_source,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    outputSummary: row.output_summary,
    approvalId: row.approval_id,
    error: row.error,
  };
}

// ── Timezone-Aware Schedule Validation & Next-Run Calculation ────────────────

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  weekday: number; // 0=Sun..6=Sat
  hour: number;
  minute: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hourRaw = Number.parseInt(map.hour ?? "0", 10);
  return {
    year: Number.parseInt(map.year ?? "1970", 10),
    month: Number.parseInt(map.month ?? "1", 10),
    day: Number.parseInt(map.day ?? "1", 10),
    weekday: WEEKDAY_MAP[map.weekday ?? "Sun"] ?? 0,
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: Number.parseInt(map.minute ?? "0", 10),
  };
}

/**
 * Converts a wall-clock date/time in `timeZone` into UTC epoch ms.
 */
function zonedWallClockToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const actual = getZonedParts(guessUtc, timeZone);
  const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
  const offsetMs = actualAsUtc - guessUtc;
  let adjusted = guessUtc - offsetMs;
  // Second pass handles DST boundaries accurately
  const verify = getZonedParts(adjusted, timeZone);
  const verifyAsUtc = Date.UTC(verify.year, verify.month - 1, verify.day, verify.hour, verify.minute, 0, 0);
  const residual = verifyAsUtc - guessUtc;
  adjusted -= residual;
  return adjusted;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function computeNextRunAt(
  triggerType: AutomationTriggerType,
  schedule: Record<string, unknown>,
  fromMs: number,
): string | null {
  if (!TIME_TRIGGER_SET.has(triggerType)) {
    return null;
  }

  if (triggerType === "interval") {
    const mins = Math.max(1, Math.floor(Number(schedule.intervalMinutes ?? 60)));
    return new Date(fromMs + mins * 60_000).toISOString();
  }

  const tz = typeof schedule.timezone === "string" && isValidTimeZone(schedule.timezone)
    ? schedule.timezone
    : defaultTimeZone();
  const targetHour = Math.min(23, Math.max(0, Math.floor(Number(schedule.hour ?? 8))));
  const targetMinute = Math.min(59, Math.max(0, Math.floor(Number(schedule.minute ?? 0))));
  const nowParts = getZonedParts(fromMs, tz);

  if (triggerType === "daily") {
    for (let addDays = 0; addDays <= 2; addDays++) {
      const refDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + addDays));
      const candidate = zonedWallClockToMs(
        refDate.getUTCFullYear(),
        refDate.getUTCMonth() + 1,
        refDate.getUTCDate(),
        targetHour,
        targetMinute,
        tz,
      );
      if (candidate > fromMs) return new Date(candidate).toISOString();
    }
  }

  if (triggerType === "weekly") {
    const targetDow = Math.min(6, Math.max(0, Math.floor(Number(schedule.dayOfWeek ?? 1))));
    for (let addDays = 0; addDays <= 8; addDays++) {
      const refDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + addDays));
      const candidate = zonedWallClockToMs(
        refDate.getUTCFullYear(),
        refDate.getUTCMonth() + 1,
        refDate.getUTCDate(),
        targetHour,
        targetMinute,
        tz,
      );
      if (candidate > fromMs && getZonedParts(candidate, tz).weekday === targetDow) {
        return new Date(candidate).toISOString();
      }
    }
  }

  if (triggerType === "monthly") {
    const requestedDom = Math.min(31, Math.max(1, Math.floor(Number(schedule.dayOfMonth ?? 1))));
    for (let addMonths = 0; addMonths <= 2; addMonths++) {
      const totalMonth = nowParts.month - 1 + addMonths;
      const year = nowParts.year + Math.floor(totalMonth / 12);
      const month = (totalMonth % 12) + 1;
      const dom = Math.min(requestedDom, daysInMonth(year, month));
      const candidate = zonedWallClockToMs(year, month, dom, targetHour, targetMinute, tz);
      if (candidate > fromMs) return new Date(candidate).toISOString();
    }
  }

  return new Date(fromMs + 24 * 60 * 60 * 1000).toISOString();
}

export function validateTriggerSchedule(
  triggerType: AutomationTriggerType,
  rawSchedule: unknown,
): { ok: true; schedule: Record<string, unknown> } | { ok: false; code: string; message: string } {
  if (!isPlainRecord(rawSchedule)) {
    return { ok: false, code: "invalid_schedule", message: "schedule must be an object." };
  }

  if (TIME_TRIGGER_SET.has(triggerType)) {
    const tz = typeof rawSchedule.timezone === "string" && rawSchedule.timezone.trim()
      ? rawSchedule.timezone.trim()
      : defaultTimeZone();
    if (!isValidTimeZone(tz)) {
      return { ok: false, code: "invalid_timezone", message: `Unknown timezone '${tz}'.` };
    }

    if (triggerType === "interval") {
      const intervalMinutes = Number(rawSchedule.intervalMinutes);
      if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10_080) {
        return {
          ok: false,
          code: "invalid_interval",
          message: "intervalMinutes must be an integer between 1 and 10080.",
        };
      }
      return { ok: true, schedule: { intervalMinutes, timezone: tz } };
    }

    const hour = Number(rawSchedule.hour ?? 8);
    const minute = Number(rawSchedule.minute ?? 0);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return { ok: false, code: "invalid_hour", message: "hour must be an integer 0..23." };
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      return { ok: false, code: "invalid_minute", message: "minute must be an integer 0..59." };
    }

    if (triggerType === "daily") {
      return { ok: true, schedule: { hour, minute, timezone: tz } };
    }
    if (triggerType === "weekly") {
      const dayOfWeek = Number(rawSchedule.dayOfWeek ?? 1);
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
        return { ok: false, code: "invalid_day_of_week", message: "dayOfWeek must be 0 (Sun)..6 (Sat)." };
      }
      return { ok: true, schedule: { dayOfWeek, hour, minute, timezone: tz } };
    }
    if (triggerType === "monthly") {
      const dayOfMonth = Number(rawSchedule.dayOfMonth ?? 1);
      if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
        return { ok: false, code: "invalid_day_of_month", message: "dayOfMonth must be 1..31." };
      }
      return { ok: true, schedule: { dayOfMonth, hour, minute, timezone: tz } };
    }
  }

  if (triggerType === "source_updated") {
    if (!isAllowedDashboardSource(rawSchedule.source)) {
      return { ok: false, code: "disallowed_source", message: "source_updated requires an allowed Pulse source." };
    }
    const out: Record<string, unknown> = { source: rawSchedule.source };
    if (typeof rawSchedule.lastSeenAt === "string") out.lastSeenAt = rawSchedule.lastSeenAt;
    return { ok: true, schedule: out };
  }

  if (triggerType === "metric_threshold") {
    if (!isAllowedDashboardSource(rawSchedule.source)) {
      return { ok: false, code: "disallowed_source", message: "metric_threshold requires an allowed Pulse source." };
    }
    const metricPath = typeof rawSchedule.metricPath === "string" ? rawSchedule.metricPath.trim() : "";
    if (!metricPath || !/^[a-zA-Z0-9_.-]{1,64}$/.test(metricPath)) {
      return { ok: false, code: "invalid_metric_path", message: "metricPath must be a valid metric key." };
    }
    const operator = typeof rawSchedule.operator === "string" ? rawSchedule.operator.trim() : "";
    if (!THRESHOLD_OPS.has(operator)) {
      return { ok: false, code: "invalid_operator", message: "operator must be one of gt, gte, lt, lte, eq." };
    }
    const threshold = Number(rawSchedule.threshold);
    if (!Number.isFinite(threshold)) {
      return { ok: false, code: "invalid_threshold", message: "threshold must be a finite number." };
    }
    return {
      ok: true,
      schedule: { source: rawSchedule.source, metricPath, operator, threshold },
    };
  }

  if (triggerType === "new_daily_file") {
    const directory = typeof rawSchedule.directory === "string" ? rawSchedule.directory.trim() : "";
    if (!directory || directory.includes("..") || directory.includes("\0")) {
      return { ok: false, code: "invalid_directory", message: "directory must be a clean relative or allowed path." };
    }
    const pattern = typeof rawSchedule.pattern === "string" && rawSchedule.pattern.trim()
      ? rawSchedule.pattern.trim().slice(0, 64)
      : ".md";
    const out: Record<string, unknown> = { directory, pattern };
    if (typeof rawSchedule.lastSeenFile === "string") out.lastSeenFile = rawSchedule.lastSeenFile;
    return { ok: true, schedule: out };
  }

  return { ok: false, code: "invalid_trigger_type", message: `Unsupported triggerType '${triggerType}'.` };
}

function validateActionConfig(
  actionType: AutomationActionType,
  rawConfig: unknown,
): { ok: true; config: Record<string, unknown> } | { ok: false; code: string; message: string } {
  if (!isPlainRecord(rawConfig)) {
    return { ok: false, code: "invalid_action_config", message: "actionConfig must be an object." };
  }

  if (actionType === "dashboard_update") {
    const dashboardId = typeof rawConfig.dashboardId === "string" ? rawConfig.dashboardId.trim() : "";
    if (!dashboardId) {
      return { ok: false, code: "missing_dashboard_id", message: "dashboard_update requires actionConfig.dashboardId." };
    }
    if (!Array.isArray(rawConfig.operations) || rawConfig.operations.length === 0) {
      return { ok: false, code: "missing_operations", message: "dashboard_update requires a non-empty operations array." };
    }
    return { ok: true, config: JSON.parse(JSON.stringify(rawConfig)) as Record<string, unknown> };
  }

  return { ok: true, config: JSON.parse(JSON.stringify(rawConfig)) as Record<string, unknown> };
}

// ── CRUD Operations ──────────────────────────────────────────────────────────

export function listAutomations(opts?: AutomationsModuleOptions): {
  automations: AutomationRecord[];
  activeCount: number;
  maxActive: number;
} {
  const eff = getEffectiveOptions(opts);
  const db = openAutomationsDb(eff.stateDir);
  try {
    const rows = db
      .query(
        `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                delivery_mode, enabled, paused_reason, consecutive_failures,
                last_run_at, next_run_at, created_at, updated_at
         FROM automations
         ORDER BY enabled DESC, updated_at DESC`,
      )
      .all() as AutomationRow[];
    const automations = rows.map(mapAutomationRow);
    const activeCount = automations.filter((a) => a.enabled).length;
    return { automations, activeCount, maxActive: MAX_ACTIVE_AUTOMATIONS };
  } finally {
    db.close();
  }
}

export function getAutomation(id: string, opts?: AutomationsModuleOptions): AutomationRecord | null {
  const eff = getEffectiveOptions(opts);
  const db = openAutomationsDb(eff.stateDir);
  try {
    const row = db
      .query(
        `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                delivery_mode, enabled, paused_reason, consecutive_failures,
                last_run_at, next_run_at, created_at, updated_at
         FROM automations WHERE id = ?`,
      )
      .get(id) as AutomationRow | null;
    return row ? mapAutomationRow(row) : null;
  } finally {
    db.close();
  }
}

export interface CreateAutomationInput {
  name: string;
  triggerType: string;
  schedule: Record<string, unknown>;
  actionType: string;
  actionConfig: Record<string, unknown>;
  deliveryMode?: string;
  enabled?: boolean;
  nextRunAt?: string | null;
}

export function createAutomation(
  input: CreateAutomationInput,
  opts?: AutomationsModuleOptions,
): { ok: true; automation: AutomationRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const name = typeof input.name === "string" ? input.name.trim().slice(0, 120) : "";
  if (!name) {
    return { ok: false, status: 400, code: "missing_name", message: "Automation name is required." };
  }
  if (!TRIGGER_SET.has(input.triggerType)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_trigger_type",
      message: `Invalid triggerType '${input.triggerType}'.`,
    };
  }
  const triggerType = input.triggerType as AutomationTriggerType;

  const schedRes = validateTriggerSchedule(triggerType, input.schedule);
  if (!schedRes.ok) return { ok: false, status: 400, code: schedRes.code, message: schedRes.message };

  if (!ACTION_SET.has(input.actionType)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_action_type",
      message: `Invalid actionType '${input.actionType}'.`,
    };
  }
  const actionType = input.actionType as AutomationActionType;

  const actionRes = validateActionConfig(actionType, input.actionConfig);
  if (!actionRes.ok) return { ok: false, status: 400, code: actionRes.code, message: actionRes.message };

  const deliveryRaw = input.deliveryMode ?? "local_only";
  if (!DELIVERY_SET.has(deliveryRaw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_delivery_mode",
      message: `Invalid deliveryMode '${deliveryRaw}'.`,
    };
  }
  const deliveryMode = deliveryRaw as AutomationDeliveryMode;
  const enabled = input.enabled !== false;

  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();
  const nextRunAt =
    input.nextRunAt !== undefined
      ? input.nextRunAt
      : enabled
        ? computeNextRunAt(triggerType, schedRes.schedule, nowMs)
        : null;

  const id = randomUUID();
  const db = openAutomationsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (enabled) {
        const countRow = db
          .query("SELECT COUNT(*) AS cnt FROM automations WHERE enabled = 1")
          .get() as { cnt: number };
        if (Number(countRow.cnt) >= MAX_ACTIVE_AUTOMATIONS) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 409,
            code: "max_active_automations",
            message: `Maksimalt ${MAX_ACTIVE_AUTOMATIONS} aktive automasjoner er tillatt samtidig.`,
          };
        }
      }

      db.query(
        `INSERT INTO automations
           (id, name, trigger_type, schedule_json, action_type, action_config_json,
            delivery_mode, enabled, paused_reason, consecutive_failures,
            last_run_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?)`,
      ).run(
        id,
        name,
        triggerType,
        JSON.stringify(schedRes.schedule),
        actionType,
        JSON.stringify(actionRes.config),
        deliveryMode,
        enabled ? 1 : 0,
        nextRunAt,
        nowIso,
        nowIso,
      );

      const row = db
        .query(
          `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                  delivery_mode, enabled, paused_reason, consecutive_failures,
                  last_run_at, next_run_at, created_at, updated_at
           FROM automations WHERE id = ?`,
        )
        .get(id) as AutomationRow;
      db.exec("COMMIT;");
      return { ok: true, automation: mapAutomationRow(row) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function updateAutomation(
  id: string,
  patch: Partial<CreateAutomationInput> & { pausedReason?: string | null },
  opts?: AutomationsModuleOptions,
): { ok: true; automation: AutomationRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();

  const db = openAutomationsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existingRow = db
        .query(
          `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                  delivery_mode, enabled, paused_reason, consecutive_failures,
                  last_run_at, next_run_at, created_at, updated_at
           FROM automations WHERE id = ?`,
        )
        .get(id) as AutomationRow | null;
      if (!existingRow) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Automation not found." };
      }

      const existing = mapAutomationRow(existingRow);
      const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 120) : existing.name;
      if (!nextName) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: "missing_name", message: "Automation name is required." };
      }

      const nextTriggerType = (patch.triggerType ?? existing.triggerType) as AutomationTriggerType;
      if (!TRIGGER_SET.has(nextTriggerType)) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: "invalid_trigger_type", message: "Invalid triggerType." };
      }

      const schedCandidate = patch.schedule !== undefined ? patch.schedule : existing.schedule;
      const schedRes = validateTriggerSchedule(nextTriggerType, schedCandidate);
      if (!schedRes.ok) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: schedRes.code, message: schedRes.message };
      }

      const nextActionType = (patch.actionType ?? existing.actionType) as AutomationActionType;
      if (!ACTION_SET.has(nextActionType)) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: "invalid_action_type", message: "Invalid actionType." };
      }

      const actionCandidate = patch.actionConfig !== undefined ? patch.actionConfig : existing.actionConfig;
      const actionRes = validateActionConfig(nextActionType, actionCandidate);
      if (!actionRes.ok) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: actionRes.code, message: actionRes.message };
      }

      const nextDelivery = (patch.deliveryMode ?? existing.deliveryMode) as AutomationDeliveryMode;
      if (!DELIVERY_SET.has(nextDelivery)) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 400, code: "invalid_delivery_mode", message: "Invalid deliveryMode." };
      }

      const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;

      if (nextEnabled && !existing.enabled) {
        const countRow = db
          .query("SELECT COUNT(*) AS cnt FROM automations WHERE enabled = 1 AND id != ?")
          .get(id) as { cnt: number };
        if (Number(countRow.cnt) >= MAX_ACTIVE_AUTOMATIONS) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 409,
            code: "max_active_automations",
            message: `Maksimalt ${MAX_ACTIVE_AUTOMATIONS} aktive automasjoner er tillatt samtidig.`,
          };
        }
      }

      const reEnabled = nextEnabled && !existing.enabled;
      const nextConsecutiveFailures = reEnabled ? 0 : existing.consecutiveFailures;
      const nextPausedReason = reEnabled
        ? null
        : patch.pausedReason !== undefined
          ? patch.pausedReason
          : !nextEnabled
            ? (existing.pausedReason ?? "paused_by_user")
            : existing.pausedReason;

      let nextRunAt = existing.nextRunAt;
      if (patch.nextRunAt !== undefined) {
        nextRunAt = patch.nextRunAt;
      } else if (reEnabled || patch.triggerType !== undefined || patch.schedule !== undefined) {
        nextRunAt = nextEnabled ? computeNextRunAt(nextTriggerType, schedRes.schedule, nowMs) : null;
      } else if (!nextEnabled) {
        nextRunAt = null;
      }

      db.query(
        `UPDATE automations
         SET name = ?, trigger_type = ?, schedule_json = ?, action_type = ?, action_config_json = ?,
             delivery_mode = ?, enabled = ?, paused_reason = ?, consecutive_failures = ?,
             next_run_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        nextName,
        nextTriggerType,
        JSON.stringify(schedRes.schedule),
        nextActionType,
        JSON.stringify(actionRes.config),
        nextDelivery,
        nextEnabled ? 1 : 0,
        nextPausedReason,
        nextConsecutiveFailures,
        nextRunAt,
        nowIso,
        id,
      );

      const updated = db
        .query(
          `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                  delivery_mode, enabled, paused_reason, consecutive_failures,
                  last_run_at, next_run_at, created_at, updated_at
           FROM automations WHERE id = ?`,
        )
        .get(id) as AutomationRow;
      db.exec("COMMIT;");
      return { ok: true, automation: mapAutomationRow(updated) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function deleteAutomation(id: string, opts?: AutomationsModuleOptions): boolean {
  const eff = getEffectiveOptions(opts);
  const db = openAutomationsDb(eff.stateDir);
  try {
    const res = db.query("DELETE FROM automations WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  } finally {
    db.close();
  }
}

export function listAutomationRuns(
  automationId: string,
  limit = 50,
  opts?: AutomationsModuleOptions,
): AutomationRunRecord[] | null {
  const eff = getEffectiveOptions(opts);
  const clamped = Math.min(200, Math.max(1, Math.floor(limit)));
  const db = openAutomationsDb(eff.stateDir);
  try {
    const exists = db.query("SELECT id FROM automations WHERE id = ?").get(automationId);
    if (!exists) return null;
    const rows = db
      .query(
        `SELECT id, automation_id, trigger_source, status, started_at, finished_at,
                duration_ms, output_summary, approval_id, error
         FROM automation_runs
         WHERE automation_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(automationId, clamped) as AutomationRunRow[];
    return rows.map(mapRunRow);
  } finally {
    db.close();
  }
}

export function pruneAutomationRuns(
  retentionDays = AUTOMATION_RUNS_RETENTION_DAYS,
  opts?: AutomationsModuleOptions,
): number {
  const eff = getEffectiveOptions(opts);
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoffIso = new Date(getNowMs(eff) - days * 86_400_000).toISOString();
  const db = openAutomationsDb(eff.stateDir);
  try {
    const res = db.query("DELETE FROM automation_runs WHERE started_at < ?").run(cutoffIso);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

// ── Execution Engine (Single-Flight, Draft Pinning, Approval Gate, Auto-Pause) ──

async function executeBuiltInAction(
  automation: AutomationRecord,
  triggerSource: string,
  opts: AutomationsModuleOptions,
): Promise<AutomationExecutionOutcome> {
  const stateDir = resolvePulseStateDir(opts.stateDir);
  const dashOpts: DashboardsModuleOptions = {
    stateDir,
    lifeosRoot: opts.lifeosRoot,
    nowFn: opts.nowFn,
    readOnlyFn: opts.readOnlyFn,
    ...(opts.dashboardsOpts ?? {}),
  };

  if (opts.actionExecutor) {
    return await opts.actionExecutor(automation, {
      triggerSource,
      nowMs: getNowMs(opts),
      stateDir,
    });
  }

  switch (automation.actionType) {
    case "dashboard_update": {
      const dashboardId = String(automation.actionConfig.dashboardId ?? "");
      const operations = automation.actionConfig.operations as DashboardOperation[];
      // CRITICAL INVARIANT (F-122): Automations ALWAYS write as pinned draft (draft_spec_json)
      const res = writeDashboardDraftFromAutomation(
        dashboardId,
        operations,
        `Automasjon: ${automation.name}`,
        dashOpts,
      );
      if (!res.ok) {
        return {
          ok: false,
          summary: `Klarte ikke å oppdatere dashbord-utkast (${res.code})`,
          error: res.message,
        };
      }
      return {
        ok: true,
        summary: `Lagret pinnet utkast på dashbord '${res.dashboard.title}' (versjon ${res.dashboard.version})`,
        approvalActionId: "publish_dashboard_draft",
        approvalPayload: { dashboardId, version: res.dashboard.version },
        externalTitle: `Dashbord-utkast klart: ${res.dashboard.title}`,
        externalMessage: `Automasjonen «${automation.name}» lagret et nytt pinnet utkast.`,
      };
    }

    case "summary_report": {
      const dashboardId =
        typeof automation.actionConfig.dashboardId === "string"
          ? automation.actionConfig.dashboardId.trim()
          : "";
      if (dashboardId) {
        const dash = getDashboard(dashboardId, dashOpts);
        if (!dash) {
          return {
            ok: false,
            summary: "Dashbordet finnes ikke",
            error: `Dashboard '${dashboardId}' not found.`,
          };
        }
        return {
          ok: true,
          summary: `Oppsummering klar for dashbord '${dash.title}' (${dash.signature.cardCount} kort)`,
          externalChannel: typeof automation.actionConfig.channel === "string"
            ? automation.actionConfig.channel
            : "email",
          externalTitle: `Oppsummering: ${automation.name}`,
          externalMessage: `Dashbord «${dash.title}» har ${dash.signature.cardCount} kort (versjon ${dash.version}).`,
        };
      }

      const sourceType = automation.actionConfig.source;
      if (isAllowedDashboardSource(sourceType)) {
        const res = await resolvePulseDataSource({ type: sourceType }, dashOpts);
        if (!res.ok) {
          return { ok: false, summary: `Datakilde '${sourceType}' feilet`, error: res.error ?? "source_failed" };
        }
        const rowCount = res.rows?.length ?? 0;
        return {
          ok: true,
          summary: `Hentet datakilde '${sourceType}' (${rowCount} rader)`,
          externalChannel: typeof automation.actionConfig.channel === "string"
            ? automation.actionConfig.channel
            : "email",
          externalTitle: `Rapport: ${automation.name}`,
          externalMessage: `Kilde ${sourceType} ble oppdatert med ${rowCount} rader.`,
        };
      }

      return {
        ok: true,
        summary: `Oppsummering generert for '${automation.name}'`,
        externalChannel: typeof automation.actionConfig.channel === "string"
          ? automation.actionConfig.channel
          : "email",
        externalTitle: `Oppsummering: ${automation.name}`,
        externalMessage: `Automasjonen «${automation.name}» fullførte uten feil.`,
      };
    }

    case "notify": {
      const channel = typeof automation.actionConfig.channel === "string"
        ? automation.actionConfig.channel
        : "email";
      const title = typeof automation.actionConfig.title === "string" && automation.actionConfig.title.trim()
        ? automation.actionConfig.title.trim().slice(0, 140)
        : `Automasjon: ${automation.name}`;
      const message = typeof automation.actionConfig.message === "string"
        ? automation.actionConfig.message.trim().slice(0, 1000)
        : `Automasjonen «${automation.name}» ble utløst.`;
      return {
        ok: true,
        summary: `Varsel forberedt (${automation.deliveryMode})`,
        externalChannel: channel,
        externalTitle: title,
        externalMessage: message,
      };
    }

    case "custom_check": {
      if (automation.actionConfig.forceFail === true) {
        return {
          ok: false,
          summary: "Kontroll feilet",
          error: String(automation.actionConfig.errorMessage ?? "Simulated check failure"),
        };
      }
      return {
        ok: true,
        summary: `Kontroll fullført for '${automation.name}'`,
      };
    }
  }
}

export async function runAutomationNow(
  id: string,
  triggerSource: "manual" | "schedule" | "condition" | "missed_recovery" = "manual",
  opts?: AutomationsModuleOptions,
): Promise<
  | {
      ok: true;
      run: AutomationRunRecord;
      automation: AutomationRecord;
      autoPaused: boolean;
    }
  | { ok: false; status: number; code: string; message: string }
> {
  const eff = getEffectiveOptions(opts);
  if (checkReadOnly(eff)) {
    return {
      ok: false,
      status: 403,
      code: "read_only_mode",
      message: "Lesemodus er aktiv. Automasjonskjøringer er sperret.",
    };
  }

  const automation = getAutomation(id, eff);
  if (!automation) {
    return { ok: false, status: 404, code: "not_found", message: "Automation not found." };
  }

  // Single-flight lock per automation
  if (inFlightAutomations.has(id)) {
    return {
      ok: false,
      status: 409,
      code: "already_running",
      message: "Automasjonen kjører allerede (single-flight-lås aktiv).",
    };
  }

  inFlightAutomations.add(id);
  const stateDir = resolvePulseStateDir(eff.stateDir);
  const startMs = getNowMs(eff);
  const startedAt = new Date(startMs).toISOString();
  const perfStart = performance.now();

  // Insert running record
  let runId: number;
  const initDb = openAutomationsDb(stateDir);
  try {
    const ins = initDb
      .query(
        `INSERT INTO automation_runs (automation_id, trigger_source, status, started_at)
         VALUES (?, ?, 'running', ?)`,
      )
      .run(id, triggerSource, startedAt);
    runId = Number(ins.lastInsertRowid);
  } finally {
    initDb.close();
  }

  try {
    let outcome: AutomationExecutionOutcome;
    try {
      outcome = await executeBuiltInAction(automation, triggerSource, eff);
    } catch (err) {
      outcome = {
        ok: false,
        summary: "Uventet feil i automasjonen",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const endMs = getNowMs(eff);
    const finishedAt = new Date(endMs).toISOString();
    const durationMs = Math.max(0, Math.round(performance.now() - perfStart));

    let finalStatus = outcome.ok ? "ok" : "failed";
    let approvalId: string | null = null;
    let outputSummary = outcome.summary.slice(0, 500);
    let errorMsg = outcome.ok ? null : (outcome.error ?? outcome.summary).slice(0, 500);

    // Handle delivery modes ONLY on successful execution
    if (outcome.ok) {
      if (automation.deliveryMode === "auto_notify") {
        emitNotificationSafe(
          {
            category: "system_notice",
            title: `Automasjon fullført: ${automation.name}`,
            href: "/automations",
            severity: "info",
            source: MODULE_NAME,
          },
          { stateDir },
        );
      } else if (automation.deliveryMode === "approval_required") {
        // Queue 7-day approval draft in approvals.ts — NEVER send externally directly!
        const draftExpiresAt = new Date(endMs + APPROVAL_DRAFT_MS).toISOString();
        const approvalActionId =
          outcome.approvalActionId ?? "send_external_notification";
        const approvalPayload =
          outcome.approvalPayload ?? {
            channel: outcome.externalChannel ?? "email",
            title: (outcome.externalTitle ?? `Automasjon: ${automation.name}`).slice(0, 140),
            message: `${outcome.externalMessage ?? outputSummary} [7d utkast utløper ${draftExpiresAt.slice(0, 10)}]`.slice(
              0,
              2000,
            ),
          };
        const reqRes = requestAction(
          {
            actionId: approvalActionId,
            payload: approvalPayload,
            requestedBy: `automation:${automation.id}`,
            requestedVia: "automation",
            summary: `Automasjon «${automation.name}»: ${outputSummary} (7-dagers utkast til ${draftExpiresAt.slice(0, 10)})`,
            dedupeKey: `automation:${automation.id}:run:${runId}`,
            expiresInMs: APPROVAL_DRAFT_MS,
          },
          {
            stateDir,
            nowFn: eff.nowFn,
            readOnlyFn: eff.readOnlyFn,
            ...(eff.approvalsOpts ?? {}),
          },
        );
        if (reqRes.ok) {
          approvalId = reqRes.approval.id;
          finalStatus = "awaiting_approval";
          outputSummary = `${outputSummary} (sendt til godkjenningskø)`;
        } else {
          finalStatus = "failed";
          errorMsg = `Klarte ikke å opprette godkjenningsutkast: ${reqRes.message}`;
        }
      }
    }

    const succeeded = finalStatus === "ok" || finalStatus === "awaiting_approval";
    let autoPaused = false;
    let updatedAutomation: AutomationRecord;
    let finalRun: AutomationRunRecord;

    const finalDb = openAutomationsDb(stateDir);
    try {
      finalDb.exec("BEGIN IMMEDIATE;");
      try {
        finalDb
          .query(
            `UPDATE automation_runs
             SET status = ?, finished_at = ?, duration_ms = ?, output_summary = ?, approval_id = ?, error = ?
             WHERE id = ?`,
          )
          .run(finalStatus, finishedAt, durationMs, outputSummary, approvalId, errorMsg, runId);

        const curRow = finalDb
          .query("SELECT enabled, consecutive_failures, trigger_type, schedule_json FROM automations WHERE id = ?")
          .get(id) as {
          enabled: number;
          consecutive_failures: number;
          trigger_type: string;
          schedule_json: string;
        };

        const nextFailures = succeeded ? 0 : curRow.consecutive_failures + 1;
        let nextEnabled = curRow.enabled;
        let nextPausedReason: string | null = succeeded ? null : undefined as unknown as null;

        if (!succeeded && nextFailures >= AUTO_PAUSE_FAILURE_THRESHOLD) {
          nextEnabled = 0;
          nextPausedReason = `auto_paused_after_${AUTO_PAUSE_FAILURE_THRESHOLD}_failures`;
          autoPaused = true;
        }

        const parsedSched = JSON.parse(curRow.schedule_json) as Record<string, unknown>;
        const nextRunAt =
          nextEnabled === 1
            ? computeNextRunAt(curRow.trigger_type as AutomationTriggerType, parsedSched, endMs)
            : null;

        if (succeeded) {
          finalDb
            .query(
              `UPDATE automations
               SET consecutive_failures = 0, paused_reason = NULL, last_run_at = ?, next_run_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(finishedAt, nextRunAt, finishedAt, id);
        } else if (autoPaused) {
          finalDb
            .query(
              `UPDATE automations
               SET consecutive_failures = ?, enabled = 0, paused_reason = ?, last_run_at = ?, next_run_at = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextFailures, nextPausedReason, finishedAt, finishedAt, id);
        } else {
          finalDb
            .query(
              `UPDATE automations
               SET consecutive_failures = ?, last_run_at = ?, next_run_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(nextFailures, finishedAt, nextRunAt, finishedAt, id);
        }

        const autoRow = finalDb
          .query(
            `SELECT id, name, trigger_type, schedule_json, action_type, action_config_json,
                    delivery_mode, enabled, paused_reason, consecutive_failures,
                    last_run_at, next_run_at, created_at, updated_at
             FROM automations WHERE id = ?`,
          )
          .get(id) as AutomationRow;
        const runRow = finalDb
          .query(
            `SELECT id, automation_id, trigger_source, status, started_at, finished_at,
                    duration_ms, output_summary, approval_id, error
             FROM automation_runs WHERE id = ?`,
          )
          .get(runId) as AutomationRunRow;
        finalDb.exec("COMMIT;");

        updatedAutomation = mapAutomationRow(autoRow);
        finalRun = mapRunRow(runRow);
      } catch (err) {
        try { finalDb.exec("ROLLBACK;"); } catch { /* ignore */ }
        throw err;
      }
    } finally {
      finalDb.close();
    }

    logOpsEvent({
      eventType: autoPaused ? "automation.paused" : "automation.ran",
      category: "automations",
      severity: autoPaused ? "warn" : succeeded ? "info" : "error",
      durationMs,
      detail: {
        automationId: id,
        triggerSource,
        status: finalStatus,
        consecutiveFailures: updatedAutomation.consecutiveFailures,
        autoPaused,
      },
      stateDir,
    });

    if (autoPaused) {
      emitNotificationSafe(
        {
          category: "automation_paused",
          title: `Automasjon satt på pause etter ${AUTO_PAUSE_FAILURE_THRESHOLD} feil`,
          href: "/automations",
          severity: "warn",
          source: MODULE_NAME,
        },
        { stateDir },
      );
    }

    return {
      ok: true,
      run: finalRun,
      automation: updatedAutomation,
      autoPaused,
    };
  } finally {
    inFlightAutomations.delete(id);
  }
}

// ── Condition Trigger Evaluator & 1-Minute Tick ──────────────────────────────

function readNestedMetric(
  obj: Record<string, unknown> | undefined,
  path: string,
): number | null {
  if (!obj) return null;
  const segments = path.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const seg of segments) {
    if (FORBIDDEN_PROP_KEYS.has(seg)) return null;
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  const n = Number(cur);
  return Number.isFinite(n) ? n : null;
}

function resolveSafeDailyDir(
  dirInput: string,
  allowedRoot: string,
): string | null {
  const realRoot = existsSync(allowedRoot) ? realpathSync(allowedRoot) : resolve(allowedRoot);
  const candidate = dirInput.startsWith("/") ? resolve(dirInput) : resolve(realRoot, dirInput);
  if (!existsSync(candidate)) return null;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const realCand = realpathSync(candidate);
    if (realCand !== realRoot && !realCand.startsWith(realRoot + sep)) {
      return null;
    }
    return realCand;
  } catch {
    return null;
  }
}

async function evaluateConditionTrigger(
  automation: AutomationRecord,
  opts: AutomationsModuleOptions,
): Promise<{ triggered: boolean; updatedSchedule?: Record<string, unknown> }> {
  const stateDir = resolvePulseStateDir(opts.stateDir);
  const dashOpts: DashboardsModuleOptions = {
    stateDir,
    lifeosRoot: opts.lifeosRoot,
    nowFn: opts.nowFn,
    readOnlyFn: opts.readOnlyFn,
    ...(opts.dashboardsOpts ?? {}),
  };

  if (automation.triggerType === "source_updated") {
    const source = automation.schedule.source;
    if (!isAllowedDashboardSource(source)) return { triggered: false };
    const res = await resolvePulseDataSource({ type: source }, dashOpts);
    if (!res.ok || !res.available) return { triggered: false };
    const latestMarker =
      (typeof res.metrics?.stateUpdatedAt === "string" && res.metrics.stateUpdatedAt) ||
      (typeof res.rows?.[0]?.updatedAt === "string" && String(res.rows[0].updatedAt)) ||
      res.fetchedAt;
    const prevSeen =
      typeof automation.schedule.lastSeenAt === "string"
        ? automation.schedule.lastSeenAt
        : automation.lastRunAt;
    if (!prevSeen || latestMarker > prevSeen) {
      return {
        triggered: true,
        updatedSchedule: { ...automation.schedule, lastSeenAt: latestMarker },
      };
    }
    return { triggered: false };
  }

  if (automation.triggerType === "metric_threshold") {
    const source = automation.schedule.source;
    if (!isAllowedDashboardSource(source)) return { triggered: false };
    const metricPath = String(automation.schedule.metricPath ?? "");
    const operator = String(automation.schedule.operator ?? "");
    const threshold = Number(automation.schedule.threshold);
    const res = await resolvePulseDataSource({ type: source }, dashOpts);
    if (!res.ok || !res.available) return { triggered: false };

    const value =
      readNestedMetric(res.metrics as Record<string, unknown> | undefined, metricPath) ??
      readNestedMetric(res as unknown as Record<string, unknown>, metricPath);
    if (value === null) return { triggered: false };

    let matched = false;
    if (operator === "gt") matched = value > threshold;
    else if (operator === "gte") matched = value >= threshold;
    else if (operator === "lt") matched = value < threshold;
    else if (operator === "lte") matched = value <= threshold;
    else if (operator === "eq") matched = value === threshold;

    return { triggered: matched };
  }

  if (automation.triggerType === "new_daily_file") {
    const dir = String(automation.schedule.directory ?? "");
    const pattern = String(automation.schedule.pattern ?? ".md");
    const allowedRoot =
      opts.allowedDailyFileRoot ??
      opts.lifeosRoot ??
      join(process.env.HOME ?? homedir(), ".claude", "LIFEOS", "USER");
    const safeDir = resolveSafeDailyDir(dir, allowedRoot);
    if (!safeDir) return { triggered: false };

    const files = readdirSync(safeDir)
      .filter((name) => name.includes(pattern) && !name.startsWith("."))
      .sort();
    if (files.length === 0) return { triggered: false };
    const latestFile = files[files.length - 1]!;
    const lastSeenFile =
      typeof automation.schedule.lastSeenFile === "string" ? automation.schedule.lastSeenFile : null;
    if (!lastSeenFile || latestFile > lastSeenFile) {
      return {
        triggered: true,
        updatedSchedule: { ...automation.schedule, lastSeenFile: latestFile },
      };
    }
    return { triggered: false };
  }

  return { triggered: false };
}

export interface AutomationsTickResult {
  checked: number;
  triggered: string[];
  missedRuns: string[];
  skippedInFlight: string[];
  prunedRuns: number;
}

/**
 * 1-minute scheduler tick invoked by `pulse.ts`.
 * Evaluates due time triggers, detects missed runs (`> 15m`), checks condition
 * triggers, enforces single-flight locks, and prunes > 90-day run logs.
 */
export async function runAutomationsTick(
  opts?: AutomationsModuleOptions,
): Promise<AutomationsTickResult> {
  const eff = getEffectiveOptions(opts);
  const result: AutomationsTickResult = {
    checked: 0,
    triggered: [],
    missedRuns: [],
    skippedInFlight: [],
    prunedRuns: 0,
  };

  if (checkReadOnly(eff)) {
    return result;
  }

  const nowMs = getNowMs(eff);
  const stateDir = resolvePulseStateDir(eff.stateDir);
  const { automations } = listAutomations(eff);
  const active = automations.filter((a) => a.enabled);
  result.checked = active.length;

  for (const auto of active) {
    if (inFlightAutomations.has(auto.id)) {
      result.skippedInFlight.push(auto.id);
      continue;
    }

    if (TIME_TRIGGER_SET.has(auto.triggerType)) {
      if (!auto.nextRunAt) continue;
      const nextMs = Date.parse(auto.nextRunAt);
      if (!Number.isFinite(nextMs) || nextMs > nowMs) continue;

      const lagMs = nowMs - nextMs;
      const isMissed = lagMs > MISSED_RUN_THRESHOLD_MS;
      if (isMissed) {
        result.missedRuns.push(auto.id);
        logOpsEvent({
          eventType: "automation.missed",
          category: "automations",
          severity: "warn",
          detail: { automationId: auto.id, lagMs },
          stateDir,
        });
      }

      const runRes = await runAutomationNow(
        auto.id,
        isMissed ? "missed_recovery" : "schedule",
        eff,
      );
      if (runRes.ok) {
        result.triggered.push(auto.id);
      }
    } else {
      const cond = await evaluateConditionTrigger(auto, eff);
      if (!cond.triggered) continue;

      if (cond.updatedSchedule) {
        const db = openAutomationsDb(stateDir);
        try {
          db.query("UPDATE automations SET schedule_json = ?, updated_at = ? WHERE id = ?").run(
            JSON.stringify(cond.updatedSchedule),
            new Date(nowMs).toISOString(),
            auto.id,
          );
        } finally {
          db.close();
        }
      }

      const runRes = await runAutomationNow(auto.id, "condition", eff);
      if (runRes.ok) {
        result.triggered.push(auto.id);
      }
    }
  }

  result.prunedRuns = pruneAutomationRuns(AUTOMATION_RUNS_RETENTION_DAYS, eff);
  return result;
}

// ── MCP Tools & Operation Catalog ────────────────────────────────────────────

export function getAutomationsMcpTools(opts?: AutomationsModuleOptions): McpToolDef[] {
  return [
    {
      name: "automations_list",
      module: MODULE_NAME,
      description: "List scheduled and condition-triggered LifeOS automations with active count and limits.",
      write: false,
      inputSchema: { type: "object", properties: {} },
      async handler() {
        const out = listAutomations(opts);
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
    {
      name: "automations_runs",
      module: MODULE_NAME,
      description: "Inspect recent run history for a specific automation.",
      write: false,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          limit: { type: "number", minimum: 1, maximum: 200 },
        },
      },
      async handler(args) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const runs = id ? listAutomationRuns(id, limit, opts) : null;
        if (!runs) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Automation not found" }) }],
          };
        }
        const out = { automationId: id, runs };
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
    {
      name: "automations_run",
      module: MODULE_NAME,
      description: "Trigger an immediate single-flight run of an automation (writes drafts/approval queue safely).",
      write: true,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      async handler(args, ctx: OperationContext) {
        const eff = getEffectiveOptions(opts);
        if (ctx.readOnly || checkReadOnly(eff)) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "read_only_mode", message: "Read-only mode is active" }) }],
          };
        }
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const res = await runAutomationNow(id, "manual", eff);
        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: res.code, message: res.message }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res,
        };
      },
    },
  ];
}

export function getAutomationsOperations(opts?: AutomationsModuleOptions): OperationDef[] {
  return [
    {
      id: "automations.list",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/automations",
      scope: "read",
      confirm: false,
      summary: "List automations and active quota",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => listAutomations(opts),
    },
    {
      id: "automations.run",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/automations/:id/run",
      scope: "write",
      confirm: false,
      summary: "Run an automation immediately (respects single-flight lock, draft pinning, and approval gate)",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const res = await runAutomationNow(String(params.id ?? ""), "manual", opts);
        if (!res.ok) throw new OperationError(res.code, res.message, res.status);
        return res;
      },
    },
    {
      id: "automations.runs",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/automations/:id/runs",
      scope: "read",
      confirm: false,
      summary: "List run history for an automation",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const runs = listAutomationRuns(String(params.id ?? ""), 50, opts);
        if (!runs) throw new OperationError("not_found", "Automation not found", 404);
        return { runs };
      },
    },
  ];
}

// ── Pulse Module Contract & HTTP Router ──────────────────────────────────────

export async function start(): Promise<void> {
  moduleState.running = true;
  moduleState.startedAt = new Date();
  const db = openAutomationsDb(moduleState.defaults.stateDir);
  db.close();
}

export async function stop(): Promise<void> {
  moduleState.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      startedAt: moduleState.startedAt?.toISOString() ?? null,
      inFlight: inFlightAutomations.size,
      maxActive: MAX_ACTIVE_AUTOMATIONS,
    },
  };
}

function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: AutomationsModuleOptions,
): Promise<Response | null> {
  if (pathname !== "/api/automations" && !pathname.startsWith("/api/automations/")) {
    return null;
  }

  const eff = getEffectiveOptions(opts);
  const method = req.method.toUpperCase();
  const actor = resolveActor(req);
  const readOnly = checkReadOnly(eff);

  const rejectReadOnly = () =>
    errorResponse(403, "read_only_mode", "Pulse er i lesemodus. Automasjonsendringer er sperret.");

  // GET/POST /api/automations
  if (pathname === "/api/automations") {
    if (method === "GET" || method === "HEAD") {
      return jsonNoStore(listAutomations(eff));
    }
    if (method === "POST") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }

      const res = createAutomation(
        {
          name: String(body.name ?? ""),
          triggerType: String(body.triggerType ?? ""),
          schedule: isPlainRecord(body.schedule) ? body.schedule : {},
          actionType: String(body.actionType ?? ""),
          actionConfig: isPlainRecord(body.actionConfig) ? body.actionConfig : {},
          deliveryMode: typeof body.deliveryMode === "string" ? body.deliveryMode : "local_only",
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          nextRunAt:
            body.nextRunAt === null || typeof body.nextRunAt === "string"
              ? body.nextRunAt
              : undefined,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      logOpsEvent({
        eventType: "automation.created",
        category: "automations",
        actor: actor.id,
        route: "/api/automations",
        detail: { automationId: res.automation.id, triggerType: res.automation.triggerType },
        stateDir: eff.stateDir,
      });
      return jsonNoStore({ automation: res.automation }, 201);
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  const sub = pathname.slice("/api/automations/".length);
  const parts = sub.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts.length === 0 || parts.length > 2) return null;

  const id = parts[0]!;
  const verb = parts[1];

  // GET/PATCH/DELETE /api/automations/:id
  if (!verb) {
    if (method === "GET" || method === "HEAD") {
      const auto = getAutomation(id, eff);
      if (!auto) return errorResponse(404, "not_found", "Automation not found.");
      const runs = listAutomationRuns(id, 20, eff) ?? [];
      return jsonNoStore({ automation: auto, recentRuns: runs });
    }
    if (method === "PATCH") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }

      const res = updateAutomation(
        id,
        {
          name: typeof body.name === "string" ? body.name : undefined,
          triggerType: typeof body.triggerType === "string" ? body.triggerType : undefined,
          schedule: isPlainRecord(body.schedule) ? body.schedule : undefined,
          actionType: typeof body.actionType === "string" ? body.actionType : undefined,
          actionConfig: isPlainRecord(body.actionConfig) ? body.actionConfig : undefined,
          deliveryMode: typeof body.deliveryMode === "string" ? body.deliveryMode : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          pausedReason:
            body.pausedReason === null || typeof body.pausedReason === "string"
              ? body.pausedReason
              : undefined,
          nextRunAt:
            body.nextRunAt === null || typeof body.nextRunAt === "string"
              ? body.nextRunAt
              : undefined,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      return jsonNoStore({ automation: res.automation });
    }
    if (method === "DELETE") {
      if (readOnly) return rejectReadOnly();
      const deleted = deleteAutomation(id, eff);
      if (!deleted) return errorResponse(404, "not_found", "Automation not found.");
      return jsonNoStore({ deleted: true, id });
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  // POST /api/automations/:id/run
  if (verb === "run") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const res = await runAutomationNow(id, "manual", eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore(res);
  }

  // GET /api/automations/:id/runs
  if (verb === "runs") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const url = new URL(req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
    const runs = listAutomationRuns(id, Number.isFinite(limit) ? limit : 50, eff);
    if (!runs) return errorResponse(404, "not_found", "Automation not found.");
    return jsonNoStore({ automationId: id, runs });
  }

  return null;
}
