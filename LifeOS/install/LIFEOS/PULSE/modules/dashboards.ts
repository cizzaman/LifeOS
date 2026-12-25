/**
 * Custom Declarative Dashboards Pulse Module (`F-113` – `F-117`, `F-119`).
 *
 * Stored in `${stateDir}/ai-studio.sqlite` (WAL, `foreign_keys = ON`, `BEGIN IMMEDIATE`).
 *
 * Routes:
 *   GET    /api/dashboards
 *   GET    /api/dashboards/templates
 *   POST   /api/dashboards
 *   GET    /api/dashboards/:id
 *   GET    /api/dashboards/:id/export
 *   PATCH  /api/dashboards/:id
 *   DELETE /api/dashboards/:id
 *   POST   /api/dashboards/:id/operations
 *   POST   /api/dashboards/:id/publish
 *   POST   /api/dashboards/:id/verify
 *   GET    /api/dashboards/:id/versions
 *   POST   /api/dashboards/:id/versions/:version/restore
 *   POST   /api/dashboards/:id/duplicate
 *   GET    /api/dashboards/:id/cards/:cardId/history
 *   POST   /api/dashboards/:id/sources/test
 *   POST   /api/dashboards/:id/query
 *   POST   /api/dashboards/:id/reports
 *   GET    /api/dashboards/:id/reports
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveActor } from "../lib/actor";
import { resolvePulseStateDir } from "../lib/crypto";
import {
  ALLOWED_DASHBOARD_SOURCES,
  DASHBOARD_AUTHORS,
  applyDashboardOperations,
  extractCardSignature,
  sanitizeSpecForTemplateExport,
  validateCardSource,
  validateDashboardSpec,
  validateImportedTemplate,
  type DashboardAuthor,
  type DashboardCardSource,
  type DashboardCardSpec,
  type DashboardFiltersSpec,
  type DashboardLayout,
  type DashboardOperation,
  type DashboardSignature,
  type DashboardSpec,
  type DashboardSourceType,
  type ExportedDashboardTemplate,
} from "../lib/dashboard-editor";
import {
  OperationError,
  type McpToolDef,
  type OperationContext,
  type OperationDef,
} from "../lib/operation-catalog";
import { logOpsEvent } from "../lib/ops-events";
import { isReadOnly } from "../lib/read-only";
import { errorResponse, readJsonBodyWithLimit } from "../lib/security-headers";

const MODULE_NAME = "dashboards";
export const DASHBOARD_REPORT_RETENTION_DAYS = 14;
const MAX_JSON_BODY_BYTES = 256 * 1024;
const SOURCE_QUERY_TIMEOUT_MS = 2_000;

export interface SourceQueryResult {
  source: DashboardSourceType;
  ok: boolean;
  available: boolean;
  empty: boolean;
  fetchedAt: string;
  durationMs?: number;
  metrics?: Record<string, number | string | boolean | null>;
  rows?: Array<Record<string, unknown>>;
  content?: string;
  warnings?: string[];
  error?: string;
}

export type PulseDataSourceProvider = (
  query: Record<string, unknown>,
  ctx: { stateDir: string; filters?: DashboardFiltersSpec; nowMs: number },
) => Promise<Partial<SourceQueryResult>> | Partial<SourceQueryResult>;

export interface DashboardsModuleOptions {
  stateDir?: string;
  lifeosRoot?: string;
  sourceProviders?: Partial<Record<DashboardSourceType, PulseDataSourceProvider>>;
  readOnlyFn?: () => boolean;
  nowFn?: () => number;
}

export interface DashboardTemplateDef {
  id: string;
  title: string;
  description: string;
  layout: DashboardLayout;
  spec: DashboardSpec;
  signature: DashboardSignature;
}

export interface DashboardSummaryRecord {
  id: string;
  title: string;
  description: string | null;
  layout: DashboardLayout;
  status: string;
  starred: boolean;
  hasDraft: boolean;
  verifiedAt: string | null;
  verifiedBy: string | null;
  version: number;
  signature: DashboardSignature;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardDetailRecord extends DashboardSummaryRecord {
  spec: DashboardSpec;
  draftSpec: DashboardSpec | null;
}

export interface DashboardVersionRecord {
  id: number;
  dashboardId: string;
  version: number;
  author: DashboardAuthor;
  summary: string | null;
  spec: DashboardSpec;
  createdAt: string;
}

export interface DashboardCardHistoryRecord {
  id: number;
  dashboardId: string;
  cardId: string;
  version: number;
  author: DashboardAuthor;
  opType: string;
  before: DashboardCardSpec | null;
  after: DashboardCardSpec | null;
  createdAt: string;
}

export interface DashboardReportIssue {
  cardId?: string;
  kind: string;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface DashboardReportRecord {
  id: number;
  dashboardId: string;
  status: string;
  issues: DashboardReportIssue[];
  createdAt: string;
}

// ── 5 Clean LifeOS Starter Templates (F-117) ─────────────────────────────────

function makeTemplate(
  id: string,
  spec: DashboardSpec,
): DashboardTemplateDef {
  return {
    id,
    title: spec.title,
    description: spec.description ?? "",
    layout: spec.layout,
    spec,
    signature: extractCardSignature(spec),
  };
}

export const DASHBOARD_TEMPLATES: readonly DashboardTemplateDef[] = Object.freeze([
  makeTemplate("daily-pulse", {
    title: "Daglig puls",
    description: "Oversikt over ferskhet, systemhelse, arbeid og åpne endringsønsker.",
    layout: "grid",
    filters: { period: "7d" },
    pages: [
      {
        id: "overview",
        title: "Oversikt",
        cards: [
          {
            id: "dp-health",
            title: "Pulse-status",
            kind: "stat",
            span: 4,
            source: { type: "pulse.health", query: { scope: "summary" } },
          },
          {
            id: "dp-freshness",
            title: "Dataferskhet",
            kind: "stat",
            span: 4,
            source: { type: "pulse.freshness", query: { windowDays: 7 } },
          },
          {
            id: "dp-wishes",
            title: "Åpne endringsønsker",
            kind: "stat",
            span: 4,
            source: { type: "pulse.wishes", query: { status: "open" } },
          },
          {
            id: "dp-work",
            title: "Aktive arbeidsspor",
            kind: "table",
            span: 8,
            sensitive: true,
            source: { type: "pulse.work", query: { limit: 12 } },
          },
          {
            id: "dp-note",
            title: "Dagens fokus",
            kind: "markdown",
            span: 4,
            source: {
              type: "markdown.note",
              content: "## Fokus\n\n- Sjekk ferskhet og kjørende jobber\n- Prioriter åpne oppgaver",
            },
          },
        ],
      },
    ],
  }),
  makeTemplate("ai-usage", {
    title: "AI-bruk & grenser",
    description: "Følg lokale abonnementsvinduer, planlagte jobber og aktivitet.",
    layout: "grid",
    filters: { period: "30d" },
    pages: [
      {
        id: "usage",
        title: "Grenser",
        cards: [
          {
            id: "au-limits",
            title: "Gjeldende bruksvinduer",
            kind: "figure-levels",
            span: 6,
            source: { type: "pulse.usage", query: { view: "windows" } },
          },
          {
            id: "au-trend",
            title: "Bruk over tid",
            kind: "viz-sparkline",
            span: 6,
            source: { type: "pulse.usage", query: { view: "trend" } },
          },
          {
            id: "au-jobs",
            title: "Jobbhistorikk",
            kind: "figure-day-schedule",
            span: 12,
            source: { type: "pulse.jobs", query: { hours: 24 } },
          },
        ],
      },
    ],
  }),
  makeTemplate("work-projects", {
    title: "Arbeid & prosjekter",
    description: "Samler prosjekter, TELOS-mål og åpne ønsker i en arbeidsflate.",
    layout: "story",
    filters: { period: "30d" },
    pages: [
      {
        id: "projects",
        title: "Prosjekter",
        cards: [
          {
            id: "wp-work",
            title: "Prosjektoversikt",
            kind: "viz-ranking",
            span: 6,
            sensitive: true,
            source: { type: "pulse.work", query: { groupBy: "project" } },
          },
          {
            id: "wp-telos",
            title: "TELOS-dokumenter",
            kind: "table",
            span: 6,
            sensitive: true,
            source: { type: "pulse.telos", query: { includeFreshness: true } },
          },
          {
            id: "wp-wishes",
            title: "Endringsønsker etter status",
            kind: "figure-bars",
            span: 12,
            source: { type: "pulse.wishes", query: { groupBy: "status" } },
          },
        ],
      },
    ],
  }),
  makeTemplate("system-security", {
    title: "System & sikkerhet",
    description: "Sikkerhetssignaler, lokal trafikk, jobbkjøringer og helse.",
    layout: "grid",
    filters: { period: "7d" },
    pages: [
      {
        id: "security",
        title: "Drift",
        cards: [
          {
            id: "ss-sec",
            title: "Sikkerhetssignaler",
            kind: "stat",
            span: 4,
            source: { type: "pulse.security", query: { hours: 24 } },
          },
          {
            id: "ss-traffic",
            title: "Lokal HTTP-trafikk",
            kind: "figure-bars",
            span: 8,
            source: { type: "pulse.traffic", query: { days: 7 } },
          },
          {
            id: "ss-jobs",
            title: "Planlagte jobber",
            kind: "table",
            span: 6,
            source: { type: "pulse.jobs", query: { limit: 20 } },
          },
          {
            id: "ss-health",
            title: "Helsesjekk",
            kind: "live-metric",
            span: 6,
            source: { type: "pulse.health", query: { includeDb: true } },
          },
        ],
      },
    ],
  }),
  makeTemplate("blank", {
    title: "Tomt dashbord",
    description: "Rent utgangspunkt uten forhåndsdefinerte kort.",
    layout: "grid",
    filters: { period: "30d" },
    pages: [
      {
        id: "page-1",
        title: "Oversikt",
        cards: [],
      },
    ],
  }),
]);

export function findDashboardTemplate(templateId: string): DashboardTemplateDef | undefined {
  return DASHBOARD_TEMPLATES.find((t) => t.id === templateId);
}

// ── Module Configuration & Lifecycle State ───────────────────────────────────

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  defaults: DashboardsModuleOptions;
} = {
  running: false,
  startedAt: null,
  defaults: {},
};

export function configureDashboardsModule(opts: DashboardsModuleOptions): void {
  moduleState.defaults = { ...opts };
}

export function resetDashboardsModuleForTest(): void {
  moduleState.defaults = {};
}

function getEffectiveOptions(opts?: DashboardsModuleOptions): DashboardsModuleOptions {
  return {
    ...moduleState.defaults,
    ...opts,
    sourceProviders: {
      ...(moduleState.defaults.sourceProviders ?? {}),
      ...(opts?.sourceProviders ?? {}),
    },
  };
}

function checkReadOnly(opts: DashboardsModuleOptions): boolean {
  return opts.readOnlyFn ? opts.readOnlyFn() : isReadOnly();
}

function getNowMs(opts: DashboardsModuleOptions): number {
  return opts.nowFn ? opts.nowFn() : Date.now();
}

function resolveLifeosRoot(override?: string): string {
  if (override && override.trim()) return override.trim();
  const home = process.env.HOME ?? homedir();
  return join(home, ".claude", "LIFEOS");
}

// ── SQLite Schema (`ai-studio.sqlite`) ───────────────────────────────────────

export function openDashboardsDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir ?? moduleState.defaults.stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ai-studio.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      layout TEXT NOT NULL DEFAULT 'grid',
      spec_json TEXT NOT NULL,
      draft_spec_json TEXT,
      status TEXT NOT NULL DEFAULT 'published',
      starred INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      verified_by TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dashboards_starred_updated
      ON dashboards(starred DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS dashboard_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      author TEXT NOT NULL,
      summary TEXT,
      spec_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dashboard_versions_dash_ver
      ON dashboard_versions(dashboard_id, version DESC);

    CREATE TABLE IF NOT EXISTS dashboard_card_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dashboard_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      author TEXT NOT NULL,
      op_type TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dashboard_card_history_lookup
      ON dashboard_card_history(dashboard_id, card_id, id DESC);

    CREATE TABLE IF NOT EXISTS dashboard_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dashboard_id TEXT NOT NULL,
      status TEXT NOT NULL,
      issues_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_dashboard_reports_dash_created
      ON dashboard_reports(dashboard_id, created_at DESC);
  `);
  return db;
}

interface DashboardRow {
  id: string;
  title: string;
  description: string | null;
  layout: string;
  spec_json: string;
  draft_spec_json: string | null;
  status: string;
  starred: number;
  verified_at: string | null;
  verified_by: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

function parseSpecSafe(jsonStr: string): DashboardSpec {
  const parsed = JSON.parse(jsonStr) as DashboardSpec;
  return parsed;
}

function mapSummaryRow(row: DashboardRow): DashboardSummaryRecord {
  const spec = parseSpecSafe(row.spec_json);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    layout: (row.layout === "story" ? "story" : "grid") as DashboardLayout,
    status: row.status,
    starred: row.starred === 1,
    hasDraft: Boolean(row.draft_spec_json),
    verifiedAt: row.verified_at,
    verifiedBy: row.verified_by,
    version: row.version,
    signature: extractCardSignature(spec),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDetailRow(row: DashboardRow): DashboardDetailRecord {
  const summary = mapSummaryRow(row);
  return {
    ...summary,
    spec: parseSpecSafe(row.spec_json),
    draftSpec: row.draft_spec_json ? parseSpecSafe(row.draft_spec_json) : null,
  };
}

// ── Live Pulse Data Source Resolver (Shared with Workshop) ───────────────────

function countMarkdownFiles(dirPath: string): Array<{ label: string; updatedAt: string; value: number }> {
  if (!existsSync(dirPath)) return [];
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    const out: Array<{ label: string; updatedAt: string; value: number }> = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith(".md")) continue;
      const full = join(dirPath, entry.name);
      const st = statSync(full);
      out.push({
        label: entry.name.replace(/\.md$/i, ""),
        updatedAt: st.mtime.toISOString(),
        value: st.size,
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 30);
  } catch {
    return [];
  }
}

function queryLocalSqliteSafe<T>(dbPath: string, sql: string, params: Array<string | number> = []): T[] | null {
  if (!existsSync(dbPath)) return null;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    return db.query(sql).all(...params) as T[];
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function defaultResolvePulseSource(
  source: DashboardCardSource,
  stateDir: string,
  lifeosRoot: string,
  nowMs: number,
): SourceQueryResult {
  const fetchedAt = new Date(nowMs).toISOString();

  switch (source.type) {
    case "markdown.note": {
      const content = source.content ?? "";
      return {
        source: "markdown.note",
        ok: true,
        available: true,
        empty: content.trim().length === 0,
        fetchedAt,
        content,
        metrics: { chars: content.length },
      };
    }

    case "pulse.health": {
      const stateFile = join(stateDir, "state.json");
      let updatedAt: string | null = null;
      let jobCount = 0;
      if (existsSync(stateFile)) {
        try {
          const st = statSync(stateFile);
          updatedAt = st.mtime.toISOString();
          const parsed = JSON.parse(readFileSync(stateFile, "utf-8")) as { jobs?: Record<string, unknown> };
          if (parsed.jobs && typeof parsed.jobs === "object") {
            jobCount = Object.keys(parsed.jobs).length;
          }
        } catch {
          /* ignore malformed state.json */
        }
      }
      return {
        source: "pulse.health",
        ok: true,
        available: true,
        empty: false,
        fetchedAt,
        metrics: {
          status: "healthy",
          trackedJobs: jobCount,
          stateUpdatedAt: updatedAt,
        },
        rows: [
          { label: "Pulse", status: "healthy", value: jobCount },
        ],
      };
    }

    case "pulse.usage": {
      const usagePath = join(stateDir, "usage-limits.json");
      if (!existsSync(usagePath)) {
        return {
          source: "pulse.usage",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: {},
          rows: [],
        };
      }
      try {
        const raw = JSON.parse(readFileSync(usagePath, "utf-8")) as Record<string, unknown>;
        const windows = Array.isArray(raw.windows) ? raw.windows : [];
        const rows = windows
          .filter((w): w is Record<string, unknown> => Boolean(w) && typeof w === "object")
          .slice(0, 12)
          .map((w) => ({
            label: String(w.label ?? w.provider ?? "window"),
            value: Number(w.pct ?? 0) || 0,
            resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
          }));
        const maxPct = rows.reduce((acc, r) => Math.max(acc, Number(r.value) || 0), 0);
        return {
          source: "pulse.usage",
          ok: true,
          available: true,
          empty: rows.length === 0,
          fetchedAt,
          metrics: { maxPct, windowCount: rows.length },
          rows,
        };
      } catch {
        return {
          source: "pulse.usage",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: {},
          rows: [],
        };
      }
    }

    case "pulse.work": {
      const workDir = join(lifeosRoot, "USER", "WORK");
      const rows = countMarkdownFiles(workDir);
      return {
        source: "pulse.work",
        ok: true,
        available: existsSync(workDir),
        empty: rows.length === 0,
        fetchedAt,
        metrics: { items: rows.length },
        rows,
      };
    }

    case "pulse.telos": {
      const telosDir = join(lifeosRoot, "USER", "TELOS");
      const rows = countMarkdownFiles(telosDir);
      return {
        source: "pulse.telos",
        ok: true,
        available: existsSync(telosDir),
        empty: rows.length === 0,
        fetchedAt,
        metrics: { documents: rows.length },
        rows,
      };
    }

    case "pulse.wishes": {
      // Strictly aggregate counts only — NEVER read or expose encrypted wish text!
      const wishesDb = join(stateDir, "wishes.sqlite");
      const counts = queryLocalSqliteSafe<{ status: string; cnt: number }>(
        wishesDb,
        "SELECT status, COUNT(*) AS cnt FROM wishes GROUP BY status ORDER BY cnt DESC",
      );
      if (!counts) {
        return {
          source: "pulse.wishes",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: { openCount: 0, totalCount: 0 },
          rows: [],
        };
      }
      const totalCount = counts.reduce((sum, r) => sum + Number(r.cnt), 0);
      const openCount = counts
        .filter((r) => r.status === "new" || r.status === "needs_answer" || r.status === "in_progress")
        .reduce((sum, r) => sum + Number(r.cnt), 0);
      return {
        source: "pulse.wishes",
        ok: true,
        available: true,
        empty: totalCount === 0,
        fetchedAt,
        metrics: { openCount, totalCount },
        rows: counts.map((r) => ({ label: r.status, value: Number(r.cnt) })),
      };
    }

    case "pulse.jobs": {
      const opsDb = join(stateDir, "ops.sqlite");
      const sinceIso = new Date(nowMs - 86_400_000).toISOString();
      const rows = queryLocalSqliteSafe<{ job_name: string; status: string; duration_ms: number | null; started_at: string }>(
        opsDb,
        "SELECT job_name, status, duration_ms, started_at FROM job_runs WHERE started_at >= ? ORDER BY id DESC LIMIT 30",
        [sinceIso],
      );
      if (!rows) {
        return {
          source: "pulse.jobs",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: { runs24h: 0, failed24h: 0 },
          rows: [],
        };
      }
      const failed24h = rows.filter((r) => r.status === "error" || r.status === "failed").length;
      return {
        source: "pulse.jobs",
        ok: true,
        available: true,
        empty: rows.length === 0,
        fetchedAt,
        metrics: { runs24h: rows.length, failed24h },
        rows: rows.map((r) => ({
          label: r.job_name,
          status: r.status,
          value: r.duration_ms ?? 0,
          startedAt: r.started_at,
        })),
      };
    }

    case "pulse.traffic": {
      const opsDb = join(stateDir, "ops.sqlite");
      const sinceIso = new Date(nowMs - 7 * 86_400_000).toISOString();
      const rows = queryLocalSqliteSafe<{ day: string; cnt: number }>(
        opsDb,
        "SELECT substr(ts, 1, 10) AS day, COUNT(*) AS cnt FROM traffic_events WHERE ts >= ? GROUP BY day ORDER BY day ASC",
        [sinceIso],
      );
      if (!rows) {
        return {
          source: "pulse.traffic",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: { total7d: 0 },
          rows: [],
        };
      }
      const total7d = rows.reduce((sum, r) => sum + Number(r.cnt), 0);
      return {
        source: "pulse.traffic",
        ok: true,
        available: true,
        empty: rows.length === 0,
        fetchedAt,
        metrics: { total7d },
        rows: rows.map((r) => ({ label: r.day, value: Number(r.cnt) })),
      };
    }

    case "pulse.security": {
      const opsDb = join(stateDir, "ops.sqlite");
      const sinceIso = new Date(nowMs - 86_400_000).toISOString();
      const rows = queryLocalSqliteSafe<{ signal_type: string; total: number }>(
        opsDb,
        "SELECT signal_type, SUM(count) AS total FROM security_signals WHERE bucket_hour >= ? GROUP BY signal_type ORDER BY total DESC",
        [sinceIso.slice(0, 13)],
      );
      if (!rows) {
        return {
          source: "pulse.security",
          ok: true,
          available: false,
          empty: true,
          fetchedAt,
          metrics: { signals24h: 0 },
          rows: [],
        };
      }
      const signals24h = rows.reduce((sum, r) => sum + Number(r.total), 0);
      return {
        source: "pulse.security",
        ok: true,
        available: true,
        empty: rows.length === 0,
        fetchedAt,
        metrics: { signals24h },
        rows: rows.map((r) => ({ label: r.signal_type, value: Number(r.total) })),
      };
    }

    case "pulse.freshness": {
      const targets = [
        { label: "state.json", path: join(stateDir, "state.json") },
        { label: "ops.sqlite", path: join(stateDir, "ops.sqlite") },
        { label: "ai-studio.sqlite", path: join(stateDir, "ai-studio.sqlite") },
        { label: "wishes.sqlite", path: join(stateDir, "wishes.sqlite") },
      ];
      const rows: Array<Record<string, unknown>> = [];
      for (const t of targets) {
        if (existsSync(t.path)) {
          try {
            const st = statSync(t.path);
            const ageMinutes = Math.max(0, Math.round((nowMs - st.mtimeMs) / 60_000));
            rows.push({
              label: t.label,
              updatedAt: st.mtime.toISOString(),
              value: ageMinutes,
              status: ageMinutes <= 24 * 60 ? "fresh" : "stale",
            });
          } catch {
            /* ignore */
          }
        }
      }
      return {
        source: "pulse.freshness",
        ok: true,
        available: rows.length > 0,
        empty: rows.length === 0,
        fetchedAt,
        metrics: {
          status: rows.length > 0 ? "ok" : "empty",
          sourcesChecked: rows.length,
        },
        rows,
      };
    }
  }
}

