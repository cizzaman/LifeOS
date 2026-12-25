/**
 * Compact Mobile / Widget Aggregation API (`GET /api/mobile/summary`, `F-150`).
 *
 * Fail-soft aggregation across local Pulse subsystems — each sub-source runs in
 * its own isolated `try/catch` with a strict 1.5s timeout budget so a single slow
 * or failing source degrades gracefully without crashing the widget payload.
 *
 * Supports dependency injection via `configureMobileSummary(providers)` so `pulse.ts`
 * wires live modules and unit tests run 100% hermetically without host files.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfigToml, USER_CRON_PATH } from "../lib";
import { isLoopbackHostHeader } from "../lib/host-guard";
import { MODULE_DEFAULTS, resolveModules } from "../lib/modules";
import { isReadOnly } from "../lib/read-only";
import { errorResponse } from "../lib/security-headers";
import { tailnetDenial } from "../lib/tailnet-guard";
import { openWishesDb } from "../lib/wishes-db";
import { listApprovals } from "./approvals";
import { queryJobRuns } from "./jobs";
import { getNotificationsStatus } from "./notifications";
import { buildFreshnessSummary } from "./search";
import { getSecurityOverview } from "./security-monitor";
import { handleRequest as handleUsageRequest } from "./usage";

const MODULE_NAME = "mobile-summary";
export const DEFAULT_SOURCE_TIMEOUT_MS = 1_500;
const DEFAULT_PULSE_DIR = join(homedir(), ".claude", "LIFEOS", "PULSE");

export interface MobileUsageWindow {
  label: string;
  pct: number | null;
  resetsAt: string | null;
}

export interface MobileUsageProvider {
  id: string;
  name: string;
  plan: string | null;
  windows: MobileUsageWindow[];
}

export interface MobileUsageSummary {
  fiveHourPct: number | null;
  sevenDayPct: number | null;
  providers: MobileUsageProvider[];
  updatedAt: string | null;
}

export interface MobileSummaryCounts {
  openWishes: number | null;
  pendingApprovals: number | null;
  unreadNotifications: number | null;
  failingJobs: number | null;
}

export interface MobileSummaryFreshness {
  ok: boolean;
  staleCount: number | null;
  updatedAt: string | null;
}

export interface MobileSummarySecurity {
  denied24h: number | null;
  rateLimited24h: number | null;
  backupAgeHours: number | null;
}

export interface MobileSummaryResponse {
  status: "ok" | "degraded";
  updatedAt: string;
  readOnly: boolean;
  activeModulesCount: number;
  usage: MobileUsageSummary;
  counts: MobileSummaryCounts;
  freshness: MobileSummaryFreshness;
  security: MobileSummarySecurity;
  degradedSources: string[];
}

export interface MobileSummaryProviders {
  stateDir?: string;
  backupDir?: string;
  daemonDir?: string;
  userTomlPath?: string;
  /** Per-source timeout budget in milliseconds (default 1500ms). */
  timeoutMs?: number;
  /** Port for host-guard checks (default 31337). */
  port?: number;
  enabledModules?: () => Record<string, boolean> | Promise<Record<string, boolean>>;
  isReadOnly?: () => boolean;
  usage?: () => MobileUsageSummary | null | Promise<MobileUsageSummary | null>;
  openWishes?: () => number | Promise<number>;
  pendingApprovals?: () => number | Promise<number>;
  unreadNotifications?: () => number | Promise<number>;
  failingJobs?: () => number | Promise<number>;
  freshness?: () => MobileSummaryFreshness | Promise<MobileSummaryFreshness>;
  security?: () => MobileSummarySecurity | Promise<MobileSummarySecurity>;
  now?: () => Date;
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  providers: MobileSummaryProviders;
} = {
  running: false,
  startedAt: null,
  providers: {},
};

export function configureMobileSummary(providers: MobileSummaryProviders): void {
  moduleState.providers = { ...providers };
}

export function resetMobileSummaryForTest(): void {
  moduleState.providers = {};
  moduleState.running = false;
  moduleState.startedAt = null;
}

export async function start(providers?: MobileSummaryProviders): Promise<void> {
  if (providers) configureMobileSummary(providers);
  moduleState.running = true;
  moduleState.startedAt = new Date();
}

export async function stop(): Promise<void> {
  moduleState.running = false;
}

