/**
 * Interactive Workshop Sandbox Backend Module (`F-123` – `F-128`).
 *
 * Stored in `${stateDir}/ai-studio.sqlite` (WAL, `foreign_keys = ON`, `BEGIN IMMEDIATE`).
 *
 * Security invariants:
 *   - Every module compiles via `Bun.Transpiler` + static `CodeFindings` escape
 *     scanner (`lib/workshop-compiler.ts`); only `"workshop"` and `"kit"` imports
 *     are permitted.
 *   - Versioned scripts at `GET /api/workshop/scripts/:module/:version.js` require
 *     a valid HMAC signature and are served with immutable caching plus strict
 *     opaque-origin sandbox CSP (`sandbox allow-scripts; default-src 'none';
 *     connect-src 'none'; script-src 'self'; style-src 'unsafe-inline'`).
 *   - `good_version` is ONLY promoted when a zero-issue render report (`ok: true`,
 *     no error, 0 design-lint issues: `hex-colour`, `heavy-font`, `small-text`,
 *     `empty`, `overflow`) is recorded via `POST /api/workshop/:id/reports`.
 *   - `POST /api/workshop/:id/data` is strictly read-only (allowed in read-only mode),
 *     restricted to allowed Pulse data sources, and capped at
 *     `MAX_DATA_SOURCES_PER_CALL` (12) per request.
 *   - All mutations route through `CommandRunner` (`BEGIN IMMEDIATE` + optimistic
 *     `expectedRevision` -> `409 Conflict`) and are blocked in read-only mode.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveActor } from "../lib/actor";
import { loadKeyRing, resolvePulseStateDir, type KeyRing } from "../lib/crypto";
import {
  ALLOWED_DASHBOARD_SOURCES,
  isAllowedDashboardSource,
  type DashboardCardSource,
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
import {
  MODULE_SLUG_RE,
  WORKSHOP_COMMAND_CATALOG,
  collectModuleSlugs,
  runWorkshopCommandInDb,
  validateWorkshopLayout,
  type WorkshopCommandInput,
  type WorkshopDbRow,
  type WorkshopNode,
} from "../lib/workshop-commands";
import {
  buildSignedScriptUrl,
  compileWorkshopModule,
  verifyWorkshopScriptSignature,
  type CodeFinding,
} from "../lib/workshop-compiler";
import {
  MAX_DATA_SOURCES_PER_CALL,
  MAX_LAYOUT_BYTES,
  MAX_MODULE_BYTES,
  MAX_RECIPE_BYTES,
  MAX_REPORTS_PER_REQUEST,
  MAX_REPORTS_RETAINED,
  REPORT_RETENTION_DAYS,
  WORKSHOP_LIMITS,
} from "../workshop/limits";
import {
  STARTER_MODULES,
  WORKSHOP_STARTER_TEMPLATES,
  buildClonedModuleRecipe,
  findWorkshopTemplate,
} from "../workshop/starter-modules";
import {
  resolvePulseDataSource,
  type DashboardsModuleOptions,
  type SourceQueryResult,
} from "./dashboards";

const MODULE_NAME = "workshop";

export const WORKSHOP_SCRIPT_CSP =
  "sandbox allow-scripts; default-src 'none'; connect-src 'none'; script-src 'self'; style-src 'unsafe-inline'";
export const WORKSHOP_SCRIPT_CACHE_CONTROL = "public, max-age=31536000, immutable";

export const KNOWN_DESIGN_LINT_KINDS = [
  "hex-colour",
  "heavy-font",
  "small-text",
  "empty",
  "overflow",
  "script-error",
] as const;

export interface WorkshopModuleOptions {
  stateDir?: string;
  keyRing?: KeyRing;
  dashboardsOpts?: DashboardsModuleOptions;
  readOnlyFn?: () => boolean;
  nowFn?: () => number;
}

export interface WorkshopModuleRecord {
  slug: string;
  name: string;
  description: string | null;
  readonly: boolean;
  activeVersion: number;
  goodVersion: number | null;
  recipeMd: string | null;
  defaultProps: Record<string, unknown> | null;
  clonedFrom: string | null;
  contentSha256: string;
  scriptUrl: string;
  goodScriptUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkshopRecord {
  id: string;
  title: string;
  description: string | null;
  layout: WorkshopNode;
  revision: number;
  safeMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkshopRenderIssue {
  kind: string;
  message: string;
  selector?: string;
}

export interface WorkshopRenderReportInput {
  blockId: string;
  moduleSlug: string;
  moduleVersion: number;
  ok: boolean;
  issues?: WorkshopRenderIssue[];
  error?: { message?: string; line?: number; column?: number } | null;
  snapshot?: Record<string, unknown> | null;
}

export interface WorkshopRenderReportRecord {
  id: number;
  workshopId: string;
  blockId: string;
  moduleSlug: string;
  moduleVersion: number;
  ok: boolean;
  issues: WorkshopRenderIssue[];
  error: Record<string, unknown> | null;
  snapshot: Record<string, unknown> | null;
  createdAt: string;
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  defaults: WorkshopModuleOptions;
} = {
  running: false,
  startedAt: null,
  defaults: {},
};

export function configureWorkshopModule(opts: WorkshopModuleOptions): void {
  moduleState.defaults = { ...opts };
}

export function resetWorkshopModuleForTest(): void {
  moduleState.defaults = {};
}

function getEffectiveOptions(opts?: WorkshopModuleOptions): WorkshopModuleOptions {
  return {
    ...moduleState.defaults,
    ...opts,
  };
}

function checkReadOnly(opts: WorkshopModuleOptions): boolean {
  return opts.readOnlyFn ? opts.readOnlyFn() : isReadOnly();
}

function getNowMs(opts: WorkshopModuleOptions): number {
  return opts.nowFn ? opts.nowFn() : Date.now();
}

function getKeyRing(opts: WorkshopModuleOptions): KeyRing {
  return opts.keyRing ?? loadKeyRing({ stateDir: opts.stateDir });
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

// ── SQLite Schema & Starter Module Seeding ───────────────────────────────────

let cachedCompiledStarters: Array<{
  slug: string;
  name: string;
  description: string;
  defaultPropsJson: string;
  recipeMd: string;
  sourceTs: string;
  compiledJs: string;
  contentSha256: string;
}> | null = null;

function getCompiledStarters() {
  if (cachedCompiledStarters) return cachedCompiledStarters;
  cachedCompiledStarters = STARTER_MODULES.map((starter) => {
    const compiled = compileWorkshopModule(starter.code);
    if (!compiled.ok) {
      throw new Error(
        `Shipped starter module '${starter.slug}' failed compilation: ${compiled.message}`,
      );
    }
    return {
      slug: starter.slug,
      name: starter.name,
      description: starter.description,
      defaultPropsJson: JSON.stringify(starter.defaultProps),
      recipeMd: starter.recipeMd,
      sourceTs: starter.code,
      compiledJs: compiled.compiledJs,
      contentSha256: compiled.contentSha256,
    };
  });
  return cachedCompiledStarters;
}

export function openWorkshopDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir ?? moduleState.defaults.stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ai-studio.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS workshops (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      layout_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      safe_mode INTEGER NOT NULL DEFAULT 0,
      history_json TEXT NOT NULL DEFAULT '{"undo":[],"redo":[]}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workshop_modules (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      readonly INTEGER NOT NULL DEFAULT 0,
      active_version INTEGER NOT NULL DEFAULT 1,
      good_version INTEGER,
      recipe_md TEXT,
      default_props_json TEXT,
      cloned_from TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workshop_module_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      module_slug TEXT NOT NULL REFERENCES workshop_modules(slug) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      source_ts TEXT NOT NULL,
      compiled_js TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      findings_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      UNIQUE(module_slug, version)
    );

    CREATE TABLE IF NOT EXISTS workshop_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workshop_id TEXT NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
      block_id TEXT NOT NULL,
      module_slug TEXT NOT NULL,
      module_version INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      issues_json TEXT NOT NULL DEFAULT '[]',
      error_json TEXT,
      snapshot_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workshop_reports_ws_created
      ON workshop_reports(workshop_id, created_at DESC);
  `);

  seedStarterModules(db);
  return db;
}

function seedStarterModules(db: Database): void {
  const countRow = db
    .query("SELECT COUNT(*) AS cnt FROM workshop_modules WHERE readonly = 1")
    .get() as { cnt: number };
  if (Number(countRow.cnt) >= STARTER_MODULES.length) return;

  const starters = getCompiledStarters();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const s of starters) {
      db.query(
        `INSERT OR IGNORE INTO workshop_modules
           (slug, name, description, readonly, active_version, good_version, recipe_md, default_props_json, cloned_from, created_at, updated_at)
         VALUES (?, ?, ?, 1, 1, 1, ?, ?, NULL, ?, ?)`,
      ).run(s.slug, s.name, s.description, s.recipeMd, s.defaultPropsJson, nowIso, nowIso);

      db.query(
        `INSERT OR IGNORE INTO workshop_module_versions
           (module_slug, version, source_ts, compiled_js, content_sha256, findings_json, created_at)
         VALUES (?, 1, ?, ?, ?, '[]', ?)`,
      ).run(s.slug, s.sourceTs, s.compiledJs, s.contentSha256, nowIso);
    }
    db.exec("COMMIT;");
  } catch (err) {
    try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
    throw err;
  }
}

function mapWorkshopRow(row: WorkshopDbRow): WorkshopRecord {
  let undoCount = 0;
  let redoCount = 0;
  try {
    const h = JSON.parse(row.history_json) as { undo?: unknown[]; redo?: unknown[] };
    undoCount = Array.isArray(h.undo) ? h.undo.length : 0;
    redoCount = Array.isArray(h.redo) ? h.redo.length : 0;
  } catch {
    /* ignore */
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    layout: JSON.parse(row.layout_json) as WorkshopNode,
    revision: row.revision,
    safeMode: row.safe_mode === 1,
    canUndo: undoCount > 0,
    canRedo: redoCount > 0,
    undoCount,
    redoCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface JoinedModuleRow {
  slug: string;
  name: string;
  description: string | null;
  readonly: number;
  active_version: number;
  good_version: number | null;
  recipe_md: string | null;
  default_props_json: string | null;
  cloned_from: string | null;
  created_at: string;
  updated_at: string;
  active_sha256: string;
  good_sha256: string | null;
}