export async function resolvePulseDataSource(
  source: DashboardCardSource,
  opts?: DashboardsModuleOptions & { filters?: DashboardFiltersSpec },
): Promise<SourceQueryResult> {
  const eff = getEffectiveOptions(opts);
  const stateDir = resolvePulseStateDir(eff.stateDir);
  const lifeosRoot = resolveLifeosRoot(eff.lifeosRoot);
  const nowMs = getNowMs(eff);
  const fetchedAt = new Date(nowMs).toISOString();
  const started = performance.now();

  const provider = eff.sourceProviders?.[source.type];
  if (provider) {
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Data source query timed out")), SOURCE_QUERY_TIMEOUT_MS);
      });
      const partial = await Promise.race([
        Promise.resolve(provider(source.query ?? {}, { stateDir, filters: opts?.filters, nowMs })),
        timeoutPromise,
      ]);
      const rows = Array.isArray(partial.rows) ? partial.rows : undefined;
      const metrics = partial.metrics;
      const content = partial.content;
      const empty =
        partial.empty !== undefined
          ? Boolean(partial.empty)
          : (rows ? rows.length === 0 : true) &&
            (!metrics || Object.keys(metrics).length === 0) &&
            !content;
      return {
        source: source.type,
        ok: partial.ok !== false,
        available: partial.available !== false,
        empty,
        fetchedAt: partial.fetchedAt ?? fetchedAt,
        durationMs: Math.round(performance.now() - started),
        ...(metrics ? { metrics } : {}),
        ...(rows ? { rows } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(partial.warnings ? { warnings: partial.warnings } : {}),
        ...(partial.error ? { error: partial.error } : {}),
      };
    } catch (err) {
      return {
        source: source.type,
        ok: false,
        available: false,
        empty: true,
        fetchedAt,
        durationMs: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : "Data source error",
      };
    }
  }

  const result = defaultResolvePulseSource(source, stateDir, lifeosRoot, nowMs);
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