export function health(): { status: "healthy" | "stopped"; details: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      startedAt: moduleState.startedAt?.toISOString() ?? null,
    },
  };
}

// ── Timeout & Fail-Soft Isolation ────────────────────────────────────────────

async function runWithBudget<T>(
  sourceKey: string,
  fn: () => T | Promise<T>,
  timeoutMs: number,
  degradedSources: string[],
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clampedTimeout = Math.max(25, Math.floor(timeoutMs));

  try {
    const task = Promise.resolve().then(() => fn());
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Source '${sourceKey}' exceeded ${clampedTimeout}ms budget`));
      }, clampedTimeout);
    });
    return await Promise.race([task, timeoutPromise]);
  } catch {
    degradedSources.push(sourceKey);
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ── Default Production Collectors ────────────────────────────────────────────

function defaultEnabledModules(opts: MobileSummaryProviders): Record<string, boolean> {
  const daemonDir = opts.daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;
  const userTomlPath = opts.userTomlPath ?? USER_CRON_PATH;
  const systemPath = join(daemonDir, "PULSE.toml");

  let systemParsed: Record<string, unknown> = {};
  if (existsSync(systemPath)) {
    try {
      systemParsed = parseConfigToml(readFileSync(systemPath, "utf-8"));
    } catch {
      systemParsed = {};
    }
  }

  let userParsed: Record<string, unknown> | undefined;
  if (existsSync(userTomlPath)) {
    try {
      userParsed = parseConfigToml(readFileSync(userTomlPath, "utf-8"));
    } catch {
      userParsed = undefined;
    }
  }

  return resolveModules(systemParsed, userParsed);
}

function clampPct(val: unknown): number | null {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val)));
}

/**
 * Headline 5h / 7d figures: the first window with a matching label wins (the primary provider,
 * Claude, comes first), also when its pct is null. A Claude window past its reset is unknown
 * until new figures arrive, and another provider's window must not stand in for it.
 */
export function headlineUsage(providers: MobileUsageProvider[]): { fiveHourPct: number | null; sevenDayPct: number | null } {
  let fiveHour: { pct: number | null } | null = null;
  let sevenDay: { pct: number | null } | null = null;
  for (const p of providers) {
    for (const w of p.windows) {
      const lbl = w.label.toLowerCase();
      if (!fiveHour && (lbl.includes("5t") || lbl.includes("5h"))) fiveHour = w;
      if (!sevenDay && (lbl.includes("7d") || lbl.includes("uke") || lbl.includes("week"))) sevenDay = w;
    }
  }
  return { fiveHourPct: fiveHour?.pct ?? null, sevenDayPct: sevenDay?.pct ?? null };
}

async function defaultUsageCollector(): Promise<MobileUsageSummary> {
  const res = await handleUsageRequest(
    new Request("http://127.0.0.1/api/usage/limits"),
    "/api/usage/limits",
  );
  if (!res || !res.ok) {
    return { fiveHourPct: null, sevenDayPct: null, providers: [], updatedAt: null };
  }
  const data = (await res.json()) as {
    ts?: string | null;
    providers?: Array<{
      id?: string;
      name?: string;
      plan?: string | null;
      updatedAt?: string | null;
      windows?: Array<{ label?: string; pct?: number | null; resetsAt?: string | null }>;
    }>;
  };

  const providers: MobileUsageProvider[] = (Array.isArray(data.providers) ? data.providers : []).map(
    (p) => ({
      id: String(p.id ?? "unknown"),
      name: String(p.name ?? p.id ?? "Unknown"),
      plan: typeof p.plan === "string" ? p.plan : null,
      windows: (Array.isArray(p.windows) ? p.windows : []).map((w) => ({
        label: String(w.label ?? ""),
        pct: clampPct(w.pct),
        resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
      })),
    }),
  );

  const { fiveHourPct, sevenDayPct } = headlineUsage(providers);

  return {
    fiveHourPct,
    sevenDayPct,
    providers,
    updatedAt: typeof data.ts === "string" ? data.ts : null,
  };
}

function defaultOpenWishesCount(stateDir?: string): number {
  const db = openWishesDb({ stateDir });
  try {
    const row = db
      .query(
        "SELECT COUNT(*) AS c FROM wishes WHERE status IN ('new', 'needs_answer', 'in_progress')",
      )
      .get() as { c: number } | null;
    return Number(row?.c ?? 0);
  } finally {
    db.close();
  }
}

function defaultPendingApprovalsCount(stateDir?: string): number {
  return listApprovals({ status: "pending", limit: 200 }, { stateDir }).length;
}

function defaultUnreadNotificationsCount(stateDir?: string): number {
  return getNotificationsStatus({ stateDir }).unreadCount;
}

function defaultFailingJobsCount(stateDir?: string): number {
  const runs = queryJobRuns({ days: 1, limit: 200, stateDir });
  const latestByJob = new Map<string, string>();
  for (const r of runs) {
    if (!latestByJob.has(r.job_name)) {
      latestByJob.set(r.job_name, r.status);
    }
  }
  let failing = 0;
  for (const status of latestByJob.values()) {
    if (status === "error" || status === "timeout") failing += 1;
  }
  return failing;
}

function defaultFreshnessCollector(): MobileSummaryFreshness {
  const summary = buildFreshnessSummary();
  return {
    ok: Boolean(summary.pulseOk && summary.stale_count === 0),
    staleCount: Number.isFinite(summary.stale_count) ? summary.stale_count : 0,
    updatedAt: summary.updatedAt ?? null,
  };
}

async function defaultSecurityCollector(
  opts: MobileSummaryProviders,
): Promise<MobileSummarySecurity> {
  const overview = await getSecurityOverview(1, {
    stateDir: opts.stateDir,
    backupDir: opts.backupDir,
  });
  return {
    denied24h:
      (overview.signals.totals.denied_host ?? 0) + (overview.signals.totals.denied_tailnet ?? 0),
    rateLimited24h: overview.signals.totals.rate_limited ?? 0,
    backupAgeHours: overview.backup.ageHours,
  };
}

// ── Public Aggregation Builder ───────────────────────────────────────────────

export async function buildMobileSummary(
  overrideProviders?: MobileSummaryProviders,
  opts?: { observer?: boolean },
): Promise<MobileSummaryResponse> {
  const p: MobileSummaryProviders = { ...moduleState.providers, ...(overrideProviders ?? {}) };
  const timeoutMs = p.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
  const now = p.now ? p.now() : new Date();
  const updatedAt = now.toISOString();
  const readOnly = p.isReadOnly ? Boolean(p.isReadOnly()) : isReadOnly();
  const observer = Boolean(opts?.observer);
  const degradedSources: string[] = [];

  const [
    modulesMap,
    usageRes,
    openWishesRes,
    pendingApprovalsRes,
    unreadNotificationsRes,
    failingJobsRes,
    freshnessRes,
    securityRes,
  ] = await Promise.all([
    runWithBudget(
      "modules",
      () => (p.enabledModules ? p.enabledModules() : defaultEnabledModules(p)),
      timeoutMs,
      degradedSources,
    ),
    runWithBudget(
      "usage",
      () => (p.usage ? p.usage() : defaultUsageCollector()),
      timeoutMs,
      degradedSources,
    ),
    observer
      ? Promise.resolve(0)
      : runWithBudget(
          "wishes",
          () => (p.openWishes ? p.openWishes() : defaultOpenWishesCount(p.stateDir)),
          timeoutMs,
          degradedSources,
        ),
    runWithBudget(
      "approvals",
      () =>
        p.pendingApprovals ? p.pendingApprovals() : defaultPendingApprovalsCount(p.stateDir),
      timeoutMs,
      degradedSources,
    ),
    observer
      ? Promise.resolve(0)
      : runWithBudget(
          "notifications",
          () =>
            p.unreadNotifications
              ? p.unreadNotifications()
              : defaultUnreadNotificationsCount(p.stateDir),
          timeoutMs,
          degradedSources,
        ),
    runWithBudget(
      "jobs",
      () => (p.failingJobs ? p.failingJobs() : defaultFailingJobsCount(p.stateDir)),
      timeoutMs,
      degradedSources,
    ),
    runWithBudget(
      "freshness",
      () => (p.freshness ? p.freshness() : defaultFreshnessCollector()),
      timeoutMs,
      degradedSources,
    ),
    runWithBudget(
      "security",
      () => (p.security ? p.security() : defaultSecurityCollector(p)),
      timeoutMs,
      degradedSources,
    ),
  ]);

  const resolvedModules = modulesMap ?? MODULE_DEFAULTS;
  const activeModulesCount = Object.values(resolvedModules).filter((v) => v === true).length;

  const usage: MobileUsageSummary = usageRes
    ? {
        fiveHourPct: clampPct(usageRes.fiveHourPct),
        sevenDayPct: clampPct(usageRes.sevenDayPct),
        providers: Array.isArray(usageRes.providers) ? usageRes.providers : [],
        updatedAt: usageRes.updatedAt ?? null,
      }
    : {
        fiveHourPct: null,
        sevenDayPct: null,
        providers: [],
        updatedAt: null,
      };

  const counts: MobileSummaryCounts = {
    openWishes: typeof openWishesRes === "number" ? Math.max(0, Math.floor(openWishesRes)) : null,
    pendingApprovals:
      typeof pendingApprovalsRes === "number" ? Math.max(0, Math.floor(pendingApprovalsRes)) : null,
    unreadNotifications:
      typeof unreadNotificationsRes === "number"
        ? Math.max(0, Math.floor(unreadNotificationsRes))
        : null,
    failingJobs:
      typeof failingJobsRes === "number" ? Math.max(0, Math.floor(failingJobsRes)) : null,
  };

  const freshness: MobileSummaryFreshness = freshnessRes
    ? {
        ok: Boolean(freshnessRes.ok),
        staleCount:
          typeof freshnessRes.staleCount === "number"
            ? Math.max(0, Math.floor(freshnessRes.staleCount))
            : null,
        updatedAt: freshnessRes.updatedAt ?? null,
      }
    : {
        ok: false,
        staleCount: null,
        updatedAt: null,
      };

  const security: MobileSummarySecurity = securityRes
    ? {
        denied24h:
          typeof securityRes.denied24h === "number"
            ? Math.max(0, Math.floor(securityRes.denied24h))
            : null,
        rateLimited24h:
          typeof securityRes.rateLimited24h === "number"
            ? Math.max(0, Math.floor(securityRes.rateLimited24h))
            : null,
        backupAgeHours:
          typeof securityRes.backupAgeHours === "number" &&
          Number.isFinite(securityRes.backupAgeHours)
            ? Math.round(securityRes.backupAgeHours * 10) / 10
            : null,
      }
    : {
        denied24h: null,
        rateLimited24h: null,
        backupAgeHours: null,
      };

  return {
    status: degradedSources.length > 0 ? "degraded" : "ok",
    updatedAt,
    readOnly,
    activeModulesCount,
    usage,
    counts,
    freshness,
    security,
    degradedSources: [...degradedSources].sort(),
  };
}

// ── HTTP Handler ─────────────────────────────────────────────────────────────

function isObserverRequest(req: Request): boolean {
  const h1 = (req.headers.get("x-lifeos-observer") ?? "").trim().toLowerCase();
  const h2 = (req.headers.get("x-observer-mode") ?? "").trim().toLowerCase();
  return h1 === "1" || h1 === "true" || h1 === "on" || h2 === "1" || h2 === "true" || h2 === "on";
}

export async function handleRequest(
  req: Request,
  pathname: string,
  overrideProviders?: MobileSummaryProviders,
): Promise<Response | null> {
  const cleanPath = pathname.replace(/\/+$/, "") || "/";
  if (cleanPath !== "/api/mobile/summary") {
    return null;
  }

  const p = { ...moduleState.providers, ...(overrideProviders ?? {}) };
  const port = p.port ?? (Number(process.env.LIFEOS_PULSE_PORT) || 31337);
  const bindAll = (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1";

  if (!bindAll && !isLoopbackHostHeader(req.headers.get("host"), port)) {
    return errorResponse(403, "host_denied", "Forbidden host header");
  }

  const denial = tailnetDenial(req.headers);
  if (denial) {
    return errorResponse(403, "forbidden", denial);
  }

  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    const res = errorResponse(405, "method_not_allowed", "Only GET and HEAD are allowed on /api/mobile/summary.");
    const headers = new Headers(res.headers);
    headers.set("Allow", "GET, HEAD");
    return new Response(res.body, { status: 405, headers });
  }

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };

  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const payload = await buildMobileSummary(p, { observer: isObserverRequest(req) });
  return Response.json(payload, { status: 200, headers });
}
