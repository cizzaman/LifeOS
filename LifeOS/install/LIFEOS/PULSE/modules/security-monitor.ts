/**
 * Security Monitor module (`security_signals` in `ops.sqlite`).
 *
 * Exposes a consistent 3-state operational posture ("ok" | "not-configured" | "unreachable")
 * across four checks:
 *   1. Hourly-aggregated security signals (`denied_host`, `denied_tailnet`, `rate_limited`,
 *      `server_error`, `probe_path`, `large_response`) with 90d retention. `denied_host` also counts
 *      what other web pages tried (lib/origin-guard.ts); the ops event says which page.
 *   2. Dependency audit status (cached local `bun audit` + lockfile mtime, refreshable via
 *      `POST /api/security/audit`).
 *   3. Local backup age (latest `manifest.json` in `LIFEOS_BACKUP_DIR` or `~/.cache/lifeos-backups`).
 *   4. Optional TLS certificate expiry (only when `LIFEOS_TLS_CHECK_HOST` is set; warns at < 21d).
 */

import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { openOpsDb } from "../lib/ops-events";
import { isReadOnly } from "../lib/read-only";
import { errorResponse } from "../lib/security-headers";

const MODULE_NAME = "security-monitor";
export const SECURITY_SIGNAL_RETENTION_DAYS = 90;
export const TLS_WARNING_DAYS = 21;
export const BACKUP_WARNING_HOURS = 48;

export type SecuritySignalKind =
  | "denied_host"
  | "denied_tailnet"
  | "rate_limited"
  | "server_error"
  | "probe_path"
  | "large_response";

export const SECURITY_SIGNAL_KINDS: readonly SecuritySignalKind[] = [
  "denied_host",
  "denied_tailnet",
  "rate_limited",
  "server_error",
  "probe_path",
  "large_response",
] as const;

const VALID_KINDS = new Set<string>(SECURITY_SIGNAL_KINDS);

export type CheckStatus = "ok" | "not-configured" | "unreachable";

export interface DependencyAdvisory {
  package: string;
  severity: string;
  title: string;
  reference?: string;
}

export interface DependencyAuditResult {
  status: CheckStatus;
  warning: boolean;
  checkedAt: string | null;
  lockfilePath: string | null;
  lockfileMtime: string | null;
  lockfileChangedSinceAudit: boolean;
  advisoriesCount: number;
  advisories: DependencyAdvisory[];
  reason?: string;
}

export interface BackupCheckResult {
  status: CheckStatus;
  warning: boolean;
  warningReason: string | null;
  backupDir: string;
  latestAt: string | null;
  ageHours: number | null;
  filesCount: number | null;
}

export interface TlsCheckResult {
  status: CheckStatus;
  warning: boolean;
  expired: boolean;
  host: string | null;
  validTo: string | null;
  daysRemaining: number | null;
  issuer: string | null;
  reason?: string;
}

export interface SecurityOverviewResponse {
  days: number;
  generatedAt: string;
  signals: {
    status: CheckStatus;
    retentionDays: number;
    totalCount: number;
    totals: Record<SecuritySignalKind, number>;
    hourly: Array<{ hourBucket: string; kind: SecuritySignalKind; count: number }>;
    daily: Array<{ day: string; total: number; byKind: Record<SecuritySignalKind, number> }>;
  };
  dependencies: DependencyAuditResult;
  backup: BackupCheckResult;
  tls: TlsCheckResult;
}

export interface TlsProbeOutcome {
  ok: boolean;
  validTo?: Date;
  issuer?: string;
  reason?: string;
}

export interface AuditRunnerOutcome {
  status: CheckStatus;
  advisories: DependencyAdvisory[];
  reason?: string;
}

