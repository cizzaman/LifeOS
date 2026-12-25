/**
 * Usage Pulse module — read-only surface over Anthropic subscription + token/cost usage.
 *
 * Routes:
 *   GET /api/usage/summary            → { ts, subscription:{fiveHourPct,sevenDayPct}, monthUsedUsd,
 *                                          today, week, month, hasDaily }
 *   GET /api/usage/trend?range=daily|weekly|monthly → { range, points:[{label,totalTokens,costUsd,messages}] }
 *   GET /api/usage/models?window=30|all             → { window, models:[{model,messages,totalTokens,costUsd,pct}] }
 *   GET /api/usage/limits[?refresh=1] → { ts, providers:[{id,name,plan,updatedAt,stale,windows:[{label,pct,resetsAt,expired}]}] }
 *                                          (Claude + Codex subscription windows; read by the iPhone widget
 *                                           and the continuous-tasks runner)
 *
 * SOURCES (all read-only, produced elsewhere):
 *   - MEMORY/OBSERVABILITY/anthropic-cost.jsonl  — live subscription 5h/7d % + admin cost_report monthly $ (CostTracker cron)
 *   - MEMORY/OBSERVABILITY/usage-daily.jsonl     — DURABLE per-day token/cost/model rollup (UsageAggregator nightly launchd)
 *   - MEMORY/STATE/usage-cache.json              — Claude 5h/7d utilization (UpdateCounts hook)
 *   - ~/.codex/sessions/YYYY/MM/DD/*.jsonl       — newest Codex `rate_limits` event (Codex CLI writes it per turn)
 *
 * The UpdateCounts hook only runs at SessionEnd, so long-lived sessions can leave the Claude
 * figures hours old, also past a window reset. /limits therefore re-runs the hook handler
 * (hooks/handlers/UpdateCounts.ts) in a subprocess when the cache is older than
 * USAGE_STALE_MS, missing, or holds a window whose resetsAt has passed; `?refresh=1` lowers
 * the age limit to FORCED_STALE_MS. Attempts are throttled because the OAuth usage endpoint
 * rate-limits hard. A window past its resetsAt is reported with `pct: null, expired: true`, and
 * a provider whose figures are older than USAGE_STALE_MS (or undated) has `stale: true`.
 *
 * The handler records each attempt in MEMORY/STATE/usage-refresh.json; when the latest attempt
 * failed after the cache was written, Claude gets `refreshError: { at, status, reason }` (HTTP
 * status and a fixed reason, no secret). The handler only reads the OAuth access token and never
 * renews it: Claude Code does that while a session runs. When no session has used the default
 * config dir for the token's lifetime (8 h), every refresh fails with "access token expired"
 * until one does, and the figures stay stale.
 *
 * A refresh is an outgoing call plus a file write, also on a GET in read-only mode. pulse.ts keeps
 * /api/usage/limits out of the slow-request log, since it may wait up to 6 s on purpose.
 *
 * No secret is read or emitted here — only the already-computed aggregates. The OAuth token is
 * read by the hook handler in its own process, which gets only PATH, HOME and LIFEOS_DIR.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MODULE_NAME = "usage";
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const OBS_DIR = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "OBSERVABILITY");
const ANTHROPIC_COST = join(OBS_DIR, "anthropic-cost.jsonl");
const USAGE_DAILY = join(OBS_DIR, "usage-daily.jsonl");
const CLAUDE_USAGE_CACHE = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "STATE", "usage-cache.json");
const CODEX_SESSIONS = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
const state = { running: false };

interface ModelAgg { messages: number; totalTokens: number; costUsd: number }
interface DayAgg {
  date: string; messages: number; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number;
  costUsd: number; models: Record<string, ModelAgg>;
}

// ── Source readers ───────────────────────────────────────────────────────────

/** Last non-empty JSON line of a jsonl file, or null. */
function lastLine<T = any>(path: string): T | null {
  try {
    const lines = readFileSync(path, "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) return JSON.parse(lines[i]) as T;
    }
  } catch { /* ignore */ }
  return null;
}