export interface SourceTestResult {
  ok: boolean;
  sourceType?: DashboardSourceType;
  code?: string;
  message?: string;
  durationMs: number;
  available: boolean;
  empty: boolean;
  rowCount: number;
  columns: string[];
  sample: Array<Record<string, unknown>>;
  metrics?: Record<string, number | string | boolean | null>;
  contentPreview?: string;
  warnings: string[];
  fetchedAt: string;
}

/**
 * Dry-run test for a dashboard card data source before saving (`F-116`).
 */
export async function testDashboardSource(
  rawSource: unknown,
  opts?: DashboardsModuleOptions & { filters?: DashboardFiltersSpec },
): Promise<SourceTestResult> {
  const eff = getEffectiveOptions(opts);
  const fetchedAt = new Date(getNowMs(eff)).toISOString();
  const validated = validateCardSource(rawSource);
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      message: validated.message,
      durationMs: 0,
      available: false,
      empty: true,
      rowCount: 0,
      columns: [],
      sample: [],
      warnings: [validated.message],
      fetchedAt,
    };
  }

  const res = await resolvePulseDataSource(validated.source, opts);
  const rows = res.rows ?? [];
  const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
  const warnings = [...(res.warnings ?? [])];
  if (!res.available) warnings.push(`Datakilden '${validated.source.type}' har ikke data på disk ennå.`);
  if (res.empty && validated.source.type !== "markdown.note") {
    warnings.push("Spørringen returnerte 0 rader/verdier.");
  }

  return {
    ok: res.ok,
    sourceType: validated.source.type,
    ...(res.error ? { code: "source_error", message: res.error } : {}),
    durationMs: res.durationMs ?? 0,
    available: res.available,
    empty: res.empty,
    rowCount: rows.length,
    columns,
    sample: rows.slice(0, 10),
    ...(res.metrics ? { metrics: res.metrics } : {}),
    ...(res.content !== undefined ? { contentPreview: res.content.slice(0, 300) } : {}),
    warnings,
    fetchedAt: res.fetchedAt,
  };
}

