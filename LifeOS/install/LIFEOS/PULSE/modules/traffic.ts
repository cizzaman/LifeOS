/**
 * Privacy-preserving HTTP, API, widget, and MCP traffic telemetry (`traffic_events` in `ops.sqlite`).
 *
 * Privacy & safety invariants:
 *   - NEVER stores raw IP addresses, cookies, query strings, or MCP arguments.
 *   - Visitors are hashed with a daily rotating HMAC-SHA256 salt (salts purged
 *     after 2 days so hashes cannot be linked across days or reversed).
 *   - Route paths are normalized (UUIDs, hex tokens, numeric IDs -> `:id`).
 *   - Capped at 20,000 rows per day to protect disk space.
 *   - Automatic 90-day retention pruning (`pruneTrafficEvents()`).
 *   - Disabled by default when `NODE_ENV === "test"` or `LIFEOS_DISABLE_TRAFFIC=1`.
 */

import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { openOpsDb, stripQueryString } from "../lib/ops-events";

const MODULE_NAME = "traffic";
export const MAX_DAILY_TRAFFIC_ROWS = 20_000;
export const TRAFFIC_RETENTION_DAYS = 90;
const SALT_RETENTION_DAYS = 2;

export type TrafficChannel = "web" | "api" | "widget" | "mcp";

export interface RecordTrafficInput {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  bytesOut?: number | null;
  channel?: TrafficChannel;
  /** Transient identity (e.g. actor or ip+ua) hashed immediately with daily salt; never persisted. */
  visitorIdentity?: string | null;
  /** Optional MCP tool name ONLY — never arguments or payload. */
  toolName?: string | null;
  now?: Date;
}

export interface RecordTrafficOptions {
  stateDir?: string;
  maxPerDay?: number;
  /** Allow recording in NODE_ENV=test when testing the traffic module explicitly. */
  forceRecord?: boolean;
}

export interface TrafficChannelStats {
  requests: number;
  errors4xx: number;
  errors5xx: number;
  p50Ms: number;
  p95Ms: number;
}

export interface TrafficSummary {
  days: number;
  from: string;
  to: string;
  totals: {
    requests: number;
    uniqueVisitors: number;
    errors4xx: number;
    errors5xx: number;
    bytesOut: number;
    p50Ms: number;
    p95Ms: number;
  };
  comparison: {
    previousRequests: number;
    deltaRequests: number;
    deltaPct: number | null;
    previousErrors5xx: number;
  };
  byChannel: Record<TrafficChannel, TrafficChannelStats>;
  daily: Array<{
    day: string;
    requests: number;
    uniqueVisitors: number;
    errors4xx: number;
    errors5xx: number;
  }>;
  errorRoutes: Array<{
    routePattern: string;
    method: string;
    status: number;
    count: number;
    lastTs: string;
  }>;
  mcpTools: Array<{
    toolName: string;
    calls: number;
    errors: number;
    avgMs: number;
  }>;
}

const UUID_SEG_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_TOKEN_SEG_RE = /^[0-9a-f]{16,}$/i;
const NUMERIC_SEG_RE = /^\d+$/;
const BASE64_ID_SEG_RE = /^[A-Za-z0-9_-]{24,}$/;
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  stateDir?: string;
} = {
  running: false,
  startedAt: null,
  stateDir: undefined,
};

// In-memory salt cache keyed by `${stateDir}|${day}`
const saltCache = new Map<string, string>();

export function clearTrafficCacheForTest(): void {
  saltCache.clear();
}

export function ensureTrafficTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS traffic_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      ts TEXT NOT NULL,
      channel TEXT NOT NULL,
      method TEXT NOT NULL,
      route_pattern TEXT NOT NULL,
      status INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      bytes_out INTEGER,
      visitor_hmac TEXT,
      tool_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_traffic_day_channel
      ON traffic_events(day, channel);
    CREATE INDEX IF NOT EXISTS idx_traffic_day_status
      ON traffic_events(day, status);
    CREATE INDEX IF NOT EXISTS idx_traffic_ts
      ON traffic_events(ts);

    CREATE TABLE IF NOT EXISTS traffic_salts (
      day TEXT PRIMARY KEY,
      salt TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

export function isTrafficRecordingEnabled(opts?: RecordTrafficOptions): boolean {
  const disabledEnv = (process.env.LIFEOS_DISABLE_TRAFFIC ?? "").trim().toLowerCase();
  if (disabledEnv === "1" || disabledEnv === "true" || disabledEnv === "yes") {
    return false;
  }
  if (process.env.NODE_ENV === "test" && !opts?.forceRecord) {
    return false;
  }
  return true;
}

/**
 * Strip query/hash and normalize dynamic IDs/UUIDs/tokens to `:id`.
 */
export function normalizeRoutePattern(rawPath: string): string {
  const stripped = stripQueryString(String(rawPath || "/"));
  const collapsed = stripped.replace(/\/+/g, "/");
  const normalized = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  if (normalized === "/") return "/";

  const segments = normalized.split("/").filter(Boolean);
  const out = segments.map((seg) => {
    if (
      UUID_SEG_RE.test(seg) ||
      NUMERIC_SEG_RE.test(seg) ||
      HEX_TOKEN_SEG_RE.test(seg) ||
      BASE64_ID_SEG_RE.test(seg)
    ) {
      return ":id";
    }
    return seg.replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 48);
  });

  return `/${out.join("/")}`.slice(0, 120);
}