function mapModuleRow(row: JoinedModuleRow, opts: WorkshopModuleOptions): WorkshopModuleRecord {
  const ring = getKeyRing(opts);
  const scriptUrl = buildSignedScriptUrl(row.slug, row.active_version, row.active_sha256, {
    keyRing: ring,
  });
  const goodScriptUrl =
    row.good_version !== null && row.good_sha256
      ? buildSignedScriptUrl(row.slug, row.good_version, row.good_sha256, { keyRing: ring })
      : null;

  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    readonly: row.readonly === 1,
    activeVersion: row.active_version,
    goodVersion: row.good_version,
    recipeMd: row.recipe_md,
    defaultProps: row.default_props_json
      ? (JSON.parse(row.default_props_json) as Record<string, unknown>)
      : null,
    clonedFrom: row.cloned_from,
    contentSha256: row.active_sha256,
    scriptUrl,
    goodScriptUrl,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_JOINED_MODULES = `
  SELECT
    m.slug, m.name, m.description, m.readonly, m.active_version, m.good_version,
    m.recipe_md, m.default_props_json, m.cloned_from, m.created_at, m.updated_at,
    va.content_sha256 AS active_sha256,
    vg.content_sha256 AS good_sha256
  FROM workshop_modules m
  JOIN workshop_module_versions va
    ON va.module_slug = m.slug AND va.version = m.active_version
  LEFT JOIN workshop_module_versions vg
    ON vg.module_slug = m.slug AND vg.version = m.good_version
`;

// ── Core Domain Operations ───────────────────────────────────────────────────

export function listWorkshops(opts?: WorkshopModuleOptions): WorkshopRecord[] {
  const eff = getEffectiveOptions(opts);
  const db = openWorkshopDb(eff.stateDir);
  try {
    const rows = db
      .query(
        `SELECT id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at
         FROM workshops ORDER BY updated_at DESC`,
      )
      .all() as WorkshopDbRow[];
    return rows.map(mapWorkshopRow);
  } finally {
    db.close();
  }
}

export function getWorkshop(
  id: string,
  opts?: WorkshopModuleOptions,
): { workshop: WorkshopRecord; modules: Record<string, WorkshopModuleRecord> } | null {
  const eff = getEffectiveOptions(opts);
  const db = openWorkshopDb(eff.stateDir);
  try {
    const row = db
      .query(
        `SELECT id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at
         FROM workshops WHERE id = ?`,
      )
      .get(id) as WorkshopDbRow | null;
    if (!row) return null;
    const workshop = mapWorkshopRow(row);
    const usedSlugs = Array.from(collectModuleSlugs(workshop.layout));
    const modules: Record<string, WorkshopModuleRecord> = {};
    for (const slug of usedSlugs) {
      const mRow = db
        .query(`${SELECT_JOINED_MODULES} WHERE m.slug = ?`)
        .get(slug) as JoinedModuleRow | null;
      if (mRow) {
        modules[slug] = mapModuleRow(mRow, eff);
      }
    }
    return { workshop, modules };
  } finally {
    db.close();
  }
}

export function createWorkshop(
  input: { templateId?: string; title?: string; description?: string; layout?: unknown },
  opts?: WorkshopModuleOptions,
): { ok: true; workshop: WorkshopRecord } | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  let title = typeof input.title === "string" ? input.title.trim().slice(0, 120) : "";
  let description: string | null =
    typeof input.description === "string" && input.description.trim()
      ? input.description.trim().slice(0, 1000)
      : null;
  let candidateLayout: unknown = input.layout;

  if (candidateLayout === undefined) {
    const tplId = input.templateId?.trim() || "blank-canvas";
    const tpl = findWorkshopTemplate(tplId);
    if (!tpl) {
      return {
        ok: false,
        status: 404,
        code: "template_not_found",
        message: `Unknown workshop template '${tplId}'.`,
      };
    }
    candidateLayout = JSON.parse(JSON.stringify(tpl.layout));
    if (!title) title = tpl.title;
    if (!description) description = tpl.description;
  }

  if (!title) title = "Nytt verksted";

  const validated = validateWorkshopLayout(candidateLayout);
  if (!validated.ok) {
    return { ok: false, status: 400, code: validated.code, message: validated.message };
  }

  const id = randomUUID();
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openWorkshopDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      // Ensure referenced modules exist
      for (const slug of collectModuleSlugs(validated.layout)) {
        const exists = db.query("SELECT slug FROM workshop_modules WHERE slug = ?").get(slug);
        if (!exists) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 404,
            code: "module_not_found",
            message: `Referenced workshop module '${slug}' does not exist.`,
          };
        }
      }

      db.query(
        `INSERT INTO workshops (id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 0, '{"undo":[],"redo":[]}', ?, ?)`,
      ).run(id, title, description, JSON.stringify(validated.layout), nowIso, nowIso);

      const row = db
        .query(
          `SELECT id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at
           FROM workshops WHERE id = ?`,
        )
        .get(id) as WorkshopDbRow;
      db.exec("COMMIT;");
      return { ok: true, workshop: mapWorkshopRow(row) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function deleteWorkshop(id: string, opts?: WorkshopModuleOptions): boolean {
  const eff = getEffectiveOptions(opts);
  const db = openWorkshopDb(eff.stateDir);
  try {
    const res = db.query("DELETE FROM workshops WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  } finally {
    db.close();
  }
}

export function listWorkshopModules(opts?: WorkshopModuleOptions): WorkshopModuleRecord[] {
  const eff = getEffectiveOptions(opts);
  const db = openWorkshopDb(eff.stateDir);
  try {
    const rows = db
      .query(`${SELECT_JOINED_MODULES} ORDER BY m.readonly DESC, m.slug ASC`)
      .all() as JoinedModuleRow[];
    return rows.map((r) => mapModuleRow(r, eff));
  } finally {
    db.close();
  }
}

export function cloneWorkshopModule(
  sourceSlug: string,
  input: { newSlug?: string; name?: string },
  opts?: WorkshopModuleOptions,
):
  | { ok: true; module: WorkshopModuleRecord }
  | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const cleanSource = sourceSlug.trim();
  const newSlug =
    typeof input.newSlug === "string" && input.newSlug.trim()
      ? input.newSlug.trim().toLowerCase()
      : `${cleanSource}-${randomUUID().replace(/-/g, "").slice(0, 6)}`;

  if (!MODULE_SLUG_RE.test(newSlug)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_module_slug",
      message: `Invalid module slug '${newSlug}'.`,
    };
  }

  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openWorkshopDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const sourceMod = db
        .query(
          `SELECT slug, name, description, active_version, recipe_md, default_props_json
           FROM workshop_modules WHERE slug = ?`,
        )
        .get(cleanSource) as {
        slug: string;
        name: string;
        description: string | null;
        active_version: number;
        recipe_md: string | null;
        default_props_json: string | null;
      } | null;
      if (!sourceMod) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "module_not_found", message: `Module '${cleanSource}' not found.` };
      }

      if (db.query("SELECT slug FROM workshop_modules WHERE slug = ?").get(newSlug)) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 409, code: "module_exists", message: `Module '${newSlug}' already exists.` };
      }

      const verRow = db
        .query(
          `SELECT source_ts, compiled_js, content_sha256
           FROM workshop_module_versions
           WHERE module_slug = ? AND version = ?`,
        )
        .get(cleanSource, sourceMod.active_version) as {
        source_ts: string;
        compiled_js: string;
        content_sha256: string;
      };

      const newName =
        typeof input.name === "string" && input.name.trim()
          ? input.name.trim().slice(0, 80)
          : `${sourceMod.name} (kopi)`;
      const recipeMd = buildClonedModuleRecipe(
        { slug: sourceMod.slug, name: sourceMod.name, recipeMd: sourceMod.recipe_md },
        newSlug,
        newName,
      );

      db.query(
        `INSERT INTO workshop_modules
           (slug, name, description, readonly, active_version, good_version, recipe_md, default_props_json, cloned_from, created_at, updated_at)
         VALUES (?, ?, ?, 0, 1, 1, ?, ?, ?, ?, ?)`,
      ).run(
        newSlug,
        newName,
        sourceMod.description,
        recipeMd,
        sourceMod.default_props_json,
        cleanSource,
        nowIso,
        nowIso,
      );

      db.query(
        `INSERT INTO workshop_module_versions
           (module_slug, version, source_ts, compiled_js, content_sha256, findings_json, created_at)
         VALUES (?, 1, ?, ?, ?, '[]', ?)`,
      ).run(newSlug, verRow.source_ts, verRow.compiled_js, verRow.content_sha256, nowIso);

      const joined = db
        .query(`${SELECT_JOINED_MODULES} WHERE m.slug = ?`)
        .get(newSlug) as JoinedModuleRow;
      db.exec("COMMIT;");
      return { ok: true, module: mapModuleRow(joined, eff) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function updateWorkshopModuleCode(
  slug: string,
  input: { code: string; name?: string; description?: string; recipeMd?: string },
  opts?: WorkshopModuleOptions,
):
  | { ok: true; module: WorkshopModuleRecord; version: number }
  | { ok: false; status: number; code: string; message: string; findings?: CodeFinding[] } {
  const eff = getEffectiveOptions(opts);
  const cleanSlug = slug.trim();

  if (typeof input.recipeMd === "string" && Buffer.byteLength(input.recipeMd, "utf-8") > MAX_RECIPE_BYTES) {
    return {
      ok: false,
      status: 400,
      code: "recipe_too_large",
      message: `RECIPE.md exceeds MAX_RECIPE_BYTES (${MAX_RECIPE_BYTES}).`,
    };
  }

  const compiled = compileWorkshopModule(input.code);
  if (!compiled.ok) {
    return {
      ok: false,
      status: 422,
      code: compiled.code,
      message: compiled.message,
      findings: compiled.findings,
    };
  }

  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openWorkshopDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = db
        .query("SELECT slug, name, description, readonly, active_version, recipe_md FROM workshop_modules WHERE slug = ?")
        .get(cleanSlug) as {
        slug: string;
        name: string;
        description: string | null;
        readonly: number;
        active_version: number;
        recipe_md: string | null;
      } | null;

      if (!existing) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "module_not_found", message: `Module '${cleanSlug}' not found.` };
      }

      if (existing.readonly === 1) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 403,
          code: "readonly_module",
          message: `Starter module '${cleanSlug}' is read-only. Clone it first.`,
        };
      }

      const nextVer = existing.active_version + 1;
      const nextName = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 80) : existing.name;
      const nextDesc =
        input.description !== undefined
          ? (input.description.trim().slice(0, 500) || null)
          : existing.description;
      const nextRecipe = input.recipeMd !== undefined ? input.recipeMd : existing.recipe_md;

      db.query(
        `INSERT INTO workshop_module_versions
           (module_slug, version, source_ts, compiled_js, content_sha256, findings_json, created_at)
         VALUES (?, ?, ?, ?, ?, '[]', ?)`,
      ).run(cleanSlug, nextVer, input.code, compiled.compiledJs, compiled.contentSha256, nowIso);

      // good_version stays untouched until a 0-issue render report confirms nextVer!
      db.query(
        `UPDATE workshop_modules
         SET name = ?, description = ?, active_version = ?, recipe_md = ?, updated_at = ?
         WHERE slug = ?`,
      ).run(nextName, nextDesc, nextVer, nextRecipe, nowIso, cleanSlug);

      const joined = db
        .query(`${SELECT_JOINED_MODULES} WHERE m.slug = ?`)
        .get(cleanSlug) as JoinedModuleRow;
      db.exec("COMMIT;");
      return { ok: true, module: mapModuleRow(joined, eff), version: nextVer };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function executeWorkshopCommand(
  workshopId: string,
  input: WorkshopCommandInput,
  opts?: WorkshopModuleOptions,
) {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openWorkshopDb(eff.stateDir);
  try {
    const res = runWorkshopCommandInDb(db, workshopId, input, nowIso);
    if (!res.ok) return res;
    return {
      ok: true as const,
      workshop: mapWorkshopRow(res.workshop),
      command: res.command,
      effect: res.effect,
    };
  } finally {
    db.close();
  }
}