// ── Core Domain Operations ───────────────────────────────────────────────────

export function listDashboards(opts?: DashboardsModuleOptions): DashboardSummaryRecord[] {
  const eff = getEffectiveOptions(opts);
  const db = openDashboardsDb(eff.stateDir);
  try {
    const rows = db
      .query(
        `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                starred, verified_at, verified_by, version, created_at, updated_at
         FROM dashboards
         ORDER BY starred DESC, updated_at DESC`,
      )
      .all() as DashboardRow[];
    // Purely from saved spec_json — 0 live queries!
    return rows.map(mapSummaryRow);
  } finally {
    db.close();
  }
}

export function getDashboard(id: string, opts?: DashboardsModuleOptions): DashboardDetailRecord | null {
  const eff = getEffectiveOptions(opts);
  const db = openDashboardsDb(eff.stateDir);
  try {
    const row = db
      .query(
        `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                starred, verified_at, verified_by, version, created_at, updated_at
         FROM dashboards
         WHERE id = ?`,
      )
      .get(id) as DashboardRow | null;
    return row ? mapDetailRow(row) : null;
  } finally {
    db.close();
  }
}

export interface CreateDashboardInput {
  templateId?: string;
  title?: string;
  description?: string;
  spec?: unknown;
  importJson?: unknown;
  author?: DashboardAuthor;
}