export function classifyChannel(
  pathname: string,
  explicit?: TrafficChannel,
): TrafficChannel {
  if (explicit) return explicit;
  const clean = stripQueryString(pathname);
  if (clean === "/mcp" || clean.startsWith("/mcp/")) return "mcp";
  if (
    clean.startsWith("/api/mobile") ||
    clean === "/api/usage/limits" ||
    clean.startsWith("/api/menubar")
  ) {
    return "widget";
  }
  if (
    clean.startsWith("/api/") ||
    clean === "/api" ||
    clean.startsWith("/hooks/") ||
    clean.startsWith("/notify") ||
    clean === "/healthz"
  ) {
    return "api";
  }
  return "web";
}

function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function getOrCreateDailySalt(db: Database, day: string, stateDirKey: string): string {
  const cacheKey = `${stateDirKey}|${day}`;
  const cached = saltCache.get(cacheKey);
  if (cached) return cached;

  const existing = db
    .query("SELECT salt FROM traffic_salts WHERE day = ?")
    .get(day) as { salt: string } | null;

  if (existing?.salt) {
    saltCache.set(cacheKey, existing.salt);
    return existing.salt;
  }

  const freshSalt = randomBytes(16).toString("hex");
  db.query(
    `INSERT OR IGNORE INTO traffic_salts (day, salt, created_at) VALUES (?, ?, ?)`,
  ).run(day, freshSalt, new Date().toISOString());

  const confirmed = db
    .query("SELECT salt FROM traffic_salts WHERE day = ?")
    .get(day) as { salt: string } | null;
  const salt = confirmed?.salt ?? freshSalt;
  saltCache.set(cacheKey, salt);
  return salt;
}

function computeVisitorHmac(
  db: Database,
  day: string,
  identity: string | null | undefined,
  stateDirKey: string,
): string | null {
  const clean = (identity ?? "").trim();
  if (!clean) return null;
  const salt = getOrCreateDailySalt(db, day, stateDirKey);
  return createHmac("sha256", salt).update(clean).digest("hex").slice(0, 16);
}

function sanitizeToolName(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_TOOL_NAME_RE.test(trimmed) ? trimmed : null;
}

/**
 * Record a single sanitized traffic event (intended for post-response calls).
 * Never throws; returns true if written, false if skipped (test/disabled/cap).
 */