// ── Read-Only Sandbox Data Bridge (POST /api/workshop/:id/data) ──────────────

export async function fetchWorkshopBridgeData(
  workshopId: string,
  requests: unknown,
  opts?: WorkshopModuleOptions,
): Promise<
  | {
      ok: true;
      workshopId: string;
      fetchedAt: string;
      results: Array<SourceQueryResult & { id?: string }>;
    }
  | { ok: false; status: number; code: string; message: string }
> {
  const eff = getEffectiveOptions(opts);
  const found = getWorkshop(workshopId, eff);
  if (!found) {
    return { ok: false, status: 404, code: "not_found", message: "Workshop not found." };
  }

  if (!Array.isArray(requests) || requests.length === 0) {
    return { ok: false, status: 400, code: "empty_requests", message: "requests must be a non-empty array." };
  }

  if (requests.length > MAX_DATA_SOURCES_PER_CALL) {
    return {
      ok: false,
      status: 400,
      code: "too_many_sources",
      message: `At most ${MAX_DATA_SOURCES_PER_CALL} data sources may be requested per call.`,
    };
  }

  const parsedReqs: Array<{ id?: string; source: DashboardCardSource }> = [];
  for (let i = 0; i < requests.length; i++) {
    const item = requests[i];
    if (!isPlainRecord(item)) {
      return { ok: false, status: 400, code: "invalid_request", message: `Request at index ${i} must be an object.` };
    }
    const sourceType = item.source;
    if (!isAllowedDashboardSource(sourceType)) {
      return {
        ok: false,
        status: 400,
        code: "disallowed_source",
        message: `Disallowed Pulse data source '${String(sourceType ?? "")}'.`,
      };
    }
    const query = isPlainRecord(item.query) ? item.query : undefined;
    const content = sourceType === "markdown.note" && typeof item.content === "string" ? item.content : undefined;
    parsedReqs.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 64) : undefined,
      source: {
        type: sourceType,
        ...(query ? { query } : {}),
        ...(content !== undefined ? { content } : {}),
      },
    });
  }

  const dashOpts: DashboardsModuleOptions = {
    stateDir: eff.stateDir,
    nowFn: eff.nowFn,
    readOnlyFn: eff.readOnlyFn,
    ...(eff.dashboardsOpts ?? {}),
  };

  const results = await Promise.all(
    parsedReqs.map(async (r) => {
      const data = await resolvePulseDataSource(r.source, dashOpts);
      return {
        ...(r.id ? { id: r.id } : {}),
        ...data,
      };
    }),
  );

  return {
    ok: true,
    workshopId,
    fetchedAt: new Date(getNowMs(eff)).toISOString(),
    results,
  };
}