export function createDashboard(
  input: CreateDashboardInput,
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  let resolvedSpec: DashboardSpec;
  let createSummary = "Opprettet dashbord";

  if (input.importJson !== undefined) {
    const imported = validateImportedTemplate(input.importJson);
    if (!imported.ok) {
      return { ok: false, status: 400, code: imported.code, message: imported.message };
    }
    resolvedSpec = imported.spec;
    createSummary = "Importert fra JSON-mal";
  } else if (input.spec !== undefined) {
    const validated = validateDashboardSpec(input.spec);
    if (!validated.ok) {
      return { ok: false, status: 400, code: validated.code, message: validated.message };
    }
    resolvedSpec = validated.spec;
  } else {
    const tplId = (input.templateId?.trim() || "blank");
    const tpl = findDashboardTemplate(tplId);
    if (!tpl) {
      return {
        ok: false,
        status: 404,
        code: "template_not_found",
        message: `Unknown dashboard template '${tplId}'.`,
      };
    }
    resolvedSpec = JSON.parse(JSON.stringify(tpl.spec)) as DashboardSpec;
    createSummary = `Opprettet fra mal '${tpl.id}'`;
  }

  if (typeof input.title === "string" && input.title.trim()) {
    resolvedSpec.title = input.title.trim().slice(0, 140);
  }
  if (typeof input.description === "string") {
    const d = input.description.trim().slice(0, 1000);
    resolvedSpec.description = d || undefined;
  }

  const finalValid = validateDashboardSpec(resolvedSpec);
  if (!finalValid.ok) {
    return { ok: false, status: 400, code: finalValid.code, message: finalValid.message };
  }
  resolvedSpec = finalValid.spec;

  const id = randomUUID();
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const author: DashboardAuthor = DASHBOARD_AUTHORS.includes(input.author as DashboardAuthor)
    ? (input.author as DashboardAuthor)
    : "user";
  const specJson = JSON.stringify(resolvedSpec);

  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.query(
        `INSERT INTO dashboards
           (id, title, description, layout, spec_json, draft_spec_json, status, starred, verified_at, verified_by, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'published', 0, NULL, NULL, 1, ?, ?)`,
      ).run(
        id,
        resolvedSpec.title,
        resolvedSpec.description ?? null,
        resolvedSpec.layout,
        specJson,
        nowIso,
        nowIso,
      );

      db.query(
        `INSERT INTO dashboard_versions (dashboard_id, version, author, summary, spec_json, created_at)
         VALUES (?, 1, ?, ?, ?, ?)`,
      ).run(id, author, createSummary, specJson, nowIso);

      for (const page of resolvedSpec.pages) {
        for (const card of page.cards) {
          db.query(
            `INSERT INTO dashboard_card_history
               (dashboard_id, card_id, version, author, op_type, before_json, after_json, created_at)
             VALUES (?, ?, 1, ?, 'create_card', NULL, ?, ?)`,
          ).run(id, card.id, author, JSON.stringify(card), nowIso);
        }
      }

      const row = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");
      return { ok: true, dashboard: mapDetailRow(row) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function patchDashboardMetadata(
  id: string,
  patch: { title?: string; description?: string | null; starred?: boolean; discardDraft?: boolean },
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow | null;
      if (!existing) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }

      const spec = parseSpecSafe(existing.spec_json);
      let nextTitle = existing.title;
      let nextDesc = existing.description;
      let nextStarred = existing.starred;
      let nextDraft = existing.draft_spec_json;

      if (patch.title !== undefined) {
        const clean = String(patch.title).trim().slice(0, 140);
        if (!clean) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "missing_title", message: "Title must not be empty." };
        }
        nextTitle = clean;
        spec.title = clean;
      }

      if (patch.description !== undefined) {
        const clean = patch.description === null ? null : String(patch.description).trim().slice(0, 1000) || null;
        nextDesc = clean;
        spec.description = clean ?? undefined;
      }

      if (patch.starred !== undefined) {
        nextStarred = patch.starred ? 1 : 0;
      }

      if (patch.discardDraft) {
        nextDraft = null;
      }

      db.query(
        `UPDATE dashboards
         SET title = ?, description = ?, spec_json = ?, draft_spec_json = ?, starred = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextTitle, nextDesc, JSON.stringify(spec), nextDraft, nextStarred, nowIso, id);

      const updated = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");
      return { ok: true, dashboard: mapDetailRow(updated) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function deleteDashboard(id: string, opts?: DashboardsModuleOptions): boolean {
  const eff = getEffectiveOptions(opts);
  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.query("DELETE FROM dashboard_card_history WHERE dashboard_id = ?").run(id);
      db.query("DELETE FROM dashboard_reports WHERE dashboard_id = ?").run(id);
      const res = db.query("DELETE FROM dashboards WHERE id = ?").run(id);
      db.exec("COMMIT;");
      return Number(res.changes) > 0;
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export interface ApplyOpsInput {
  operations: DashboardOperation[] | unknown;
  asDraft?: boolean;
  author?: DashboardAuthor;
  summary?: string;
}

export function applyOperationsToDashboard(
  id: string,
  input: ApplyOpsInput,
  opts?: DashboardsModuleOptions,
):
  | { ok: true; dashboard: DashboardDetailRecord; appliedOpsCount: number; isDraft: boolean }
  | { ok: false; status: number; code: string; message: string; opIndex?: number } {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const author: DashboardAuthor = DASHBOARD_AUTHORS.includes(input.author as DashboardAuthor)
    ? (input.author as DashboardAuthor)
    : "user";
  const asDraft = Boolean(input.asDraft);

  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow | null;
      if (!existing) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }

      const baseSpec = asDraft && existing.draft_spec_json
        ? parseSpecSafe(existing.draft_spec_json)
        : parseSpecSafe(existing.spec_json);

      const applied = applyDashboardOperations(baseSpec, input.operations);
      if (!applied.ok) {
        db.exec("ROLLBACK;");
        return applied;
      }

      const nextSpecJson = JSON.stringify(applied.spec);
      const nextVersion = existing.version + 1;
      const summaryBase = input.summary?.trim().slice(0, 200) || applied.summary;
      const versionSummary = asDraft ? `[utkast] ${summaryBase}` : summaryBase;

      if (asDraft) {
        // Pin draft without touching published spec_json
        db.query(
          `UPDATE dashboards
           SET draft_spec_json = ?, version = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nextSpecJson, nextVersion, nowIso, id);
      } else {
        // Published update invalidates previous verification stamp
        db.query(
          `UPDATE dashboards
           SET title = ?, description = ?, layout = ?, spec_json = ?,
               verified_at = NULL, verified_by = NULL, version = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          applied.spec.title,
          applied.spec.description ?? null,
          applied.spec.layout,
          nextSpecJson,
          nextVersion,
          nowIso,
          id,
        );
      }

      db.query(
        `INSERT INTO dashboard_versions (dashboard_id, version, author, summary, spec_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, nextVersion, author, versionSummary, nextSpecJson, nowIso);

      for (const diff of applied.cardDiffs) {
        db.query(
          `INSERT INTO dashboard_card_history
             (dashboard_id, card_id, version, author, op_type, before_json, after_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          diff.cardId,
          nextVersion,
          author,
          diff.opType,
          diff.before ? JSON.stringify(diff.before) : null,
          diff.after ? JSON.stringify(diff.after) : null,
          nowIso,
        );
      }

      const updated = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");

      return {
        ok: true,
        dashboard: mapDetailRow(updated),
        appliedOpsCount: Array.isArray(input.operations) ? input.operations.length : 0,
        isDraft: asDraft,
      };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * Automations ALWAYS write dashboard updates as a pinned draft (`draft_spec_json`)
 * so the published dashboard view is never overwritten silently (`F-122`).
 */
export function writeDashboardDraftFromAutomation(
  dashboardId: string,
  operations: DashboardOperation[],
  summary: string,
  opts?: DashboardsModuleOptions,
) {
  return applyOperationsToDashboard(
    dashboardId,
    {
      operations,
      asDraft: true,
      author: "automation",
      summary,
    },
    opts,
  );
}

export function publishDashboard(
  id: string,
  author: DashboardAuthor = "user",
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord; promotedDraft: boolean } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow | null;
      if (!existing) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }

      const promotedDraft = Boolean(existing.draft_spec_json);
      const specToPublish = promotedDraft
        ? parseSpecSafe(existing.draft_spec_json!)
        : parseSpecSafe(existing.spec_json);
      const nextVersion = existing.version + 1;
      const specJson = JSON.stringify(specToPublish);

      db.query(
        `UPDATE dashboards
         SET title = ?, description = ?, layout = ?, spec_json = ?, draft_spec_json = NULL,
             status = 'published', verified_at = NULL, verified_by = NULL, version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        specToPublish.title,
        specToPublish.description ?? null,
        specToPublish.layout,
        specJson,
        nextVersion,
        nowIso,
        id,
      );

      db.query(
        `INSERT INTO dashboard_versions (dashboard_id, version, author, summary, spec_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, nextVersion, author, promotedDraft ? "Publiserte utkast" : "Publiserte versjon", specJson, nowIso);

      const updated = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");
      return { ok: true, dashboard: mapDetailRow(updated), promotedDraft };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function verifyDashboard(
  id: string,
  actorId: string,
  verified = true,
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const exists = db.query("SELECT id FROM dashboards WHERE id = ?").get(id);
      if (!exists) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }
      db.query(
        `UPDATE dashboards
         SET verified_at = ?, verified_by = ?, updated_at = ?
         WHERE id = ?`,
      ).run(verified ? nowIso : null, verified ? actorId : null, nowIso, id);

      const updated = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");
      return { ok: true, dashboard: mapDetailRow(updated) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function listDashboardVersions(
  id: string,
  opts?: DashboardsModuleOptions,
): DashboardVersionRecord[] | null {
  const eff = getEffectiveOptions(opts);
  const db = openDashboardsDb(eff.stateDir);
  try {
    const exists = db.query("SELECT id FROM dashboards WHERE id = ?").get(id);
    if (!exists) return null;
    const rows = db
      .query(
        `SELECT id, dashboard_id, version, author, summary, spec_json, created_at
         FROM dashboard_versions
         WHERE dashboard_id = ?
         ORDER BY version DESC, id DESC`,
      )
      .all(id) as Array<{
      id: number;
      dashboard_id: string;
      version: number;
      author: DashboardAuthor;
      summary: string | null;
      spec_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      dashboardId: r.dashboard_id,
      version: r.version,
      author: r.author,
      summary: r.summary,
      spec: parseSpecSafe(r.spec_json),
      createdAt: r.created_at,
    }));
  } finally {
    db.close();
  }
}

export function restoreDashboardVersion(
  id: string,
  targetVersion: number,
  author: DashboardAuthor = "user",
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord; restoredFromVersion: number } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = db
        .query("SELECT id, version FROM dashboards WHERE id = ?")
        .get(id) as { id: string; version: number } | null;
      if (!existing) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }

      const verRow = db
        .query(
          `SELECT version, spec_json
           FROM dashboard_versions
           WHERE dashboard_id = ? AND version = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(id, targetVersion) as { version: number; spec_json: string } | null;
      if (!verRow) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 404,
          code: "version_not_found",
          message: `Version ${targetVersion} not found for dashboard.`,
        };
      }

      const restoredSpec = parseSpecSafe(verRow.spec_json);
      const nextVersion = existing.version + 1;

      db.query(
        `UPDATE dashboards
         SET title = ?, description = ?, layout = ?, spec_json = ?, draft_spec_json = NULL,
             verified_at = NULL, verified_by = NULL, version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        restoredSpec.title,
        restoredSpec.description ?? null,
        restoredSpec.layout,
        verRow.spec_json,
        nextVersion,
        nowIso,
        id,
      );

      db.query(
        `INSERT INTO dashboard_versions (dashboard_id, version, author, summary, spec_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, nextVersion, author, `Gjenopprettet versjon ${targetVersion}`, verRow.spec_json, nowIso);

      const updated = db
        .query(
          `SELECT id, title, description, layout, spec_json, draft_spec_json, status,
                  starred, verified_at, verified_by, version, created_at, updated_at
           FROM dashboards WHERE id = ?`,
        )
        .get(id) as DashboardRow;
      db.exec("COMMIT;");
      return { ok: true, dashboard: mapDetailRow(updated), restoredFromVersion: targetVersion };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function duplicateDashboard(
  id: string,
  customTitle?: string,
  opts?: DashboardsModuleOptions,
): { ok: true; dashboard: DashboardDetailRecord } | { ok: false; status: number; code: string; message: string } {
  const source = getDashboard(id, opts);
  if (!source) {
    return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
  }
  const clonedSpec = JSON.parse(JSON.stringify(source.spec)) as DashboardSpec;
  const nextTitle =
    typeof customTitle === "string" && customTitle.trim()
      ? customTitle.trim().slice(0, 140)
      : `${source.title} (kopi)`.slice(0, 140);
  clonedSpec.title = nextTitle;
  return createDashboard({ spec: clonedSpec, title: nextTitle, author: "user" }, opts);
}

export function getCardHistory(
  dashboardId: string,
  cardId: string,
  opts?: DashboardsModuleOptions,
): DashboardCardHistoryRecord[] | null {
  const eff = getEffectiveOptions(opts);
  const db = openDashboardsDb(eff.stateDir);
  try {
    const exists = db.query("SELECT id FROM dashboards WHERE id = ?").get(dashboardId);
    if (!exists) return null;
    const rows = db
      .query(
        `SELECT id, dashboard_id, card_id, version, author, op_type, before_json, after_json, created_at
         FROM dashboard_card_history
         WHERE dashboard_id = ? AND card_id = ?
         ORDER BY id DESC
         LIMIT 100`,
      )
      .all(dashboardId, cardId) as Array<{
      id: number;
      dashboard_id: string;
      card_id: string;
      version: number;
      author: DashboardAuthor;
      op_type: string;
      before_json: string | null;
      after_json: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      dashboardId: r.dashboard_id,
      cardId: r.card_id,
      version: r.version,
      author: r.author,
      opType: r.op_type,
      before: r.before_json ? (JSON.parse(r.before_json) as DashboardCardSpec) : null,
      after: r.after_json ? (JSON.parse(r.after_json) as DashboardCardSpec) : null,
      createdAt: r.created_at,
    }));
  } finally {
    db.close();
  }
}

export async function queryDashboardData(
  id: string,
  params?: { pageId?: string; useDraft?: boolean; filters?: DashboardFiltersSpec },
  opts?: DashboardsModuleOptions,
): Promise<
  | {
      ok: true;
      dashboardId: string;
      version: number;
      useDraft: boolean;
      fetchedAt: string;
      cards: Record<string, SourceQueryResult>;
    }
  | { ok: false; status: number; code: string; message: string }
> {
  const eff = getEffectiveOptions(opts);
  const dash = getDashboard(id, eff);
  if (!dash) {
    return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
  }

  const useDraft = Boolean(params?.useDraft && dash.draftSpec);
  const spec = useDraft ? dash.draftSpec! : dash.spec;
  const pages = params?.pageId
    ? spec.pages.filter((p) => p.id === params.pageId)
    : spec.pages;

  const cards: Record<string, SourceQueryResult> = {};
  const activeFilters = params?.filters ?? spec.filters;

  await Promise.all(
    pages.flatMap((page) =>
      page.cards.map(async (card) => {
        cards[card.id] = await resolvePulseDataSource(card.source, {
          ...eff,
          filters: activeFilters,
        });
      }),
    ),
  );

  return {
    ok: true,
    dashboardId: dash.id,
    version: dash.version,
    useDraft,
    fetchedAt: new Date(getNowMs(eff)).toISOString(),
    cards,
  };
}

// ── Render Telemetry Reports & 14d Pruning (F-119) ───────────────────────────

export function pruneDashboardReports(
  retentionDays = DASHBOARD_REPORT_RETENTION_DAYS,
  opts?: DashboardsModuleOptions,
): number {
  const eff = getEffectiveOptions(opts);
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoffIso = new Date(getNowMs(eff) - days * 86_400_000).toISOString();
  const db = openDashboardsDb(eff.stateDir);
  try {
    const res = db.query("DELETE FROM dashboard_reports WHERE created_at < ?").run(cutoffIso);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

export function recordDashboardReport(
  dashboardId: string,
  input: { status?: string; issues?: unknown },
  opts?: DashboardsModuleOptions,
): { ok: true; report: DashboardReportRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - DASHBOARD_REPORT_RETENTION_DAYS * 86_400_000).toISOString();

  const rawIssues = Array.isArray(input.issues) ? input.issues.slice(0, 60) : [];
  const issues: DashboardReportIssue[] = rawIssues
    .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === "object" && !Array.isArray(i))
    .map((i) => ({
      ...(typeof i.cardId === "string" && i.cardId.trim() ? { cardId: i.cardId.trim().slice(0, 64) } : {}),
      kind: typeof i.kind === "string" && i.kind.trim() ? i.kind.trim().slice(0, 40) : "unknown",
      ...(typeof i.message === "string" && i.message.trim() ? { message: i.message.trim().slice(0, 300) } : {}),
      ...(i.detail && typeof i.detail === "object" && !Array.isArray(i.detail)
        ? { detail: i.detail as Record<string, unknown> }
        : {}),
    }));

  const hasProblem = issues.some((i) => i.kind !== "drawn");
  const status =
    input.status === "error"
      ? "error"
      : input.status === "issues" || hasProblem
        ? "issues"
        : "ok";

  const db = openDashboardsDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const exists = db.query("SELECT id FROM dashboards WHERE id = ?").get(dashboardId);
      if (!exists) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Dashboard not found." };
      }

      db.query("DELETE FROM dashboard_reports WHERE created_at < ?").run(cutoffIso);

      const res = db
        .query(
          `INSERT INTO dashboard_reports (dashboard_id, status, issues_json, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(dashboardId, status, JSON.stringify(issues), nowIso);

      const reportId = Number(res.lastInsertRowid);
      db.exec("COMMIT;");
      return {
        ok: true,
        report: {
          id: reportId,
          dashboardId,
          status,
          issues,
          createdAt: nowIso,
        },
      };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function listDashboardReports(
  dashboardId: string,
  limit = 20,
  opts?: DashboardsModuleOptions,
): DashboardReportRecord[] | null {
  const eff = getEffectiveOptions(opts);
  const clampedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const db = openDashboardsDb(eff.stateDir);
  try {
    const exists = db.query("SELECT id FROM dashboards WHERE id = ?").get(dashboardId);
    if (!exists) return null;
    const rows = db
      .query(
        `SELECT id, dashboard_id, status, issues_json, created_at
         FROM dashboard_reports
         WHERE dashboard_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(dashboardId, clampedLimit) as Array<{
      id: number;
      dashboard_id: string;
      status: string;
      issues_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      dashboardId: r.dashboard_id,
      status: r.status,
      issues: JSON.parse(r.issues_json) as DashboardReportIssue[],
      createdAt: r.created_at,
    }));
  } finally {
    db.close();
  }
}