export interface SecurityMonitorOptions {
  stateDir?: string;
  backupDir?: string;
  lockfileDir?: string;
  tlsHost?: string | null;
  now?: Date;
  probeTls?: (host: string, port: number) => Promise<TlsProbeOutcome>;
  runAudit?: (lockfileDir: string) => Promise<AuditRunnerOutcome>;
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  opts: SecurityMonitorOptions;
} = {
  running: false,
  startedAt: null,
  opts: {},
};

const PROBE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)wp-(?:login|admin|content|includes)/i,
  /(?:^|\/)(?:phpmyadmin|pma|adminer)(?:\/|$)/i,
  /\.php(?:$|\?)/i,
  /\.(?:sql|bak|old|swp)$/i,
  /\/etc\/passwd/i,
];

export function isProbePath(pathname: string): boolean {
  const clean = pathname.split(/[?#]/, 1)[0] ?? "";
  return PROBE_PATH_PATTERNS.some((re) => re.test(clean));
}

export function ensureSecurityTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS security_signals (
      hour_bucket TEXT NOT NULL,
      kind TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (hour_bucket, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_security_signals_hour
      ON security_signals(hour_bucket DESC);

    CREATE TABLE IF NOT EXISTS security_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export function toHourBucket(date: Date = new Date()): string {
  return `${date.toISOString().slice(0, 13)}:00:00Z`;
}

/**
 * Increment an hourly-aggregated security counter. Fail-safe; never throws.
 */
export function recordSecuritySignal(
  kind: SecuritySignalKind,
  opts?: { count?: number; now?: Date; stateDir?: string },
): void {
  if (!VALID_KINDS.has(kind)) return;
  const delta = Math.max(1, Math.floor(opts?.count ?? 1));
  const bucket = toHourBucket(opts?.now ?? new Date());
  const stateDir = opts?.stateDir ?? moduleState.opts.stateDir;

  let db: Database | null = null;
  try {
    db = openOpsDb(stateDir);
    ensureSecurityTables(db);
    db.query(
      `INSERT INTO security_signals (hour_bucket, kind, count)
       VALUES (?, ?, ?)
       ON CONFLICT(hour_bucket, kind) DO UPDATE SET count = count + excluded.count`,
    ).run(bucket, kind, delta);
  } catch {
    // Never interrupt request handling
  } finally {
    db?.close();
  }
}

export function pruneSecuritySignals(
  maxAgeDays = SECURITY_SIGNAL_RETENTION_DAYS,
  stateDir?: string,
  now: Date = new Date(),
): number {
  const days = Math.max(1, Math.floor(maxAgeDays));
  const cutoff = toHourBucket(new Date(now.getTime() - days * 86_400_000));
  const db = openOpsDb(stateDir ?? moduleState.opts.stateDir);
  try {
    ensureSecurityTables(db);
    const res = db
      .query("DELETE FROM security_signals WHERE hour_bucket < ?")
      .run(cutoff);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

function emptyKindMap(): Record<SecuritySignalKind, number> {
  return {
    denied_host: 0,
    denied_tailnet: 0,
    rate_limited: 0,
    server_error: 0,
    probe_path: 0,
    large_response: 0,
  };
}

function resolveLockfile(lockfileDir?: string): { path: string | null; mtime: string | null } {
  const roots = [
    lockfileDir,
    process.env.LIFEOS_PULSE_DIR,
    join(homedir(), ".claude", "LIFEOS", "PULSE"),
    process.cwd(),
  ].filter((d): d is string => Boolean(d && d.trim()));

  const candidates = ["bun.lock", "bun.lockb", "package-lock.json", "package.json"];
  for (const root of roots) {
    for (const file of candidates) {
      const full = join(root, file);
      if (existsSync(full)) {
        try {
          const st = statSync(full);
          if (st.isFile()) {
            return { path: full, mtime: st.mtime.toISOString() };
          }
        } catch {
          // continue searching
        }
      }
    }
  }
  return { path: null, mtime: null };
}

function defaultRunAudit(lockfileDir: string): Promise<AuditRunnerOutcome> {
  if (process.env.NODE_ENV === "test") {
    return Promise.resolve({
      status: "not-configured",
      advisories: [],
      reason: "audit_disabled_in_test",
    });
  }

  const bunPath = Bun.which("bun") ?? join(homedir(), ".local", "bin", "bun");
  if (!existsSync(bunPath)) {
    return Promise.resolve({
      status: "unreachable",
      advisories: [],
      reason: "bun_not_found",
    });
  }

  try {
    const proc = Bun.spawnSync([bunPath, "audit", "--json"], {
      cwd: lockfileDir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const stdout = new TextDecoder("utf-8", { fatal: false }).decode(proc.stdout).trim();
    if (!stdout) {
      return Promise.resolve({
        status: proc.exitCode === 0 ? "ok" : "unreachable",
        advisories: [],
        reason: proc.exitCode === 0 ? undefined : "empty_audit_output",
      });
    }

    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const advisories: DependencyAdvisory[] = [];

    const rawAdvisories = parsed.advisories;
    if (rawAdvisories && typeof rawAdvisories === "object") {
      for (const [pkg, list] of Object.entries(rawAdvisories as Record<string, unknown>)) {
        const items = Array.isArray(list) ? list : [list];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, unknown>;
          advisories.push({
            package: String(obj.module_name ?? obj.package ?? pkg).slice(0, 100),
            severity: String(obj.severity ?? "unknown").toLowerCase().slice(0, 24),
            title: String(obj.title ?? "Dependency advisory").slice(0, 200),
            reference: typeof obj.cve === "string" ? obj.cve.slice(0, 64) : undefined,
          });
        }
      }
    }

    return Promise.resolve({
      status: "ok",
      advisories,
    });
  } catch {
    return Promise.resolve({
      status: "unreachable",
      advisories: [],
      reason: "audit_failed",
    });
  }
}

export async function runDependencyAudit(
  opts?: SecurityMonitorOptions,
): Promise<DependencyAuditResult> {
  const merged = { ...moduleState.opts, ...opts };
  const now = merged.now ?? new Date();
  const checkedAt = now.toISOString();
  const lockfile = resolveLockfile(merged.lockfileDir);

  if (!lockfile.path && !merged.runAudit) {
    return {
      status: "not-configured",
      warning: false,
      checkedAt,
      lockfilePath: null,
      lockfileMtime: null,
      lockfileChangedSinceAudit: false,
      advisoriesCount: 0,
      advisories: [],
      reason: "lockfile_missing",
    };
  }

  const targetDir = merged.lockfileDir ?? (lockfile.path ? join(lockfile.path, "..") : process.cwd());
  const runner = merged.runAudit ?? defaultRunAudit;
  const outcome = await runner(targetDir);

  const result: DependencyAuditResult = {
    status: outcome.status,
    warning: outcome.advisories.length > 0,
    checkedAt,
    lockfilePath: lockfile.path,
    lockfileMtime: lockfile.mtime,
    lockfileChangedSinceAudit: false,
    advisoriesCount: outcome.advisories.length,
    advisories: outcome.advisories,
    reason: outcome.reason,
  };

  const db = openOpsDb(merged.stateDir);
  try {
    ensureSecurityTables(db);
    db.query(
      `INSERT INTO security_state (key, value_json, updated_at)
       VALUES ('dependency_audit', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(result), checkedAt);
  } finally {
    db.close();
  }

  return result;
}

function getCachedDependencyAudit(
  db: Database,
  lockfileDir?: string,
): DependencyAuditResult {
  const lockfile = resolveLockfile(lockfileDir);
  const row = db
    .query("SELECT value_json FROM security_state WHERE key = 'dependency_audit'")
    .get() as { value_json: string } | null;

  if (!row) {
    return {
      status: "not-configured",
      warning: false,
      checkedAt: null,
      lockfilePath: lockfile.path,
      lockfileMtime: lockfile.mtime,
      lockfileChangedSinceAudit: false,
      advisoriesCount: 0,
      advisories: [],
      reason: "never_audited",
    };
  }

  try {
    const cached = JSON.parse(row.value_json) as DependencyAuditResult;
    const changed = Boolean(
      lockfile.mtime &&
        cached.lockfileMtime &&
        lockfile.mtime !== cached.lockfileMtime,
    );
    return {
      ...cached,
      lockfilePath: lockfile.path ?? cached.lockfilePath,
      lockfileMtime: lockfile.mtime ?? cached.lockfileMtime,
      lockfileChangedSinceAudit: changed,
      warning: Boolean(cached.warning || changed),
    };
  } catch {
    return {
      status: "unreachable",
      warning: true,
      checkedAt: null,
      lockfilePath: lockfile.path,
      lockfileMtime: lockfile.mtime,
      lockfileChangedSinceAudit: false,
      advisoriesCount: 0,
      advisories: [],
      reason: "corrupt_audit_cache",
    };
  }
}

export function checkBackupAge(
  opts?: { backupDir?: string; now?: Date },
): BackupCheckResult {
  const backupDir =
    opts?.backupDir?.trim() ||
    process.env.LIFEOS_BACKUP_DIR?.trim() ||
    join(homedir(), ".cache", "lifeos-backups");
  const now = opts?.now ?? new Date();

  if (!existsSync(backupDir)) {
    return {
      status: "not-configured",
      warning: true,
      warningReason: "Backup directory does not exist",
      backupDir,
      latestAt: null,
      ageHours: null,
      filesCount: null,
    };
  }

  const manifestPaths: string[] = [];
  const rootManifest = join(backupDir, "manifest.json");
  if (existsSync(rootManifest)) {
    manifestPaths.push(rootManifest);
  }

  try {
    for (const entry of readdirSync(backupDir)) {
      if (entry.startsWith(".")) continue;
      const candidate = join(backupDir, entry, "manifest.json");
      if (existsSync(candidate)) {
        manifestPaths.push(candidate);
      }
    }
  } catch {
    return {
      status: "unreachable",
      warning: true,
      warningReason: "Backup directory is unreadable",
      backupDir,
      latestAt: null,
      ageHours: null,
      filesCount: null,
    };
  }

  if (manifestPaths.length === 0) {
    return {
      status: "not-configured",
      warning: true,
      warningReason: "No backup manifest.json found",
      backupDir,
      latestAt: null,
      ageHours: null,
      filesCount: null,
    };
  }

  let newestMs = -1;
  let newestFiles: number | null = null;
  let unreadableCount = 0;

  for (const mPath of manifestPaths) {
    try {
      const raw = JSON.parse(readFileSync(mPath, "utf-8")) as {
        createdAt?: string;
        created_at?: string;
        timestamp?: string;
        files?: unknown[];
      };
      const tsStr = raw.createdAt ?? raw.created_at ?? raw.timestamp;
      let tsMs = tsStr ? Date.parse(tsStr) : Number.NaN;
      if (Number.isNaN(tsMs)) {
        tsMs = statSync(mPath).mtimeMs;
      }
      if (tsMs > newestMs) {
        newestMs = tsMs;
        newestFiles = Array.isArray(raw.files) ? raw.files.length : null;
      }
    } catch {
      unreadableCount += 1;
    }
  }

  if (newestMs < 0) {
    return {
      status: "unreachable",
      warning: true,
      warningReason:
        unreadableCount > 0 ? "Backup manifest could not be parsed" : "No valid backup manifest",
      backupDir,
      latestAt: null,
      ageHours: null,
      filesCount: null,
    };
  }

  const ageHours = Math.max(0, Math.round(((now.getTime() - newestMs) / 3_600_000) * 10) / 10);
  const stale = ageHours > BACKUP_WARNING_HOURS;

  return {
    status: "ok",
    warning: stale,
    warningReason: stale
      ? `Latest backup is ${ageHours}h old (threshold ${BACKUP_WARNING_HOURS}h)`
      : null,
    backupDir,
    latestAt: new Date(newestMs).toISOString(),
    ageHours,
    filesCount: newestFiles,
  };
}

function parseTlsHostAndPort(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    if (trimmed.includes("://")) {
      const u = new URL(trimmed);
      if (!u.hostname) return null;
      return { host: u.hostname, port: u.port ? Number(u.port) : 443 };
    }
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx > 0 && !trimmed.includes("]")) {
      const host = trimmed.slice(0, colonIdx);
      const port = Number(trimmed.slice(colonIdx + 1));
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        return { host, port };
      }
    }
    return { host: trimmed, port: 443 };
  } catch {
    return null;
  }
}

function defaultProbeTls(host: string, port: number): Promise<TlsProbeOutcome> {
  if (process.env.NODE_ENV === "test") {
    return Promise.resolve({ ok: false, reason: "tls_probe_disabled_in_test" });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: TlsProbeOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    try {
      const socket = tls.connect(
        {
          host,
          port,
          servername: host,
          rejectUnauthorized: false,
          timeout: 5_000,
        },
        () => {
          try {
            const cert = socket.getPeerCertificate();
            socket.end();
            if (!cert || !cert.valid_to) {
              finish({ ok: false, reason: "no_peer_certificate" });
              return;
            }
            const validTo = new Date(cert.valid_to);
            if (Number.isNaN(validTo.getTime())) {
              finish({ ok: false, reason: "invalid_cert_date" });
              return;
            }
            const issuer =
              typeof cert.issuer === "object" && cert.issuer
                ? String(cert.issuer.O ?? cert.issuer.CN ?? "").slice(0, 80)
                : undefined;
            finish({ ok: true, validTo, issuer });
          } catch {
            socket.destroy();
            finish({ ok: false, reason: "cert_read_failed" });
          }
        },
      );

      socket.on("timeout", () => {
        socket.destroy();
        finish({ ok: false, reason: "timeout" });
      });

      socket.on("error", () => {
        socket.destroy();
        finish({ ok: false, reason: "connect_failed" });
      });
    } catch {
      finish({ ok: false, reason: "connect_failed" });
    }
  });
}

export async function checkTlsExpiry(
  opts?: SecurityMonitorOptions,
): Promise<TlsCheckResult> {
  const rawHost =
    opts?.tlsHost !== undefined
      ? opts.tlsHost
      : process.env.LIFEOS_TLS_CHECK_HOST ?? null;

  if (!rawHost || !rawHost.trim()) {
    return {
      status: "not-configured",
      warning: false,
      expired: false,
      host: null,
      validTo: null,
      daysRemaining: null,
      issuer: null,
    };
  }

  const parsed = parseTlsHostAndPort(rawHost);
  if (!parsed) {
    return {
      status: "not-configured",
      warning: false,
      expired: false,
      host: null,
      validTo: null,
      daysRemaining: null,
      issuer: null,
      reason: "invalid_host",
    };
  }

  const probe = opts?.probeTls ?? defaultProbeTls;
  let outcome: TlsProbeOutcome;
  try {
    outcome = await probe(parsed.host, parsed.port);
  } catch {
    outcome = { ok: false, reason: "connect_failed" };
  }

  if (!outcome.ok || !outcome.validTo) {
    return {
      status: "unreachable",
      warning: false,
      expired: false,
      host: parsed.host,
      validTo: null,
      daysRemaining: null,
      issuer: null,
      reason: outcome.reason ?? "unreachable",
    };
  }

  const now = opts?.now ?? new Date();
  const daysRemaining = Math.floor(
    (outcome.validTo.getTime() - now.getTime()) / 86_400_000,
  );
  const expired = daysRemaining < 0;
  const warning = daysRemaining < TLS_WARNING_DAYS;

  return {
    status: "ok",
    warning,
    expired,
    host: parsed.host,
    validTo: outcome.validTo.toISOString(),
    daysRemaining,
    issuer: outcome.issuer ?? null,
  };
}

export async function getSecurityOverview(
  days = 7,
  opts?: SecurityMonitorOptions,
): Promise<SecurityOverviewResponse> {
  const merged = { ...moduleState.opts, ...opts };
  const clampedDays = Math.min(SECURITY_SIGNAL_RETENTION_DAYS, Math.max(1, Math.floor(days)));
  const now = merged.now ?? new Date();
  const cutoffBucket = toHourBucket(new Date(now.getTime() - clampedDays * 86_400_000));

  const db = openOpsDb(merged.stateDir);
  let hourly: Array<{ hourBucket: string; kind: SecuritySignalKind; count: number }> = [];
  let dependencies: DependencyAuditResult;
  try {
    ensureSecurityTables(db);
    const rows = db
      .query(
        `SELECT hour_bucket, kind, count
         FROM security_signals
         WHERE hour_bucket >= ?
         ORDER BY hour_bucket DESC, kind ASC`,
      )
      .all(cutoffBucket) as Array<{ hour_bucket: string; kind: string; count: number }>;

    hourly = rows
      .filter((r) => VALID_KINDS.has(r.kind))
      .map((r) => ({
        hourBucket: r.hour_bucket,
        kind: r.kind as SecuritySignalKind,
        count: Number(r.count),
      }));

    dependencies = getCachedDependencyAudit(db, merged.lockfileDir);
  } finally {
    db.close();
  }

  const totals = emptyKindMap();
  let totalCount = 0;
  const dailyMap = new Map<string, { total: number; byKind: Record<SecuritySignalKind, number> }>();

  for (const row of hourly) {
    totals[row.kind] += row.count;
    totalCount += row.count;
    const day = row.hourBucket.slice(0, 10);
    const bucket = dailyMap.get(day) ?? { total: 0, byKind: emptyKindMap() };
    bucket.total += row.count;
    bucket.byKind[row.kind] += row.count;
    dailyMap.set(day, bucket);
  }

  const daily = Array.from(dailyMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, val]) => ({ day, total: val.total, byKind: val.byKind }));

  const backup = checkBackupAge({ backupDir: merged.backupDir, now });
  const tlsResult = await checkTlsExpiry(merged);

  return {
    days: clampedDays,
    generatedAt: now.toISOString(),
    signals: {
      status: "ok",
      retentionDays: SECURITY_SIGNAL_RETENTION_DAYS,
      totalCount,
      totals,
      hourly,
      daily,
    },
    dependencies,
    backup,
    tls: tlsResult,
  };
}

// ── Pulse module lifecycle & HTTP handler ──

export async function start(opts?: SecurityMonitorOptions): Promise<void> {
  moduleState.opts = opts ?? {};
  moduleState.running = true;
  moduleState.startedAt = new Date();

  const db = openOpsDb(moduleState.opts.stateDir);
  try {
    ensureSecurityTables(db);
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
    },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: SecurityMonitorOptions,
): Promise<Response | null> {
  const merged = { ...moduleState.opts, ...opts };
  const method = req.method.toUpperCase();

  if ((method === "GET" || method === "HEAD") && pathname === "/api/security/signals") {
    const url = new URL(req.url);
    const rawDays = url.searchParams.get("days");
    const days = rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const overview = await getSecurityOverview(days, merged);
    return Response.json(overview, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if (method === "POST" && pathname === "/api/security/audit") {
    if (isReadOnly()) {
      return errorResponse(
        403,
        "read_only_mode",
        "Dependency audit refresh is blocked in read-only mode",
      );
    }
    const audit = await runDependencyAudit(merged);
    return Response.json(audit, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/api/security/status") {
    return Response.json(health(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