export function recordTrafficEvent(
  input: RecordTrafficInput,
  opts?: RecordTrafficOptions,
): boolean {
  if (!isTrafficRecordingEnabled(opts)) return false;

  const stateDir = opts?.stateDir ?? moduleState.stateDir;
  const maxPerDay = Math.max(1, Math.floor(opts?.maxPerDay ?? MAX_DAILY_TRAFFIC_ROWS));
  const now = input.now ?? new Date();
  const day = formatUtcDay(now);
  const ts = now.toISOString();
  const routePattern = normalizeRoutePattern(input.path);
  const channel = classifyChannel(routePattern, input.channel);
  const method = String(input.method || "GET")
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, 10) || "GET";
  const status = Math.min(599, Math.max(100, Math.floor(input.status || 200)));
  const durationMs =
    Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : 0;
  const bytesOut =
    typeof input.bytesOut === "number" && Number.isFinite(input.bytesOut) && input.bytesOut >= 0
      ? Math.round(input.bytesOut)
      : null;
  const toolName = channel === "mcp" ? sanitizeToolName(input.toolName) : null;

  let db: Database | null = null;
  try {
    db = openOpsDb(stateDir);
    ensureTrafficTables(db);

    const countRow = db
      .query("SELECT COUNT(*) AS c FROM traffic_events WHERE day = ?")
      .get(day) as { c: number } | null;
    if (Number(countRow?.c ?? 0) >= maxPerDay) {
      return false;
    }

    const visitorHmac = computeVisitorHmac(
      db,
      day,
      input.visitorIdentity,
      stateDir ?? "__default__",
    );

    db.query(
      `INSERT INTO traffic_events (
         day, ts, channel, method, route_pattern, status, duration_ms, bytes_out, visitor_hmac, tool_name
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      day,
      ts,
      channel,
      method,
      routePattern,
      status,
      durationMs,
      bytesOut,
      visitorHmac,
      toolName,
    );

    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx]!;
}

export function getTrafficSummary(
  days = 7,
  opts?: { stateDir?: string; now?: Date },
): TrafficSummary {
  const clampedDays = Math.min(TRAFFIC_RETENTION_DAYS, Math.max(1, Math.floor(days)));
  const now = opts?.now ?? new Date();
  const toDay = formatUtcDay(now);
  const fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (clampedDays - 1)));
  const fromDay = formatUtcDay(fromDate);
  const prevFromDate = new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate() - clampedDays));
  const prevToDate = new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate() - 1));
  const prevFromDay = formatUtcDay(prevFromDate);
  const prevToDay = formatUtcDay(prevToDate);

  const db = openOpsDb(opts?.stateDir ?? moduleState.stateDir);
  try {
    ensureTrafficTables(db);

    const rows = db
      .query(
        `SELECT day, ts, channel, method, route_pattern, status, duration_ms, bytes_out, visitor_hmac, tool_name
         FROM traffic_events
         WHERE day >= ? AND day <= ?`,
      )
      .all(fromDay, toDay) as Array<{
      day: string;
      ts: string;
      channel: TrafficChannel;
      method: string;
      route_pattern: string;
      status: number;
      duration_ms: number;
      bytes_out: number | null;
      visitor_hmac: string | null;
      tool_name: string | null;
    }>;

    const prevAgg = db
      .query(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status >= 500 THEN 1 ELSE 0 END) AS err5
         FROM traffic_events
         WHERE day >= ? AND day <= ?`,
      )
      .get(prevFromDay, prevToDay) as { total: number; err5: number | null } | null;

    const allDurations: number[] = [];
    const visitors = new Set<string>();
    let errors4xx = 0;
    let errors5xx = 0;
    let bytesOut = 0;

    const channelDurations: Record<TrafficChannel, number[]> = {
      web: [],
      api: [],
      widget: [],
      mcp: [],
    };
    const byChannel: Record<TrafficChannel, TrafficChannelStats> = {
      web: { requests: 0, errors4xx: 0, errors5xx: 0, p50Ms: 0, p95Ms: 0 },
      api: { requests: 0, errors4xx: 0, errors5xx: 0, p50Ms: 0, p95Ms: 0 },
      widget: { requests: 0, errors4xx: 0, errors5xx: 0, p50Ms: 0, p95Ms: 0 },
      mcp: { requests: 0, errors4xx: 0, errors5xx: 0, p50Ms: 0, p95Ms: 0 },
    };

    const dailyMap = new Map<
      string,
      { requests: number; visitors: Set<string>; errors4xx: number; errors5xx: number }
    >();
    for (let i = 0; i < clampedDays; i++) {
      const d = new Date(Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate() + i));
      dailyMap.set(formatUtcDay(d), {
        requests: 0,
        visitors: new Set(),
        errors4xx: 0,
        errors5xx: 0,
      });
    }

    const errorRouteMap = new Map<
      string,
      { routePattern: string; method: string; status: number; count: number; lastTs: string }
    >();
    const mcpMap = new Map<
      string,
      { calls: number; errors: number; totalMs: number }
    >();

    for (const row of rows) {
      allDurations.push(row.duration_ms);
      if (row.visitor_hmac) visitors.add(row.visitor_hmac);
      if (row.bytes_out) bytesOut += row.bytes_out;

      const is4xx = row.status >= 400 && row.status < 500;
      const is5xx = row.status >= 500;
      if (is4xx) errors4xx += 1;
      if (is5xx) errors5xx += 1;

      const ch: TrafficChannel =
        row.channel in byChannel ? row.channel : "api";
      byChannel[ch].requests += 1;
      if (is4xx) byChannel[ch].errors4xx += 1;
      if (is5xx) byChannel[ch].errors5xx += 1;
      channelDurations[ch].push(row.duration_ms);

      const dayBucket = dailyMap.get(row.day);
      if (dayBucket) {
        dayBucket.requests += 1;
        if (row.visitor_hmac) dayBucket.visitors.add(row.visitor_hmac);
        if (is4xx) dayBucket.errors4xx += 1;
        if (is5xx) dayBucket.errors5xx += 1;
      }

      if (is4xx || is5xx) {
        const key = `${row.method}|${row.route_pattern}|${row.status}`;
        const existing = errorRouteMap.get(key);
        if (existing) {
          existing.count += 1;
          if (row.ts > existing.lastTs) existing.lastTs = row.ts;
        } else {
          errorRouteMap.set(key, {
            routePattern: row.route_pattern,
            method: row.method,
            status: row.status,
            count: 1,
            lastTs: row.ts,
          });
        }
      }

      if (ch === "mcp" && row.tool_name) {
        const entry = mcpMap.get(row.tool_name) ?? { calls: 0, errors: 0, totalMs: 0 };
        entry.calls += 1;
        if (is4xx || is5xx) entry.errors += 1;
        entry.totalMs += row.duration_ms;
        mcpMap.set(row.tool_name, entry);
      }
    }

    allDurations.sort((a, b) => a - b);
    for (const ch of Object.keys(byChannel) as TrafficChannel[]) {
      const sorted = channelDurations[ch].sort((a, b) => a - b);
      byChannel[ch].p50Ms = percentile(sorted, 50);
      byChannel[ch].p95Ms = percentile(sorted, 95);
    }

    const totalRequests = rows.length;
    const previousRequests = Number(prevAgg?.total ?? 0);
    const deltaRequests = totalRequests - previousRequests;
    const deltaPct =
      previousRequests > 0
        ? Math.round((deltaRequests / previousRequests) * 1000) / 10
        : null;

    const daily = Array.from(dailyMap.entries()).map(([day, data]) => ({
      day,
      requests: data.requests,
      uniqueVisitors: data.visitors.size,
      errors4xx: data.errors4xx,
      errors5xx: data.errors5xx,
    }));

    const errorRoutes = Array.from(errorRouteMap.values())
      .sort((a, b) => b.count - a.count || b.lastTs.localeCompare(a.lastTs))
      .slice(0, 25);

    const mcpTools = Array.from(mcpMap.entries())
      .map(([toolName, stat]) => ({
        toolName,
        calls: stat.calls,
        errors: stat.errors,
        avgMs: stat.calls > 0 ? Math.round(stat.totalMs / stat.calls) : 0,
      }))
      .sort((a, b) => b.calls - a.calls || a.toolName.localeCompare(b.toolName));

    return {
      days: clampedDays,
      from: fromDay,
      to: toDay,
      totals: {
        requests: totalRequests,
        uniqueVisitors: visitors.size,
        errors4xx,
        errors5xx,
        bytesOut,
        p50Ms: percentile(allDurations, 50),
        p95Ms: percentile(allDurations, 95),
      },
      comparison: {
        previousRequests,
        deltaRequests,
        deltaPct,
        previousErrors5xx: Number(prevAgg?.err5 ?? 0),
      },
      byChannel,
      daily,
      errorRoutes,
      mcpTools,
    };
  } finally {
    db.close();
  }
}