export async function checkDashboardHealth(
  dashboardId: string,
  opts?: DashboardsModuleOptions,
): Promise<{
  ok: boolean;
  dashboardId: string;
  version: number;
  hasDraft: boolean;
  latestReport: DashboardReportRecord | null;
  problemIssues: DashboardReportIssue[];
  sourceChecks: Array<{ cardId: string; sourceType: DashboardSourceType; ok: boolean; empty: boolean; error?: string }>;
} | null> {
  const eff = getEffectiveOptions(opts);
  const dash = getDashboard(dashboardId, eff);
  if (!dash) return null;
  const reports = listDashboardReports(dashboardId, 5, eff) ?? [];
  const latestReport = reports[0] ?? null;
  const problemIssues = (latestReport?.issues ?? []).filter((i) => i.kind !== "drawn");

  const sourceChecks: Array<{ cardId: string; sourceType: DashboardSourceType; ok: boolean; empty: boolean; error?: string }> = [];
  for (const page of dash.spec.pages) {
    for (const card of page.cards) {
      const res = await resolvePulseDataSource(card.source, eff);
      sourceChecks.push({
        cardId: card.id,
        sourceType: card.source.type,
        ok: res.ok,
        empty: res.empty,
        ...(res.error ? { error: res.error } : {}),
      });
    }
  }

  const ok =
    problemIssues.length === 0 &&
    latestReport?.status !== "error" &&
    sourceChecks.every((s) => s.ok);

  return {
    ok,
    dashboardId: dash.id,
    version: dash.version,
    hasDraft: dash.hasDraft,
    latestReport,
    problemIssues,
    sourceChecks,
  };
}