// ── Render Reports, Design Lint & `good_version` Promotion (F-128) ───────────

export function recordWorkshopReports(
  workshopId: string,
  rawReports: unknown,
  opts?: WorkshopModuleOptions,
):
  | {
      ok: true;
      recorded: WorkshopRenderReportRecord[];
      promotedModules: Array<{ slug: string; goodVersion: number }>;
    }
  | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  const list = Array.isArray(rawReports) ? rawReports : isPlainRecord(rawReports) ? [rawReports] : [];
  if (list.length === 0) {
    return { ok: false, status: 400, code: "empty_reports", message: "reports must be a non-empty array." };
  }
  if (list.length > MAX_REPORTS_PER_REQUEST) {
    return {
      ok: false,
      status: 400,
      code: "too_many_reports",
      message: `At most ${MAX_REPORTS_PER_REQUEST} reports may be submitted per request.`,
    };
  }

  const normalized: WorkshopRenderReportInput[] = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!isPlainRecord(r)) {
      return { ok: false, status: 400, code: "invalid_report", message: `Report at index ${i} must be an object.` };
    }
    const blockId = typeof r.blockId === "string" ? r.blockId.trim().slice(0, 64) : "";
    const moduleSlug = typeof r.moduleSlug === "string" ? r.moduleSlug.trim() : "";
    const moduleVersion = Number(r.moduleVersion);
    if (!blockId || !MODULE_SLUG_RE.test(moduleSlug) || !Number.isInteger(moduleVersion) || moduleVersion < 1) {
      return {
        ok: false,
        status: 400,
        code: "invalid_report_fields",
        message: `Report at index ${i} requires valid blockId, moduleSlug, and integer moduleVersion >= 1.`,
      };
    }

    const rawIssues = Array.isArray(r.issues) ? r.issues.slice(0, 50) : [];
    const issues: WorkshopRenderIssue[] = rawIssues
      .filter((item): item is Record<string, unknown> => isPlainRecord(item))
      .map((item) => ({
        kind: typeof item.kind === "string" && item.kind.trim() ? item.kind.trim().slice(0, 40) : "unknown",
        message: typeof item.message === "string" ? item.message.trim().slice(0, 300) : "Design lint issue",
        ...(typeof item.selector === "string" && item.selector.trim()
          ? { selector: item.selector.trim().slice(0, 120) }
          : {}),
      }));

    const errorObj = isPlainRecord(r.error) ? r.error : null;
    const snapshotObj = isPlainRecord(r.snapshot) ? r.snapshot : null;

    normalized.push({
      blockId,
      moduleSlug,
      moduleVersion,
      ok: Boolean(r.ok) && !errorObj && issues.length === 0,
      issues,
      error: errorObj,
      snapshot: snapshotObj,
    });
  }

  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - REPORT_RETENTION_DAYS * 86_400_000).toISOString();

  const db = openWorkshopDb(eff.stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const wsExists = db.query("SELECT id FROM workshops WHERE id = ?").get(workshopId);
      if (!wsExists) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Workshop not found." };
      }

      const recorded: WorkshopRenderReportRecord[] = [];
      const promotedModules: Array<{ slug: string; goodVersion: number }> = [];

      for (const rep of normalized) {
        const ins = db
          .query(
            `INSERT INTO workshop_reports
               (workshop_id, block_id, module_slug, module_version, ok, issues_json, error_json, snapshot_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            workshopId,
            rep.blockId,
            rep.moduleSlug,
            rep.moduleVersion,
            rep.ok ? 1 : 0,
            JSON.stringify(rep.issues ?? []),
            rep.error ? JSON.stringify(rep.error) : null,
            rep.snapshot ? JSON.stringify(rep.snapshot) : null,
            nowIso,
          );

        recorded.push({
          id: Number(ins.lastInsertRowid),
          workshopId,
          blockId: rep.blockId,
          moduleSlug: rep.moduleSlug,
          moduleVersion: rep.moduleVersion,
          ok: rep.ok,
          issues: rep.issues ?? [],
          error: rep.error ?? null,
          snapshot: rep.snapshot ?? null,
          createdAt: nowIso,
        });

        // CRITICAL INVARIANT (F-128): Promote good_version ONLY on a zero-issue clean report!
        const isZeroIssueClean = rep.ok && !rep.error && (rep.issues?.length ?? 0) === 0;
        if (isZeroIssueClean) {
          const verExists = db
            .query(
              `SELECT version FROM workshop_module_versions
               WHERE module_slug = ? AND version = ?`,
            )
            .get(rep.moduleSlug, rep.moduleVersion);
          if (verExists) {
            const modRow = db
              .query("SELECT good_version FROM workshop_modules WHERE slug = ?")
              .get(rep.moduleSlug) as { good_version: number | null } | null;
            if (modRow && (modRow.good_version === null || rep.moduleVersion > modRow.good_version)) {
              db.query(
                `UPDATE workshop_modules SET good_version = ?, updated_at = ? WHERE slug = ?`,
              ).run(rep.moduleVersion, nowIso, rep.moduleSlug);
              promotedModules.push({ slug: rep.moduleSlug, goodVersion: rep.moduleVersion });
            }
          }
        }
      }

      // Prune expired reports (> 14d) and enforce MAX_REPORTS_RETAINED per workshop
      db.query("DELETE FROM workshop_reports WHERE created_at < ?").run(cutoffIso);
      db.query(
        `DELETE FROM workshop_reports
         WHERE workshop_id = ?
           AND id NOT IN (
             SELECT id FROM workshop_reports
             WHERE workshop_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
      ).run(workshopId, workshopId, MAX_REPORTS_RETAINED);

      db.exec("COMMIT;");
      return { ok: true, recorded, promotedModules };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function listWorkshopReports(
  workshopId: string,
  limit = 30,
  opts?: WorkshopModuleOptions,
): WorkshopRenderReportRecord[] | null {
  const eff = getEffectiveOptions(opts);
  const clamped = Math.min(MAX_REPORTS_RETAINED, Math.max(1, Math.floor(limit)));
  const db = openWorkshopDb(eff.stateDir);
  try {
    const exists = db.query("SELECT id FROM workshops WHERE id = ?").get(workshopId);
    if (!exists) return null;
    const rows = db
      .query(
        `SELECT id, workshop_id, block_id, module_slug, module_version, ok,
                issues_json, error_json, snapshot_json, created_at
         FROM workshop_reports
         WHERE workshop_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(workshopId, clamped) as Array<{
      id: number;
      workshop_id: string;
      block_id: string;
      module_slug: string;
      module_version: number;
      ok: number;
      issues_json: string;
      error_json: string | null;
      snapshot_json: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      workshopId: r.workshop_id,
      blockId: r.block_id,
      moduleSlug: r.module_slug,
      moduleVersion: r.module_version,
      ok: r.ok === 1,
      issues: JSON.parse(r.issues_json) as WorkshopRenderIssue[],
      error: r.error_json ? (JSON.parse(r.error_json) as Record<string, unknown>) : null,
      snapshot: r.snapshot_json ? (JSON.parse(r.snapshot_json) as Record<string, unknown>) : null,
      createdAt: r.created_at,
    }));
  } finally {
    db.close();
  }
}

// ── Immutable Signed Script Serving ──────────────────────────────────────────

export function getCompiledModuleScript(
  slug: string,
  version: number,
  sig: string | null,
  opts?: WorkshopModuleOptions,
):
  | { ok: true; compiledJs: string; contentSha256: string }
  | { ok: false; status: number; code: string; message: string } {
  const eff = getEffectiveOptions(opts);
  if (!MODULE_SLUG_RE.test(slug) || !Number.isInteger(version) || version < 1) {
    return { ok: false, status: 404, code: "script_not_found", message: "Script not found." };
  }

  const db = openWorkshopDb(eff.stateDir);
  try {
    const row = db
      .query(
        `SELECT compiled_js, content_sha256
         FROM workshop_module_versions
         WHERE module_slug = ? AND version = ?`,
      )
      .get(slug, version) as { compiled_js: string; content_sha256: string } | null;

    if (!row) {
      return { ok: false, status: 404, code: "script_not_found", message: "Script version not found." };
    }

    if (
      !sig ||
      !verifyWorkshopScriptSignature(slug, version, row.content_sha256, sig, {
        keyRing: getKeyRing(eff),
      })
    ) {
      return {
        ok: false,
        status: 403,
        code: "invalid_signature",
        message: "Missing or invalid immutable script signature.",
      };
    }

    return {
      ok: true,
      compiledJs: row.compiled_js,
      contentSha256: row.content_sha256,
    };
  } finally {
    db.close();
  }
}

// ── MCP Tools & Operation Catalog (F-128, F-130, F-131) ──────────────────────

export function getWorkshopMcpTools(opts?: WorkshopModuleOptions): McpToolDef[] {
  return [
    {
      name: "workshop_list",
      module: MODULE_NAME,
      description: "List custom LifeOS workshops, starter templates, available modules, and hard limits.",
      write: false,
      inputSchema: { type: "object", properties: {} },
      async handler() {
        const out = {
          workshops: listWorkshops(opts),
          templates: WORKSHOP_STARTER_TEMPLATES.map((t) => ({
            id: t.id,
            title: t.title,
            description: t.description,
          })),
          modules: listWorkshopModules(opts).map((m) => ({
            slug: m.slug,
            name: m.name,
            readonly: m.readonly,
            activeVersion: m.activeVersion,
            goodVersion: m.goodVersion,
          })),
          limits: WORKSHOP_LIMITS,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
    {
      name: "workshop_get",
      module: MODULE_NAME,
      description: "Read a workshop layout tree, revision number, safeMode flag, and active/good module versions.",
      write: false,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      async handler(args) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const found = id ? getWorkshop(id, opts) : null;
        if (!found) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Workshop not found" }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(found) }],
          structuredContent: found,
        };
      },
    },
    {
      name: "workshop_command",
      module: MODULE_NAME,
      description:
        "Execute a transactional CommandRunner command on a workshop (supports optimistic expectedRevision lock, undo/redo, module cloning/compilation, and safe mode).",
      write: true,
      inputSchema: {
        type: "object",
        required: ["id", "command"],
        properties: {
          id: { type: "string" },
          command: { type: "string", enum: [...WORKSHOP_COMMAND_CATALOG] },
          expectedRevision: { type: "number" },
          payload: { type: "object" },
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
        const res = executeWorkshopCommand(
          id,
          {
            command: String(args.command ?? ""),
            expectedRevision: typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
            payload: isPlainRecord(args.payload) ? args.payload : undefined,
          },
          eff,
        );
        if (!res.ok) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: res.code,
                  message: res.message,
                  ...(res.findings ? { findings: res.findings } : {}),
                  ...(res.extra ?? {}),
                }),
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res,
        };
      },
    },
    {
      name: "workshop_reports",
      module: MODULE_NAME,
      description:
        "Inspect sandbox render reports and design-lint diagnostics (hex-colour, heavy-font, small-text, empty, overflow) for a workshop.",
      write: false,
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string" },
          limit: { type: "number", minimum: 1, maximum: 100 },
        },
      },
      async handler(args) {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const limit = typeof args.limit === "number" ? args.limit : 20;
        const reports = id ? listWorkshopReports(id, limit, opts) : null;
        if (!reports) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Workshop not found" }) }],
          };
        }
        const out = { workshopId: id, reports };
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
  ];
}

export function getWorkshopOperations(opts?: WorkshopModuleOptions): OperationDef[] {
  return [
    {
      id: "workshop.list",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/workshop",
      scope: "read",
      confirm: false,
      summary: "List custom workshops and hard limits",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => ({ workshops: listWorkshops(opts), limits: WORKSHOP_LIMITS }),
    },
    {
      id: "workshop.get",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/workshop/:id",
      scope: "read",
      confirm: false,
      summary: "Read a workshop layout tree and module references",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const found = getWorkshop(String(params.id ?? ""), opts);
        if (!found) throw new OperationError("not_found", "Workshop not found", 404);
        return found;
      },
    },
    {
      id: "workshop.create",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/workshop",
      scope: "write",
      confirm: false,
      summary: "Create a workshop from a starter template or validated layout",
      paramsSchema: {
        type: "object",
        properties: { templateId: { type: "string" }, title: { type: "string" }, layout: { type: "object" } },
      },
      handler: async (params) => {
        const res = createWorkshop(
          {
            templateId: typeof params.templateId === "string" ? params.templateId : undefined,
            title: typeof params.title === "string" ? params.title : undefined,
            layout: params.layout,
          },
          opts,
        );
        if (!res.ok) throw new OperationError(res.code, res.message, res.status);
        return { workshop: res.workshop };
      },
    },
    {
      id: "workshop.command",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/workshop/:id/commands",
      scope: "write",
      confirm: false,
      summary: "Run a transactional Workshop command with optimistic revision lock",
      paramsSchema: {
        type: "object",
        required: ["id", "command"],
        properties: {
          id: { type: "string" },
          command: { type: "string" },
          expectedRevision: { type: "number" },
          payload: { type: "object" },
        },
      },
      handler: async (params) => {
        const res = executeWorkshopCommand(
          String(params.id ?? ""),
          {
            command: String(params.command ?? ""),
            expectedRevision:
              typeof params.expectedRevision === "number" ? params.expectedRevision : undefined,
            payload: isPlainRecord(params.payload) ? params.payload : undefined,
          },
          opts,
        );
        if (!res.ok) throw new OperationError(res.code, res.message, res.status, res.extra);
        return res;
      },
    },
    {
      id: "workshop.reports",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/workshop/:id/reports",
      scope: "read",
      confirm: false,
      summary: "List sandbox render telemetry reports for a workshop",
      paramsSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      handler: async (params) => {
        const reports = listWorkshopReports(String(params.id ?? ""), 30, opts);
        if (!reports) throw new OperationError("not_found", "Workshop not found", 404);
        return { reports };
      },
    },
  ];
}

// ── Pulse Module Contract & HTTP Router ──────────────────────────────────────

const WORKSHOP_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "workshop");

export async function start(): Promise<void> {
  moduleState.running = true;
  moduleState.startedAt = new Date();
  const db = openWorkshopDb(moduleState.defaults.stateDir);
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
      starterModules: STARTER_MODULES.length,
      limits: WORKSHOP_LIMITS,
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
  opts?: WorkshopModuleOptions,
): Promise<Response | null> {
  if (pathname !== "/api/workshop" && !pathname.startsWith("/api/workshop/")) {
    return null;
  }

  const eff = getEffectiveOptions(opts);
  const method = req.method.toUpperCase();
  const actor = resolveActor(req);
  const readOnly = checkReadOnly(eff);
  const url = new URL(req.url);

  const rejectReadOnly = () =>
    errorResponse(403, "read_only_mode", "Pulse er i lesemodus. Endringer i Workshop er sperret.");

  // GET/POST /api/workshop
  if (pathname === "/api/workshop") {
    if (method === "GET" || method === "HEAD") {
      return jsonNoStore({
        workshops: listWorkshops(eff),
        templates: WORKSHOP_STARTER_TEMPLATES,
        limits: WORKSHOP_LIMITS,
        allowedSources: [...ALLOWED_DASHBOARD_SOURCES],
      });
    }
    if (method === "POST") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, MAX_LAYOUT_BYTES + 16_384);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }
      const res = createWorkshop(
        {
          templateId: typeof body.templateId === "string" ? body.templateId : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          layout: body.layout,
        },
        eff,
      );
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      logOpsEvent({
        eventType: "workshop.created",
        category: "workshop",
        actor: actor.id,
        route: "/api/workshop",
        detail: { workshopId: res.workshop.id },
        stateDir: eff.stateDir,
      });
      return jsonNoStore({ workshop: res.workshop }, 201);
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  // GET /api/workshop/kit.js — sandbox runtime kit
  if (pathname === "/api/workshop/kit.js") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const kitPath = join(WORKSHOP_ASSET_DIR, "kit.js");
    if (!existsSync(kitPath)) {
      return errorResponse(404, "not_found", "Workshop kit.js not found.");
    }
    const body = readFileSync(kitPath, "utf-8");
    return new Response(method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": WORKSHOP_SCRIPT_CACHE_CONTROL,
        "Content-Security-Policy": WORKSHOP_SCRIPT_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  // GET /api/workshop/guide — GUIDE.md + workshop.d.ts + limits
  if (pathname === "/api/workshop/guide") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const guidePath = join(WORKSHOP_ASSET_DIR, "GUIDE.md");
    const dtsPath = join(WORKSHOP_ASSET_DIR, "workshop.d.ts");
    return jsonNoStore({
      guideMd: existsSync(guidePath) ? readFileSync(guidePath, "utf-8") : "",
      typesDts: existsSync(dtsPath) ? readFileSync(dtsPath, "utf-8") : "",
      limits: WORKSHOP_LIMITS,
      commands: [...WORKSHOP_COMMAND_CATALOG],
    });
  }

  // GET /api/workshop/modules
  if (pathname === "/api/workshop/modules") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    return jsonNoStore({ modules: listWorkshopModules(eff), limits: WORKSHOP_LIMITS });
  }

  // POST /api/workshop/modules/:slug/clone and PUT /api/workshop/modules/:slug
  if (pathname.startsWith("/api/workshop/modules/")) {
    const rest = pathname.slice("/api/workshop/modules/".length).split("/").filter(Boolean).map(decodeURIComponent);
    if (rest.length === 2 && rest[1] === "clone") {
      if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
      if (readOnly) return rejectReadOnly();
      let newSlug: string | undefined;
      let name: string | undefined;
      if (req.body) {
        const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 16 * 1024);
        if (parsed.ok && isPlainRecord(parsed.data)) {
          if (typeof parsed.data.newSlug === "string") newSlug = parsed.data.newSlug;
          if (typeof parsed.data.name === "string") name = parsed.data.name;
        }
      }
      const res = cloneWorkshopModule(rest[0]!, { newSlug, name }, eff);
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      return jsonNoStore({ module: res.module }, 201);
    }

    if (rest.length === 1) {
      if (method !== "PUT") return errorResponse(405, "method_not_allowed", "Method not allowed");
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(
        req,
        MAX_MODULE_BYTES + MAX_RECIPE_BYTES + 16_384,
      );
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!isPlainRecord(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }
      const res = updateWorkshopModuleCode(
        rest[0]!,
        {
          code: typeof body.code === "string" ? body.code : "",
          name: typeof body.name === "string" ? body.name : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          recipeMd: typeof body.recipeMd === "string" ? body.recipeMd : undefined,
        },
        eff,
      );
      if (!res.ok) {
        return errorResponse(
          res.status,
          res.code,
          res.message,
          res.findings ? { findings: res.findings } : undefined,
        );
      }
      return jsonNoStore({ module: res.module, version: res.version });
    }
    return null;
  }

  // GET /api/workshop/scripts/:module/:version.js
  if (pathname.startsWith("/api/workshop/scripts/")) {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const rest = pathname.slice("/api/workshop/scripts/".length).split("/").filter(Boolean).map(decodeURIComponent);
    if (rest.length !== 2 || !rest[1]!.endsWith(".js")) {
      return errorResponse(404, "script_not_found", "Script not found.");
    }
    const slug = rest[0]!;
    const verStr = rest[1]!.slice(0, -3);
    if (!/^\d+$/.test(verStr)) {
      return errorResponse(404, "script_not_found", "Invalid version number.");
    }
    const version = Number.parseInt(verStr, 10);
    const sig = url.searchParams.get("sig");
    const scriptRes = getCompiledModuleScript(slug, version, sig, eff);
    if (!scriptRes.ok) {
      return errorResponse(scriptRes.status, scriptRes.code, scriptRes.message);
    }

    return new Response(method === "HEAD" ? null : scriptRes.compiledJs, {
      status: 200,
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": WORKSHOP_SCRIPT_CACHE_CONTROL,
        "Content-Security-Policy": WORKSHOP_SCRIPT_CSP,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "*",
        ETag: `"${scriptRes.contentSha256}"`,
        "X-Workshop-Content-Sha256": scriptRes.contentSha256,
      },
    });
  }

  // /api/workshop/:id[/commands|/data|/reports]
  const parts = pathname.slice("/api/workshop/".length).split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length === 0 || parts.length > 2) return null;

  const id = parts[0]!;
  const verb = parts[1];

  // GET/DELETE /api/workshop/:id
  if (!verb) {
    if (method === "GET" || method === "HEAD") {
      const found = getWorkshop(id, eff);
      if (!found) return errorResponse(404, "not_found", "Workshop not found.");
      return jsonNoStore({ ...found, limits: WORKSHOP_LIMITS });
    }
    if (method === "DELETE") {
      if (readOnly) return rejectReadOnly();
      const deleted = deleteWorkshop(id, eff);
      if (!deleted) return errorResponse(404, "not_found", "Workshop not found.");
      return jsonNoStore({ deleted: true, id });
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  // POST /api/workshop/:id/commands
  if (verb === "commands") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    if (readOnly) return rejectReadOnly();
    const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, MAX_MODULE_BYTES + 16_384);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isPlainRecord(body)) {
      return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
    }
    const res = executeWorkshopCommand(id, body as WorkshopCommandInput, eff);
    if (!res.ok) {
      return errorResponse(res.status, res.code, res.message, {
        ...(res.extra ?? {}),
        ...(res.findings ? { findings: res.findings } : {}),
      });
    }
    return jsonNoStore(res);
  }

  // POST /api/workshop/:id/data — read-only bridge (explicitly allowed in read-only mode!)
  if (verb === "data") {
    if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
    const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isPlainRecord(body)) {
      return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
    }
    const res = await fetchWorkshopBridgeData(id, body.requests, eff);
    if (!res.ok) return errorResponse(res.status, res.code, res.message);
    return jsonNoStore(res);
  }

  // GET/POST /api/workshop/:id/reports
  if (verb === "reports") {
    if (method === "GET" || method === "HEAD") {
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 30;
      const reports = listWorkshopReports(id, Number.isFinite(limit) ? limit : 30, eff);
      if (!reports) return errorResponse(404, "not_found", "Workshop not found.");
      return jsonNoStore({ workshopId: id, reports });
    }
    if (method === "POST") {
      if (readOnly) return rejectReadOnly();
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 128 * 1024);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!isPlainRecord(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object.");
      }
      const rawReports = body.reports !== undefined ? body.reports : body;
      const res = recordWorkshopReports(id, rawReports, eff);
      if (!res.ok) return errorResponse(res.status, res.code, res.message);
      return jsonNoStore(
        { recordedCount: res.recorded.length, reports: res.recorded, promotedModules: res.promotedModules },
        201,
      );
    }
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  return null;
}