function readDaily(): DayAgg[] {
  if (!existsSync(USAGE_DAILY)) return [];
  const out: DayAgg[] = [];
  for (const line of readFileSync(USAGE_DAILY, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ── Aggregation helpers ──────────────────────────────────────────────────────

interface Totals { totalTokens: number; costUsd: number; messages: number }
const ZERO: Totals = { totalTokens: 0, costUsd: 0, messages: 0 };
function sumDays(days: DayAgg[]): Totals {
  return days.reduce<Totals>((s, d) => ({
    totalTokens: s.totalTokens + (d.totalTokens || 0),
    costUsd: s.costUsd + (d.costUsd || 0),
    messages: s.messages + (d.messages || 0),
  }), { ...ZERO });
}
function round2(t: Totals): Totals { return { ...t, costUsd: Math.round(t.costUsd * 100) / 100 }; }

/** ISO date string N days before today (UTC). */
function daysAgo(n: number): string {
  const ms = Date.now() - n * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}
function isoWeek(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  const day = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d.getTime() - firstThu.getTime()) / 86_400_000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function buildSummary() {
  const cost = lastLine<any>(ANTHROPIC_COST);
  const days = readDaily();
  const today = daysAgo(0);
  const weekCut = daysAgo(7);
  const monthCut = daysAgo(30);
  return {
    ts: cost?.ts ?? null,
    subscription: {
      fiveHourPct: cost?.subscription?.five_hour_pct ?? null,
      sevenDayPct: cost?.subscription?.seven_day_pct ?? null,
    },
    monthUsedUsd: cost?.api_spend?.month_used_usd ?? null,
    monthUsedSource: cost?.api_spend?.source ?? null,
    today: round2(sumDays(days.filter((d) => d.date === today))),
    week: round2(sumDays(days.filter((d) => d.date >= weekCut))),
    month: round2(sumDays(days.filter((d) => d.date >= monthCut))),
    hasDaily: days.length > 0,
    daysTracked: days.length,
  };
}

function buildTrend(range: string) {
  const days = readDaily();
  if (range === "monthly") {
    const buckets = new Map<string, Totals>();
    for (const d of days) {
      const k = d.date.slice(0, 7); // YYYY-MM
      const b = buckets.get(k) ?? { ...ZERO };
      b.totalTokens += d.totalTokens || 0; b.costUsd += d.costUsd || 0; b.messages += d.messages || 0;
      buckets.set(k, b);
    }
    const points = [...buckets.entries()].sort().slice(-12).map(([label, t]) => ({ label, ...round2(t) }));
    return { range, points };
  }
  if (range === "weekly") {
    const buckets = new Map<string, Totals>();
    for (const d of days) {
      const k = isoWeek(d.date);
      const b = buckets.get(k) ?? { ...ZERO };
      b.totalTokens += d.totalTokens || 0; b.costUsd += d.costUsd || 0; b.messages += d.messages || 0;
      buckets.set(k, b);
    }
    const points = [...buckets.entries()].sort().slice(-12).map(([label, t]) => ({ label, ...round2(t) }));
    return { range, points };
  }
  // daily — last 30 days present in the store
  const points = days.slice(-30).map((d) => ({
    label: d.date,
    totalTokens: d.totalTokens || 0,
    costUsd: Math.round((d.costUsd || 0) * 100) / 100,
    messages: d.messages || 0,
  }));
  return { range: "daily", points };
}

function buildModels(windowArg: string) {
  const days = readDaily();
  const scoped = windowArg === "all" ? days : days.filter((d) => d.date >= daysAgo(30));
  const agg = new Map<string, ModelAgg>();
  for (const d of scoped) {
    for (const [model, m] of Object.entries(d.models || {})) {
      const cur = agg.get(model) ?? { messages: 0, totalTokens: 0, costUsd: 0 };
      cur.messages += m.messages || 0;
      cur.totalTokens += m.totalTokens || 0;
      cur.costUsd += m.costUsd || 0;
      agg.set(model, cur);
    }
  }
  const totalMsgs = [...agg.values()].reduce((s, m) => s + m.messages, 0) || 1;
  const models = [...agg.entries()]
    .map(([model, m]) => ({
      model,
      messages: m.messages,
      totalTokens: m.totalTokens,
      costUsd: Math.round(m.costUsd * 100) / 100,
      pct: Math.round((m.messages / totalMsgs) * 1000) / 10,
    }))
    .sort((a, b) => b.messages - a.messages);
  return { window: windowArg === "all" ? "all" : "30d", models };
}

// ── Subscription limits (Claude + Codex) ─────────────────────────────────────

interface LimitWindow { label: string; pct: number | null; resetsAt: string | null; expired: boolean }
interface RefreshError { at: string; status: number | null; reason: string | null }
interface ProviderLimits {
  id: string; name: string; plan: string | null; updatedAt: string | null; stale: boolean;
  /** Latest refresh attempt failed after the figures were written (Claude only). */
  refreshError?: RefreshError | null;
  windows: LimitWindow[];
}

/** Claude figures older than this are refreshed on the next /limits request; also the `stale` limit. */
export const USAGE_STALE_MS = 10 * 60_000;
/** Age limit when the caller asks for fresh data with `?refresh=1`. */
export const FORCED_STALE_MS = 60_000;
/** Minimum gap between refresh attempts (the OAuth usage endpoint answers 429 quickly). */
export const REFRESH_MIN_GAP_MS = 5 * 60_000;
export const FORCED_REFRESH_MIN_GAP_MS = 60_000;
/**
 * How long a /limits request waits for a refresh before answering with what it has; the refresh
 * keeps running and the next request sees its result. Short for the widget and mobile summary
 * (1.5 s source budget), longer when the caller asked for fresh data.
 */
const REFRESH_WAIT_MS = 1_000;
const FORCED_REFRESH_WAIT_MS = 6_000;
/** Hard stop for the refresh subprocess. */
const REFRESH_KILL_MS = 15_000;

type UsageRefresher = () => Promise<void>;
const refreshState: { lastAttemptMs: number; inflight: Promise<void> | null } = { lastAttemptMs: 0, inflight: null };

export function resetUsageRefreshForTest(): void {
  refreshState.lastAttemptMs = 0;
  refreshState.inflight = null;
}

function windowLabel(minutes: number | null | undefined): string {
  if (!minutes) return "?";
  if (minutes % 10080 === 0) return `${minutes / 10080 * 7}d`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return `${Math.round(minutes / 60)}t`;
}

function isPast(iso: string | null, nowMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= nowMs;
}

function isStale(updatedAt: string | null, nowMs: number, maxAgeMs: number): boolean {
  const ms = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  return !Number.isFinite(ms) || nowMs - ms > maxAgeMs;
}

/** A window past its reset no longer describes current usage: the figure becomes unknown. */
function limitWindow(label: string, pct: unknown, resetsAt: string | null, nowMs: number): LimitWindow {
  const expired = isPast(resetsAt, nowMs);
  const value = typeof pct === "number" && Number.isFinite(pct) ? pct : null;
  return { label, pct: expired ? null : value, resetsAt, expired };
}

/** The handler's last failed attempt, if it came after the cache was written; never holds a secret. */
function readRefreshError(cachePath: string, cacheMtimeMs: number): RefreshError | null {
  try {
    const s = JSON.parse(readFileSync(join(dirname(cachePath), "usage-refresh.json"), "utf8"));
    const atMs = typeof s?.at === "string" ? Date.parse(s.at) : Number.NaN;
    if (s?.ok !== false || !Number.isFinite(atMs) || atMs < cacheMtimeMs) return null;
    return {
      at: s.at,
      status: typeof s.status === "number" ? s.status : null,
      reason: typeof s.reason === "string" ? s.reason.slice(0, 120) : null,
    };
  } catch { return null; }
}

function claudeLimits(cachePath: string, nowMs: number): ProviderLimits | null {
  try {
    const d = JSON.parse(readFileSync(cachePath, "utf8"));
    const mtime = statSync(cachePath).mtime;
    const updatedAt = mtime.toISOString();
    const win = (label: string, w: any) => limitWindow(label, w?.utilization, w?.resets_at ?? null, nowMs);
    return {
      id: "claude", name: "Claude", plan: null, updatedAt,
      stale: isStale(updatedAt, nowMs, USAGE_STALE_MS),
      refreshError: readRefreshError(cachePath, mtime.getTime()),
      windows: [win("5t", d.five_hour), win("7d", d.seven_day)],
    };
  } catch { return null; }
}

function claudeNeedsRefresh(claude: ProviderLimits | null, nowMs: number, force: boolean): boolean {
  if (!claude) return true;
  if (claude.windows.some((w) => w.expired)) return true;
  return isStale(claude.updatedAt, nowMs, force ? FORCED_STALE_MS : USAGE_STALE_MS);
}

/** Runs the refresher unless one ran too recently, then waits a bounded time. True when it ran or was running. */
async function refreshClaudeUsage(refresher: UsageRefresher, nowMs: number, force: boolean): Promise<boolean> {
  if (!refreshState.inflight) {
    const gap = force ? FORCED_REFRESH_MIN_GAP_MS : REFRESH_MIN_GAP_MS;
    if (refreshState.lastAttemptMs && nowMs - refreshState.lastAttemptMs < gap) return false;
    refreshState.lastAttemptMs = nowMs;
    const run: Promise<void> = Promise.resolve()
      .then(refresher)
      .catch(() => { /* the cache keeps its old figures */ })
      .then(() => { if (refreshState.inflight === run) refreshState.inflight = null; });
    refreshState.inflight = run;
  }
  const pending = refreshState.inflight ?? Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, force ? FORCED_REFRESH_WAIT_MS : REFRESH_WAIT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return true;
}

/**
 * Re-runs the UpdateCounts hook handler, the one writer of usage-cache.json. Off under `bun test`.
 * The handler gets a minimal environment: no Pulse secrets, no admin cost call, and nothing
 * (such as CLAUDE_PLUGIN_ROOT) that would make it write elsewhere than LIFEOS_DIR.
 */
function defaultRefresher(): UsageRefresher | null {
  if (process.env.NODE_ENV === "test") return null;
  const script = join(CLAUDE_DIR, "hooks", "handlers", "UpdateCounts.ts");
  if (!existsSync(script)) return null;
  return async () => {
    const proc = Bun.spawn([process.execPath, script], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? homedir(),
        LIFEOS_DIR: join(CLAUDE_DIR, "LIFEOS"),
      },
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    const timer = setTimeout(() => proc.kill(), REFRESH_KILL_MS);
    try { await proc.exited; } finally { clearTimeout(timer); }
  };
}

/** Newest Codex session file: walk the YYYY/MM/DD tree from the end, newest mtime in the last few days. */
function newestCodexSession(sessionsDir: string): string | null {
  const desc = (dir: string) => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };
  const days: string[] = [];
  for (const y of desc(sessionsDir)) for (const m of desc(join(sessionsDir, y))) for (const d of desc(join(sessionsDir, y, m))) {
    days.push(join(sessionsDir, y, m, d));
    if (days.length >= 7) break;
  }
  let best: string | null = null; let bestMs = 0;
  for (const dir of days) for (const f of desc(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const p = join(dir, f);
    const ms = statSync(p).mtimeMs;
    if (ms > bestMs) { best = p; bestMs = ms; }
  }
  return best;
}

/** Last `rate_limits` payload in the tail of a session file. */
function lastCodexRateLimits(path: string): { rl: any; ts: string | null } | null {
  const size = statSync(path).size;
  const len = Math.min(size, 512 * 1024);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  const lines = buf.toString("utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    try {
      const e = JSON.parse(lines[i]);
      const rl = e?.payload?.rate_limits;
      if (rl) return { rl, ts: e.timestamp ?? null };
    } catch { /* partial first line */ }
  }
  return null;
}

function codexLimits(sessionsDir: string, nowMs: number): ProviderLimits | null {
  try {
    const path = newestCodexSession(sessionsDir);
    const found = path && lastCodexRateLimits(path);
    if (!found) return null;
    const { rl, ts } = found;
    const windows = [rl.primary, rl.secondary].filter(Boolean)
      .sort((a: any, b: any) => (a.window_minutes ?? 0) - (b.window_minutes ?? 0))
      .map((w: any): LimitWindow => limitWindow(
        windowLabel(w.window_minutes),
        w.used_percent,
        w.resets_at ? new Date(w.resets_at * 1000).toISOString() : null,
        nowMs,
      ));
    return {
      id: "codex", name: "Codex", plan: rl.plan_type ?? null, updatedAt: ts,
      stale: isStale(ts, nowMs, USAGE_STALE_MS), windows,
    };
  } catch { return null; }
}

export interface LimitsOptions {
  nowMs?: number;
  /** `?refresh=1`: refresh Claude figures older than FORCED_STALE_MS. */
  forceRefresh?: boolean;
  cachePath?: string;
  codexSessionsDir?: string;
  /** null disables refreshing; undefined uses the UpdateCounts subprocess. */
  refresher?: UsageRefresher | null;
}

export async function buildLimits(opts: LimitsOptions = {}) {
  const clock = () => opts.nowMs ?? Date.now();
  const cachePath = opts.cachePath ?? CLAUDE_USAGE_CACHE;
  const force = Boolean(opts.forceRefresh);
  const refresher = opts.refresher === undefined ? defaultRefresher() : opts.refresher;
  let claude = claudeLimits(cachePath, clock());
  if (refresher && claudeNeedsRefresh(claude, clock(), force)) {
    if (await refreshClaudeUsage(refresher, clock(), force)) claude = claudeLimits(cachePath, clock());
  }
  const codex = codexLimits(opts.codexSessionsDir ?? CODEX_SESSIONS, clock());
  return { ts: new Date(clock()).toISOString(), providers: [claude, codex].filter(Boolean) };
}

// ── Module contract ──────────────────────────────────────────────────────────

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}
export async function stop(): Promise<void> {
  state.running = false;
}
export function health(): { status: string; details?: Record<string, unknown> } {
  return { status: state.running ? "healthy" : "stopped", details: { hasDaily: existsSync(USAGE_DAILY) } };
}
export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  const url = new URL(req.url);
  const sub = pathname.replace(/^\/api\/usage/, "") || "/";
  try {
    if (sub === "/" || sub === "/summary") return Response.json(buildSummary());
    if (sub === "/trend") return Response.json(buildTrend(url.searchParams.get("range") || "daily"));
    if (sub === "/limits") return Response.json(await buildLimits({ forceRefresh: url.searchParams.get("refresh") === "1" }));
    if (sub === "/models") return Response.json(buildModels(url.searchParams.get("window") || "30"));
    if (sub === "/status" || sub === "/health") return Response.json(health());
  } catch (err) {
    return Response.json({ error: String(err) }, { status: 500 });
  }
  return null;
}