// ── MCP Tools & Operation Catalog (F-114, F-119, F-130, F-131) ───────────────

export function getDashboardsMcpTools(opts?: DashboardsModuleOptions): McpToolDef[] {
  return [
    {
      name: "dashboards_list",
      module: MODULE_NAME,
      description: "List custom LifeOS dashboards with lightweight card signatures (0 live queries).",
      write: false,
      inputSchema: { type: "object", properties: {} },
      async handler() {
        const dashboards = listDashboards(opts);
        const out = { dashboards, templates: DASHBOARD_TEMPLATES.map((t) => ({ id: t.id, title: t.title, signature: t.signature })) };
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
    {
      name: "dashboards_get",
      module: MODULE_NAME,
      description: "Read a dashboard specification, draft status, verification state, and version.",
      write: false,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      async handler(args) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const dash = id ? getDashboard(id, opts) : null;
        if (!dash) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Dashboard not found" }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ dashboard: dash }) }],
          structuredContent: { dashboard: dash },
        };
      },
    },
    {
      name: "dashboards_apply_ops",
      module: MODULE_NAME,
      description:
        "Apply up to 24 atomic dashboard operations via dashboard-editor. Defaults to asDraft: true when called via MCP.",
      write: true,
      inputSchema: {
        type: "object",
        required: ["id", "operations"],
        properties: {
          id: { type: "string" },
          operations: { type: "array", items: { type: "object" } },
          asDraft: { type: "boolean", default: true },
          summary: { type: "string" },
        },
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
        const asDraft = args.asDraft === undefined ? true : Boolean(args.asDraft);
        const res = applyOperationsToDashboard(
          id,
          {
            operations: args.operations,
            asDraft,
            author: "ai",
            summary: typeof args.summary === "string" ? args.summary : undefined,
          },
          eff,
        );
        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: res.code, message: res.message }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ dashboard: res.dashboard, isDraft: res.isDraft }) }],
          structuredContent: { dashboard: res.dashboard, isDraft: res.isDraft },
        };
      },
    },
    {
      name: "check_dashboard",
      module: MODULE_NAME,
      description:
        "Inspect latest client render telemetry reports (nan/empty_chart/labels_overlap/script_error) and live data source health for a dashboard.",
      write: false,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      async handler(args) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const report = id ? await checkDashboardHealth(id, opts) : null;
        if (!report) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Dashboard not found" }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(report) }],
          structuredContent: report,
        };
      },
    },
  ];
}

export function getDashboardsOperations(opts?: DashboardsModuleOptions): OperationDef[] {
  return [
    {
      id: "dashboards.list",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/dashboards",
      scope: "read",
      confirm: false,
      summary: "List custom dashboards with card signatures",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => ({ dashboards: listDashboards(opts) }),
    },
    {
      id: "dashboards.get",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/dashboards/:id",
      scope: "read",
      confirm: false,
      summary: "Get a custom dashboard by ID",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const dash = getDashboard(String(params.id ?? ""), opts);
        if (!dash) throw new OperationError("not_found", "Dashboard not found", 404);
        return { dashboard: dash };
      },
    },
    {
      id: "dashboards.create",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/dashboards",
      scope: "write",
      confirm: false,
      summary: "Create a dashboard from a starter template or validated spec",
      paramsSchema: {
        type: "object",
        properties: {
          templateId: { type: "string" },
          title: { type: "string" },
          spec: { type: "object" },
        },
      },
      handler: async (params) => {
        const res = createDashboard(
          {
            templateId: typeof params.templateId === "string" ? params.templateId : undefined,
            title: typeof params.title === "string" ? params.title : undefined,
            spec: params.spec,
          },
          opts,
        );
        if (!res.ok) throw new OperationError(res.code, res.message, res.status);
        return { dashboard: res.dashboard };
      },
    },
    {
      id: "dashboards.apply_ops",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/dashboards/:id/operations",
      scope: "write",
      confirm: false,
      summary: "Apply atomic operations to a dashboard (draft or published)",
      paramsSchema: {
        type: "object",
        required: ["id", "operations"],
        properties: {
          id: { type: "string" },
          operations: { type: "array" },
          asDraft: { type: "boolean" },
        },
      },
      handler: async (params, ctx) => {
        const res = applyOperationsToDashboard(
          String(params.id ?? ""),
          {
            operations: params.operations,
            asDraft: params.asDraft === undefined ? !ctx.interactive : Boolean(params.asDraft),
            author: ctx.via === "automation" ? "automation" : ctx.via === "mcp" ? "ai" : "user",
          },
          opts,
        );
        if (!res.ok) throw new OperationError(res.code, res.message, res.status);
        return { dashboard: res.dashboard, isDraft: res.isDraft };
      },
    },
    {
      id: "dashboards.publish",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/dashboards/:id/publish",
      scope: "write",
      confirm: true,
      summary: "Publish a pinned dashboard draft into the active published view",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const res = publishDashboard(String(params.id ?? ""), "user", opts);
        if (!res.ok) throw new OperationError(res.code, res.message, res.status);
        return { dashboard: res.dashboard, promotedDraft: res.promotedDraft };
      },
    },
    {
      id: "dashboards.check",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/dashboards/:id/reports",
      scope: "read",
      confirm: false,
      summary: "Check latest render telemetry reports and live data sources for a dashboard",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const report = await checkDashboardHealth(String(params.id ?? ""), opts);
        if (!report) throw new OperationError("not_found", "Dashboard not found", 404);
        return report;
      },
    },
  ];
}

// ── Pulse Module Lifecycle & HTTP Router ─────────────────────────────────────