export function pruneTrafficEvents(
  maxAgeDays = TRAFFIC_RETENTION_DAYS,
  stateDir?: string,
  now: Date = new Date(),
): { eventsDeleted: number; saltsDeleted: number } {
  const days = Math.max(1, Math.floor(maxAgeDays));
  const eventCutoffDay = formatUtcDay(new Date(now.getTime() - days * 86_400_000));
  const saltCutoffDay = formatUtcDay(
    new Date(now.getTime() - SALT_RETENTION_DAYS * 86_400_000),
  );

  const db = openOpsDb(stateDir ?? moduleState.stateDir);
  try {
    ensureTrafficTables(db);
    const delEvents = db
      .query("DELETE FROM traffic_events WHERE day < ?")
      .run(eventCutoffDay);
    const delSalts = db
      .query("DELETE FROM traffic_salts WHERE day < ?")
      .run(saltCutoffDay);
    return {
      eventsDeleted: Number(delEvents.changes),
      saltsDeleted: Number(delSalts.changes),
    };
  } finally {
    db.close();
  }
}

// ── Pulse module lifecycle & HTTP handler ──

export async function start(opts?: { stateDir?: string }): Promise<void> {
  moduleState.stateDir = opts?.stateDir;
  moduleState.running = true;
  moduleState.startedAt = new Date();

  const db = openOpsDb(moduleState.stateDir);
  try {
    ensureTrafficTables(db);
  } finally {
    db.close();
  }
}

export async function stop(): Promise<void> {
  moduleState.running = false;
  moduleState.stateDir = undefined;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      recordingEnabled: isTrafficRecordingEnabled(),
    },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: { stateDir?: string },
): Promise<Response | null> {
  const stateDir = opts?.stateDir ?? moduleState.stateDir;
  const sub = pathname.replace(/^\/api\/traffic/, "") || "/";
  const method = req.method.toUpperCase();

  if ((method === "GET" || method === "HEAD") && (sub === "/summary" || sub === "/" || sub === "")) {
    const url = new URL(req.url);
    const rawDays = url.searchParams.get("days");
    const days = rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const summary = getTrafficSummary(days, { stateDir });
    return Response.json(summary, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if ((method === "GET" || method === "HEAD") && (sub === "/status" || sub === "/health")) {
    return Response.json(health(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
