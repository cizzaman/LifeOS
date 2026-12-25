import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolvePulseStateDir } from "./crypto";

export type OpsSeverity = "debug" | "info" | "warn" | "error";

export interface OpsEventCatalogEntry {
  category: string;
  defaultSeverity: OpsSeverity;
  description: string;
}

export const EVENT_CATALOG: Record<string, OpsEventCatalogEntry> = {
  "http.slow": {
    category: "http",
    defaultSeverity: "warn",
    description: "HTTP request exceeded the configured slow latency threshold",
  },
  "security.denied": {
    category: "security",
    defaultSeverity: "warn",
    description: "Request blocked by host, tailnet, authentication, or access guard",
  },
  "security.rate_limited": {
    category: "security",
    defaultSeverity: "warn",
    description: "Client exceeded the rate limit for a route group",
  },
  "readonly.enabled": {
    category: "system",
    defaultSeverity: "info",
    description: "Server-enforced read-only mode was enabled",
  },
  "readonly.disabled": {
    category: "system",
    defaultSeverity: "info",
    description: "Server-enforced read-only mode was disabled",
  },
  "wish.created": {
    category: "wishes",
    defaultSeverity: "info",
    description: "A new change wish was recorded",
  },
  "wish.status_changed": {
    category: "wishes",
    defaultSeverity: "info",
    description: "Status updated on an existing change wish",
  },
  "wish.settings_changed": {
    category: "wishes",
    defaultSeverity: "info",
    description: "The code agent's settings changed, such as whether a wish needs a yes before it is taken",
  },
  "approval.requested": {
    category: "approvals",
    defaultSeverity: "info",
    description: "A confirmable action was queued for human approval",
  },
  "approval.decided": {
    category: "approvals",
    defaultSeverity: "info",
    description: "A pending approval request was approved or rejected",
  },
  "automation.ran": {
    category: "automations",
    defaultSeverity: "info",
    description: "A scheduled or triggered automation run completed",
  },
  "automation.paused": {
    category: "automations",
    defaultSeverity: "warn",
    description: "An automation was paused manually or after consecutive failures",
  },
  "job.failed": {
    category: "jobs",
    defaultSeverity: "error",
    description: "A scheduled Pulse job failed during execution",
  },
  "mcp.called": {
    category: "mcp",
    defaultSeverity: "info",
    description: "An MCP tool or operation was invoked",
  },
  "backup.completed": {
    category: "backup",
    defaultSeverity: "info",
    description: "Consistent SQLite and configuration backup finished",
  },
  "notification.sink_error": {
    category: "notifications",
    defaultSeverity: "warn",
    description: "An in-process notification sink threw an error",
  },
};