export async function start(): Promise<void> {
  moduleState.running = true;
  moduleState.startedAt = new Date();
  const db = openDashboardsDb(moduleState.defaults.stateDir);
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
      allowedSources: ALLOWED_DASHBOARD_SOURCES.length,
      templates: DASHBOARD_TEMPLATES.length,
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

function isObserverRequest(req: Request): boolean {
  const raw = (req.headers.get("x-lifeos-observer") ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: DashboardsModuleOptions,
): Promise<Response | null> {
  if (pathname !== "/api/dashboards" && !pathname.startsWith("/api/dashboards/")) {
    return null;
  }

  const eff = getEffectiveOptions(opts);
  const method = req.method.toUpperCase();
  const actor = resolveActor(req);
  const readOnly = checkReadOnly(eff) || isObserverRequest(req);

  const rejectReadOnly = () =>
    errorResponse(403, "read_only_mode", "Pulse er i lesemodus. Endringer i dashbord er sperret.");

  // GET /api/dashboards/templates
  if (pathname === "/api/dashboards/templates") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    return jsonNoStore({
      templates: DASHBOARD_TEMPLATES,
      allowedSources: [...ALLOWED_DASHBOARD_SOURCES],
    });
  }

  // GET/POST /api/dashboards
  if (pathname === "/api/dashboards") {
    if (method === "GET" || method === "HEAD") {
      return jsonNoStore({
        dashboards: listDashboards(eff),
        templates: DASHBOARD_TEMPLATES.map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description,
          layout: t.layout,
          signature: t.signature,
        })),
      });
    }
    if (method === "POST") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, MAX_JSON_BODY_BYTES);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }

      const res = createDashboard(
        {
          templateId: typeof body.templateId === "string" ? body.templateId : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          spec: body.spec,
          importJson: body.importJson,
          author: body.author as DashboardAuthor | undefined,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      logOpsEvent({
        eventType: "dashboard.created",
        category: "dashboards",
        actor: actor.id,
        route: "/api/dashboards",
        detail: { dashboardId: res.dashboard.id },
        stateDir: eff.stateDir,
      });
      return jsonNoStore({ dashboard: res.dashboard }, 201);
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  const sub = pathname.slice("/api/dashboards/".length);
  const parts = sub.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts.length === 0) return null;

  const id = parts[0]!;

  // /api/dashboards/:id
  if (parts.length === 1) {
    if (method === "GET" || method === "HEAD") {
      const dash = getDashboard(id, eff);
      if (!dash) return errorResponse(404, "not_found", "Dashboard not found.");
      return jsonNoStore({ dashboard: dash });
    }
    if (method === "PATCH") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }
      const res = patchDashboardMetadata(
        id,
        {
          title: typeof body.title === "string" ? body.title : undefined,
          description:
            body.description === null || typeof body.description === "string"
              ? body.description
              : undefined,
          starred: typeof body.starred === "boolean" ? body.starred : undefined,
          discardDraft: body.discardDraft === true,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      return jsonNoStore({ dashboard: res.dashboard });
    }
    if (method === "DELETE") {
      if (readOnly) return rejectReadOnly();
      const deleted = deleteDashboard(id, eff);
      if (!deleted) return errorResponse(404, "not_found", "Dashboard not found.");
      return jsonNoStore({ deleted: true, id });
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  const verb = parts[1]!;

  // GET /api/dashboards/:id/export
  if (parts.length === 2 && verb === "export") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    if (readOnly) {
      return errorResponse(
        403,
        "read_only_mode",
        "Eksport av dashbord er sperret i lesemodus og observer-modus.",
      );
    }
    const dash = getDashboard(id, eff);
    if (!dash) return errorResponse(404, "not_found", "Dashboard not found.");
    const exported: ExportedDashboardTemplate = sanitizeSpecForTemplateExport(dash.spec);
    return jsonNoStore({ template: exported });
  }

  // POST /api/dashboards/:id/operations
  if (parts.length === 2 && verb === "operations") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
    }
    const res = applyOperationsToDashboard(
      id,
      {
        operations: body.operations,
        asDraft: body.asDraft === true,
        author: body.author as DashboardAuthor | undefined,
        summary: typeof body.summary === "string" ? body.summary : undefined,
      },
      eff,
    );
    if (!res.ok) {
      return errorResponse(
        res.status,
        res.code,
        res.message,
        res.opIndex !== undefined ? { opIndex: res.opIndex } : undefined,
      );
    }
    return jsonNoStore({
      dashboard: res.dashboard,
      appliedOpsCount: res.appliedOpsCount,
      isDraft: res.isDraft,
    });
  }

  // POST /api/dashboards/:id/publish
  if (parts.length === 2 && verb === "publish") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    const res = publishDashboard(id, "user", eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore({ dashboard: res.dashboard, promotedDraft: res.promotedDraft });
  }

  // POST /api/dashboards/:id/verify
  if (parts.length === 2 && verb === "verify") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    let verified = true;
    if (req.body) {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 8 * 1024);
      if (parsed.ok && parsed.data && typeof parsed.data === "object" && typeof parsed.data.verified === "boolean") {
        verified = parsed.data.verified;
      }
    }
    const res = verifyDashboard(id, actor.id, verified, eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore({ dashboard: res.dashboard });
  }

  // GET /api/dashboards/:id/versions
  if (parts.length === 2 && verb === "versions") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const versions = listDashboardVersions(id, eff);
    if (!versions) return errorResponse(404, "not_found", "Dashboard not found.");
    return jsonNoStore({ versions });
  }

  // POST /api/dashboards/:id/versions/:version/restore
  if (parts.length === 4 && verb === "versions" && parts[3] === "restore") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    const targetVersion = Number.parseInt(parts[2]!, 10);
    if (!Number.isInteger(targetVersion) || targetVersion < 1) {
      return errorResponse(400, "invalid_version", "Version must be a positive integer.");
    }
    const res = restoreDashboardVersion(id, targetVersion, "user", eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore({ dashboard: res.dashboard, restoredFromVersion: res.restoredFromVersion });
  }

  // POST /api/dashboards/:id/duplicate
  if (parts.length === 2 && verb === "duplicate") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    let customTitle: string | undefined;
    if (req.body) {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 16 * 1024);
      if (parsed.ok && parsed.data && typeof parsed.data === "object" && typeof parsed.data.title === "string") {
        customTitle = parsed.data.title;
      }
    }
    const res = duplicateDashboard(id, customTitle, eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore({ dashboard: res.dashboard }, 201);
  }

  // GET /api/dashboards/:id/cards/:cardId/history
  if (parts.length === 4 && verb === "cards" && parts[3] === "history") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const cardId = parts[2]!;
    const history = getCardHistory(id, cardId, eff);
    if (!history) return errorResponse(404, "not_found", "Dashboard not found.");
    return jsonNoStore({ dashboardId: id, cardId, history });
  }

  // POST /api/dashboards/:id/sources/test
  if (parts.length === 3 && verb === "sources" && parts[2] === "test") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const dash = getDashboard(id, eff);
    if (!dash) return errorResponse(404, "not_found", "Dashboard not found.");
    const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
    }

    let sourceToTest: unknown = body.source;
    if (!sourceToTest && typeof body.cardId === "string") {
      const card = dash.spec.pages.flatMap((p) => p.cards).find((c) => c.id === body.cardId);
      if (!card) return errorResponse(404, "card_not_found", `Card '${body.cardId}' not found.`);
      sourceToTest = card.source;
    }

    const result = await testDashboardSource(sourceToTest, { ...eff, filters: dash.spec.filters });
    return jsonNoStore({ test: result }, result.ok ? 200 : 400);
  }

  // POST /api/dashboards/:id/query
  if (parts.length === 2 && verb === "query") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    let pageId: string | undefined;
    let useDraft = false;
    let filters: DashboardFiltersSpec | undefined;
    if (req.body) {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 32 * 1024);
      if (parsed.ok && parsed.data && typeof parsed.data === "object") {
        if (typeof parsed.data.pageId === "string") pageId = parsed.data.pageId;
        if (parsed.data.useDraft === true && !readOnly) useDraft = true;
        if (parsed.data.filters && typeof parsed.data.filters === "object") {
          filters = parsed.data.filters as DashboardFiltersSpec;
        }
      }
    }
    const res = await queryDashboardData(id, { pageId, useDraft, filters }, eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore(res);
  }

  // GET/POST /api/dashboards/:id/reports
  if (parts.length === 2 && verb === "reports") {
    if (method === "GET" || method === "HEAD") {
      const reports = listDashboardReports(id, 30, eff);
      if (!reports) return errorResponse(404, "not_found", "Dashboard not found.");
      return jsonNoStore({ dashboardId: id, reports });
    }
    if (method === "POST") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }
      const res = recordDashboardReport(
        id,
        {
          status: typeof body.status === "string" ? body.status : undefined,
          issues: body.issues,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      return jsonNoStore({ report: res.report }, 201);
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  return null;
}