const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|apikey|api_key|key|cookie|email|authorization|code|verifier/i;
const ROUTE_LIKE_KEY_RE = /^(?:route|path|url|href|uri|endpoint)$/i;
const BEARER_VALUE_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const URL_WITH_QUERY_RE = /^(\/|https?:\/\/)[^?\s#]*[?#]/i;

export function stripQueryString(input: string): string {
  const qIdx = input.indexOf("?");
  const hIdx = input.indexOf("#");
  let cut = input.length;
  if (qIdx >= 0 && qIdx < cut) cut = qIdx;
  if (hIdx >= 0 && hIdx < cut) cut = hIdx;
  return input.slice(0, cut);
}

export function redactObject(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "boolean" || typeof val === "number") return val;

  if (typeof val === "string") {
    let sanitized = val.replace(BEARER_VALUE_RE, "Bearer [REDACTED]");
    if (URL_WITH_QUERY_RE.test(sanitized)) {
      sanitized = stripQueryString(sanitized);
    }
    return sanitized;
  }

  if (val instanceof Date) {
    return val.toISOString();
  }

  if (val instanceof Error) {
    return {
      name: val.name,
      message: redactObject(val.message, seen),
    };
  }

  if (typeof val !== "object") {
    return String(val);
  }

  if (seen.has(val)) {
    return "[Circular]";
  }
  seen.add(val);

  if (Array.isArray(val)) {
    return val.map((item) => redactObject(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
      continue;
    }
    if (ROUTE_LIKE_KEY_RE.test(k) && typeof v === "string") {
      out[k] = stripQueryString(v);
      continue;
    }
    out[k] = redactObject(v, seen);
  }
  return out;
}

export function resolveOpsDbPath(stateDir?: string): string {
  return join(resolvePulseStateDir(stateDir), "ops.sqlite");
}

export function openOpsDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ops.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      event_type TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      actor TEXT,
      route TEXT,
      duration_ms INTEGER,
      detail_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ops_events_ts ON ops_events(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_ops_events_cat_sev ON ops_events(category, severity);
  `);
  return db;
}

export interface OpsEventInput {
  eventType: string;
  category?: string;
  severity?: OpsSeverity;
  actor?: string | null;
  route?: string | null;
  durationMs?: number | null;
  detail?: Record<string, unknown> | null;
  ts?: string;
  stateDir?: string;
}

export interface OpsEventRow {
  id: number;
  ts: string;
  event_type: string;
  category: string;
  severity: OpsSeverity;
  actor: string | null;
  route: string | null;
  duration_ms: number | null;
  detail: Record<string, unknown> | null;
}

export function logOpsEvent(input: OpsEventInput): number | null {
  const catalogEntry = EVENT_CATALOG[input.eventType];
  const category = input.category ?? catalogEntry?.category ?? (input.eventType.split(".")[0] || "system");
  const severity: OpsSeverity = input.severity ?? catalogEntry?.defaultSeverity ?? "info";
  const ts = input.ts ?? new Date().toISOString();
  const route = typeof input.route === "string" ? stripQueryString(input.route) : null;
  const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : null;
  const durationMs =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? Math.round(input.durationMs)
      : null;
  const detailJson =
    input.detail && Object.keys(input.detail).length > 0
      ? JSON.stringify(redactObject(input.detail))
      : null;

  let db: Database | null = null;
  try {
    db = openOpsDb(input.stateDir);
    const stmt = db.query(
      `INSERT INTO ops_events (ts, event_type, category, severity, actor, route, duration_ms, detail_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(ts, input.eventType, category, severity, actor, route, durationMs, detailJson);
    return Number(result.lastInsertRowid);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export interface QueryOpsEventsOptions {
  category?: string;
  severity?: string;
  eventType?: string;
  since?: string;
  limit?: number;
  stateDir?: string;
}

export function queryOpsEvents(opts?: QueryOpsEventsOptions): OpsEventRow[] {
  const limit = Math.min(500, Math.max(1, Math.floor(opts?.limit ?? 100)));
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (opts?.category) {
    clauses.push("category = ?");
    params.push(opts.category);
  }
  if (opts?.severity) {
    clauses.push("severity = ?");
    params.push(opts.severity);
  }
  if (opts?.eventType) {
    clauses.push("event_type = ?");
    params.push(opts.eventType);
  }
  if (opts?.since) {
    clauses.push("ts >= ?");
    params.push(opts.since);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(limit);

  let db: Database | null = null;
  try {
    db = openOpsDb(opts?.stateDir);
    const rows = db
      .query(
        `SELECT id, ts, event_type, category, severity, actor, route, duration_ms, detail_json
         FROM ops_events
         ${where}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...params) as Array<{
      id: number;
      ts: string;
      event_type: string;
      category: string;
      severity: OpsSeverity;
      actor: string | null;
      route: string | null;
      duration_ms: number | null;
      detail_json: string | null;
    }>;

    return rows.map((row) => {
      let detail: Record<string, unknown> | null = null;
      if (row.detail_json) {
        try {
          detail = JSON.parse(row.detail_json) as Record<string, unknown>;
        } catch {
          detail = null;
        }
      }
      return {
        id: row.id,
        ts: row.ts,
        event_type: row.event_type,
        category: row.category,
        severity: row.severity,
        actor: row.actor,
        route: row.route,
        duration_ms: row.duration_ms,
        detail,
      };
    });
  } finally {
    db?.close();
  }
}

export function pruneOpsEvents(retentionDays = 90, stateDir?: string): number {
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  let db: Database | null = null;
  try {
    db = openOpsDb(stateDir);
    const res = db.query("DELETE FROM ops_events WHERE ts < ?").run(cutoff);
    return Number(res.changes);
  } finally {
    db?.close();
  }
}

// ── Lightweight in-process notification event bus ──

export interface NotificationEmitInput {
  category: string;
  title: string;
  body?: string;
  href?: string;
  severity?: "info" | "warn" | "error";
  source?: string;
  actor?: string;
}

export type NotificationSink = (input: NotificationEmitInput) => void | Promise<void>;

const notificationSinks = new Set<NotificationSink>();

export function registerNotificationSink(fn: NotificationSink): () => void {
  notificationSinks.add(fn);
  return () => {
    notificationSinks.delete(fn);
  };
}

export function clearNotificationSinksForTest(): void {
  notificationSinks.clear();
}

export function emitNotificationSafe(
  input: NotificationEmitInput,
  opts?: { stateDir?: string },
): void {
  const logSinkFailure = (err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    // Log only non-sensitive metadata; never log notification body or title.
    logOpsEvent({
      eventType: "notification.sink_error",
      category: "notifications",
      severity: "warn",
      actor: input.actor ?? null,
      detail: {
        notificationCategory: input.category,
        source: input.source ?? null,
        errorMessage: message,
      },
      stateDir: opts?.stateDir,
    });
  };

  for (const sink of Array.from(notificationSinks)) {
    try {
      const result = sink(input);
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch(logSinkFailure);
      }
    } catch (err) {
      logSinkFailure(err);
    }
  }
}
