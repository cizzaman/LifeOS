/**
 * Approvals Queue & One-Time SecretReveal Module (F-132, F-133).
 *
 * Security invariants:
 *   - Machines, MCP clients, automations, and AI may only call `requestAction()`
 *     (deduplicated on active `dedupe_key`, 72h expiration, emits safe notification).
 *   - Approving, rejecting, or revealing a secret requires an interactive browser
 *     session (`isInteractiveBrowser(req) === true`), manager permission, and
 *     non-read-only mode (`!isReadOnly()`). Bearer tokens, MCP, automations, and
 *     read-only mode ALWAYS receive HTTP 403.
 *   - State and expiry are re-validated atomically inside SQLite `BEGIN IMMEDIATE`.
 *   - One-time secrets (`POST /api/approvals/:id/secret`) are stored AES-256-GCM
 *     encrypted in `action_secrets`, decrypted once with
 *     `Cache-Control: private, no-store` and `Referrer-Policy: no-referrer`, and
 *     wiped (`secret_enc = ''`) in the same transaction while retaining only
 *     `secret_sha256` and `revealed_at`. Any subsequent call returns HTTP 410 Gone.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  decryptText,
  encryptText,
  loadKeyRing,
  resolvePulseStateDir,
  sha256Hex,
  type KeyRing,
} from "../lib/crypto";
import { isInteractiveBrowser, resolveActor } from "../lib/actor";
import { isReadOnly } from "../lib/read-only";
import { emitNotificationSafe, logOpsEvent } from "../lib/ops-events";
import { errorResponse, readJsonBodyWithLimit } from "../lib/security-headers";
import type { McpToolDef, OperationContext } from "../lib/operation-catalog";
import {
  ActionCatalog,
  defaultActionCatalog,
  type ActionExecutionContext,
} from "../lib/action-catalog";

export const APPROVAL_EXPIRY_HOURS = 72;
export const APPROVAL_EXPIRY_MS = APPROVAL_EXPIRY_HOURS * 60 * 60 * 1000;
const MODULE_NAME = "approvals";

export type ApprovalStatus = "pending" | "executing" | "approved" | "rejected" | "expired" | "failed";

export interface PendingActionRecord {
  id: string;
  actionId: string;
  summary: string;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
  requestedBy: string;
  requestedVia: string;
  status: ApprovalStatus;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  hasUnrevealedSecret: boolean;
  secretLabel: string | null;
  secretSha256: string | null;
  secretRevealedAt: string | null;
}

export interface ApprovalsOptions {
  stateDir?: string;
  catalog?: ActionCatalog;
  keyRing?: KeyRing;
  hooks?: ActionExecutionContext["hooks"];
  enabledModules?: Record<string, boolean>;
  readOnlyFn?: () => boolean;
  nowFn?: () => number;
}

export interface RequestActionInput {
  actionId: string;
  payload?: Record<string, unknown>;
  requestedBy: string;
  requestedVia: string;
  summary?: string;
  dedupeKey?: string;
  expiresInMs?: number;
}

export interface RequestActionResult {
  ok: true;
  approval: PendingActionRecord;
  deduplicated: boolean;
}

export interface ActionErrorResult {
  ok: false;
  status: number;
  code: string;
  message: string;
  extra?: Record<string, unknown>;
}

export type DecisionResult =
  | { ok: true; approval: PendingActionRecord }
  | ActionErrorResult;

export type SecretRevealResult =
  | {
      ok: true;
      approvalId: string;
      label: string;
      secret: string;
      secretSha256: string;
      revealedAt: string;
    }
  | ActionErrorResult;

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  defaults: ApprovalsOptions;
} = {
  running: false,
  startedAt: null,
  defaults: {},
};

export function configureApprovalsModule(opts: ApprovalsOptions): void {
  moduleState.defaults = { ...opts };
}

export function resetApprovalsModuleForTest(): void {
  moduleState.defaults = {};
}

function openApprovalsDb(stateDir?: string): Database {
  const dir = resolvePulseStateDir(stateDir ?? moduleState.defaults.stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "ai-studio.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_actions (
      id TEXT PRIMARY KEY,
      action_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      dedupe_key TEXT,
      requested_by TEXT NOT NULL,
      requested_via TEXT NOT NULL,
      status TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      decision_note TEXT,
      result_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pending_actions_status_exp
      ON pending_actions(status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_pending_actions_dedupe
      ON pending_actions(dedupe_key, status);

    CREATE TABLE IF NOT EXISTS action_secrets (
      approval_id TEXT PRIMARY KEY REFERENCES pending_actions(id) ON DELETE CASCADE,
      secret_enc TEXT NOT NULL,
      secret_sha256 TEXT NOT NULL,
      label TEXT NOT NULL,
      revealed_at TEXT,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

interface JoinedPendingRow {
  id: string;
  action_id: string;
  summary: string;
  payload_json: string;
  dedupe_key: string | null;
  requested_by: string;
  requested_via: string;
  status: string;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  result_json: string | null;
  created_at: string;
  secret_has_enc: number | null;
  secret_label: string | null;
  secret_sha256: string | null;
  secret_revealed_at: string | null;
}

function safeParseRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function mapPendingRow(row: JoinedPendingRow): PendingActionRecord {
  return {
    id: row.id,
    actionId: row.action_id,
    summary: row.summary,
    payload: safeParseRecord(row.payload_json) ?? {},
    dedupeKey: row.dedupe_key,
    requestedBy: row.requested_by,
    requestedVia: row.requested_via,
    status: row.status as ApprovalStatus,
    expiresAt: row.expires_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
    result: safeParseRecord(row.result_json),
    createdAt: row.created_at,
    hasUnrevealedSecret: row.secret_has_enc === 1 && row.secret_revealed_at === null,
    secretLabel: row.secret_label ?? null,
    secretSha256: row.secret_sha256 ?? null,
    secretRevealedAt: row.secret_revealed_at ?? null,
  };
}

const SELECT_JOINED = `
  SELECT
    p.id, p.action_id, p.summary, p.payload_json, p.dedupe_key,
    p.requested_by, p.requested_via, p.status, p.expires_at,
    p.decided_by, p.decided_at, p.decision_note, p.result_json, p.created_at,
    CASE WHEN s.approval_id IS NOT NULL AND length(s.secret_enc) > 0 AND s.revealed_at IS NULL THEN 1 ELSE 0 END AS secret_has_enc,
    s.label AS secret_label,
    s.secret_sha256 AS secret_sha256,
    s.revealed_at AS secret_revealed_at
  FROM pending_actions p
  LEFT JOIN action_secrets s ON s.approval_id = p.id
`;

function expireStalePending(db: Database, nowIso: string): number {
  const res = db
    .query(
      `UPDATE pending_actions
       SET status = 'expired'
       WHERE status = 'pending' AND expires_at <= ?`,
    )
    .run(nowIso);
  return Number(res.changes);
}

function getEffectiveOptions(opts?: ApprovalsOptions): ApprovalsOptions {
  return {
    ...moduleState.defaults,
    ...opts,
  };
}

function checkReadOnly(opts: ApprovalsOptions): boolean {
  return opts.readOnlyFn ? opts.readOnlyFn() : isReadOnly();
}

function getNowMs(opts: ApprovalsOptions): number {
  return opts.nowFn ? opts.nowFn() : Date.now();
}

// ── Core Domain Operations ───────────────────────────────────────────────────

/**
 * Queue a `confirm: true` action for human approval.
 * Callable by machines, MCP clients, automations, Ask, or UI.
 * Deduplicates on active pending `dedupe_key` and emits a non-sensitive notification.
 */
export function requestAction(
  input: RequestActionInput,
  opts?: ApprovalsOptions,
): RequestActionResult | ActionErrorResult {
  const eff = getEffectiveOptions(opts);
  if (checkReadOnly(eff)) {
    return {
      ok: false,
      status: 403,
      code: "read_only_mode",
      message: "Lesemodus er aktiv. Nye handlingsforespørsler er sperret.",
    };
  }

  const catalog = eff.catalog ?? defaultActionCatalog;
  const action = catalog.get(input.actionId);
  if (!action) {
    return {
      ok: false,
      status: 404,
      code: "unknown_action",
      message: `Ukjent handling: '${input.actionId}'.`,
    };
  }

  if (!action.confirm) {
    return {
      ok: false,
      status: 400,
      code: "not_confirmable",
      message: `Handlingen '${action.id}' krever ikke godkjenningskø.`,
    };
  }

  const validated = action.validate(input.payload ?? {});
  if (!validated.ok) {
    return {
      ok: false,
      status: 422,
      code: "invalid_payload",
      message: validated.error,
    };
  }

  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();
  const expiresInMs =
    typeof input.expiresInMs === "number" && Number.isFinite(input.expiresInMs) && input.expiresInMs > 0
      ? Math.min(APPROVAL_EXPIRY_MS, Math.floor(input.expiresInMs))
      : APPROVAL_EXPIRY_MS;
  const expiresIso = new Date(nowMs + expiresInMs).toISOString();

  const dedupeKey = (input.dedupeKey?.trim() || action.dedupeKey(validated.data)).slice(0, 200);
  const summary = (input.summary?.trim() || action.summarize(validated.data)).slice(0, 600);
  const requestedBy = input.requestedBy.trim() || "unknown";
  const requestedVia = input.requestedVia.trim() || "http";
  const stateDir = resolvePulseStateDir(eff.stateDir);

  const db = openApprovalsDb(stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      expireStalePending(db, nowIso);

      // Deduplicate active pending requests with identical dedupe_key
      const existing = db
        .query(
          `${SELECT_JOINED}
           WHERE p.dedupe_key = ? AND p.status = 'pending' AND p.expires_at > ?
           ORDER BY p.created_at DESC
           LIMIT 1`,
        )
        .get(dedupeKey, nowIso) as JoinedPendingRow | null;

      if (existing) {
        db.exec("COMMIT;");
        return {
          ok: true,
          approval: mapPendingRow(existing),
          deduplicated: true,
        };
      }

      const id = randomUUID();
      db.query(
        `INSERT INTO pending_actions
           (id, action_id, summary, payload_json, dedupe_key, requested_by, requested_via, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(
        id,
        action.id,
        summary,
        JSON.stringify(validated.data),
        dedupeKey,
        requestedBy,
        requestedVia,
        expiresIso,
        nowIso,
      );

      const inserted = db
        .query(`${SELECT_JOINED} WHERE p.id = ?`)
        .get(id) as JoinedPendingRow;
      db.exec("COMMIT;");

      logOpsEvent({
        eventType: "approval.requested",
        actor: requestedBy,
        detail: {
          approvalId: id,
          actionId: action.id,
          requestedVia,
        },
        stateDir,
      });

      emitNotificationSafe(
        {
          category: "approval_requested",
          title: `Godkjenning ønsket: ${action.title}`,
          body: summary,
          href: "/approvals",
          severity: "info",
          source: MODULE_NAME,
          actor: requestedBy,
        },
        { stateDir },
      );

      return {
        ok: true,
        approval: mapPendingRow(inserted),
        deduplicated: false,
      };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function listApprovals(
  filter?: { status?: string | null; limit?: number },
  opts?: ApprovalsOptions,
): PendingActionRecord[] {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 100)));
  const status = filter?.status?.trim().toLowerCase();

  const db = openApprovalsDb(eff.stateDir);
  try {
    expireStalePending(db, nowIso);

    if (status && status !== "all") {
      const rows = db
        .query(
          `${SELECT_JOINED}
           WHERE p.status = ?
           ORDER BY p.created_at DESC
           LIMIT ?`,
        )
        .all(status, limit) as JoinedPendingRow[];
      return rows.map(mapPendingRow);
    }

    const rows = db
      .query(
        `${SELECT_JOINED}
         ORDER BY
           CASE p.status WHEN 'pending' THEN 0 ELSE 1 END ASC,
           p.created_at DESC
         LIMIT ?`,
      )
      .all(limit) as JoinedPendingRow[];
    return rows.map(mapPendingRow);
  } finally {
    db.close();
  }
}

export function getApproval(
  id: string,
  opts?: ApprovalsOptions,
): PendingActionRecord | null {
  const eff = getEffectiveOptions(opts);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const db = openApprovalsDb(eff.stateDir);
  try {
    expireStalePending(db, nowIso);
    const row = db
      .query(`${SELECT_JOINED} WHERE p.id = ?`)
      .get(id) as JoinedPendingRow | null;
    return row ? mapPendingRow(row) : null;
  } finally {
    db.close();
  }
}

export interface DecisionActorContext {
  actor: string;
  isManager: boolean;
  interactiveBrowser: boolean;
  decisionNote?: string | null;
}

/** Not sent from the owner's browser (lib/actor.ts). Whatever tried is left in the security log. */
function refuseMachine(
  approvalId: string,
  ctx: DecisionActorContext,
  message: string,
  stateDir?: string,
): ActionErrorResult {
  logOpsEvent({
    eventType: "security.denied",
    actor: ctx.actor,
    detail: { reason: "not_a_browser", approvalId },
    stateDir,
  });
  return { ok: false, status: 403, code: "interactive_session_required", message };
}

/**
 * Approve and execute a pending action.
 * Enforces interactive browser session + manager role + non-read-only mode,
 * and re-validates status & expiration inside SQLite `BEGIN IMMEDIATE`.
 */
export async function approveAction(
  id: string,
  ctx: DecisionActorContext,
  opts?: ApprovalsOptions,
): Promise<DecisionResult> {
  const eff = getEffectiveOptions(opts);
  if (checkReadOnly(eff)) {
    return {
      ok: false,
      status: 403,
      code: "read_only_mode",
      message: "Lesemodus er aktiv. Godkjenninger er sperret.",
    };
  }
  if (!ctx.interactiveBrowser) {
    return refuseMachine(
      id,
      ctx,
      "Godkjenning krever en interaktiv nettleserøkt. Agenter, tokens, MCP og automasjoner kan ikke godkjenne handlinger.",
      eff.stateDir,
    );
  }
  if (!ctx.isManager) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Aktøren mangler godkjenningstillatelse.",
    };
  }

  const catalog = eff.catalog ?? defaultActionCatalog;
  const stateDir = resolvePulseStateDir(eff.stateDir);
  const nowMs = getNowMs(eff);
  const nowIso = new Date(nowMs).toISOString();
  const decisionNote = ctx.decisionNote?.trim().slice(0, 500) || null;

  let actionId = "";
  let payload: Record<string, unknown> = {};
  let requestedVia = "http";

  // Phase 1: Re-validate expiry & state and claim atomically under BEGIN IMMEDIATE
  const db = openApprovalsDb(stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const row = db
        .query(`SELECT id, action_id, payload_json, requested_via, status, expires_at FROM pending_actions WHERE id = ?`)
        .get(id) as {
        id: string;
        action_id: string;
        payload_json: string;
        requested_via: string;
        status: string;
        expires_at: string;
      } | null;

      if (!row) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Fant ikke godkjenningsforespørselen." };
      }

      if (row.status === "pending" && row.expires_at <= nowIso) {
        db.query(`UPDATE pending_actions SET status = 'expired' WHERE id = ?`).run(id);
        db.exec("COMMIT;");
        return {
          ok: false,
          status: 410,
          code: "approval_expired",
          message: "Forespørselen har utløpt (over 72 timer) og kan ikke godkjennes.",
        };
      }

      if (row.status === "expired") {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 410,
          code: "approval_expired",
          message: "Forespørselen har utløpt og kan ikke godkjennes.",
        };
      }

      if (row.status !== "pending") {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 409,
          code: "invalid_state",
          message: `Forespørselen er allerede '${row.status}'.`,
          extra: { currentStatus: row.status },
        };
      }

      const claim = db
        .query(
          `UPDATE pending_actions
           SET status = 'executing', decided_by = ?, decided_at = ?, decision_note = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .run(ctx.actor, nowIso, decisionNote, id, nowIso);

      if (claim.changes === 0) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 409,
          code: "already_claimed",
          message: "Forespørselen ble allerede behandlet av en annen økt.",
        };
      }

      actionId = row.action_id;
      payload = safeParseRecord(row.payload_json) ?? {};
      requestedVia = row.requested_via;
      db.exec("COMMIT;");
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }

  // Phase 2: Execute validated action outside SQLite write lock
  const action = catalog.get(actionId);
  let execOk = false;
  let resultPayload: Record<string, unknown> = {};
  let issuedSecret: { label: string; secret: string } | null = null;

  if (!action) {
    resultPayload = { ok: false, message: `Handlingen '${actionId}' finnes ikke lenger i katalogen.` };
  } else {
    const validated = action.validate(payload);
    if (!validated.ok) {
      resultPayload = { ok: false, message: validated.error };
    } else {
      try {
        const outcome = await action.execute(validated.data, {
          actor: ctx.actor,
          interactive: true,
          via: requestedVia,
          approvalId: id,
          enabledModules: eff.enabledModules,
          hooks: eff.hooks,
        });
        execOk = outcome.ok;
        if (outcome.issuedSecret && outcome.issuedSecret.secret) {
          issuedSecret = outcome.issuedSecret;
        }
        // NEVER place raw secret in result_json
        resultPayload = {
          ok: outcome.ok,
          message: outcome.message,
          ...(outcome.href ? { href: outcome.href } : {}),
          ...(outcome.data ? { data: outcome.data } : {}),
          ...(issuedSecret
            ? {
                hasSecret: true,
                secretLabel: issuedSecret.label,
                secretEndpoint: `/api/approvals/${id}/secret`,
              }
            : {}),
        };
      } catch (err) {
        execOk = false;
        resultPayload = {
          ok: false,
          message: err instanceof Error ? err.message : "Handlingen feilet under kjøring.",
        };
      }
    }
  }

  // Phase 3: Finalize status + encrypt any issued one-time secret in BEGIN IMMEDIATE
  const finalStatus: ApprovalStatus = execOk ? "approved" : "failed";
  const finalDb = openApprovalsDb(stateDir);
  let updatedRecord: PendingActionRecord;
  try {
    finalDb.exec("BEGIN IMMEDIATE;");
    try {
      finalDb
        .query(
          `UPDATE pending_actions
           SET status = ?, result_json = ?
           WHERE id = ?`,
        )
        .run(finalStatus, JSON.stringify(resultPayload), id);

      if (execOk && issuedSecret) {
        const ring = eff.keyRing ?? loadKeyRing({ stateDir });
        const secretEnc = encryptText(issuedSecret.secret, ring);
        const secretSha256 = sha256Hex(issuedSecret.secret);
        finalDb
          .query(
            `INSERT OR REPLACE INTO action_secrets
               (approval_id, secret_enc, secret_sha256, label, revealed_at, created_at)
             VALUES (?, ?, ?, ?, NULL, ?)`,
          )
          .run(id, secretEnc, secretSha256, issuedSecret.label, nowIso);
      }

      const row = finalDb
        .query(`${SELECT_JOINED} WHERE p.id = ?`)
        .get(id) as JoinedPendingRow;
      finalDb.exec("COMMIT;");
      updatedRecord = mapPendingRow(row);
    } catch (err) {
      try { finalDb.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    finalDb.close();
  }

  logOpsEvent({
    eventType: "approval.decided",
    actor: ctx.actor,
    detail: {
      approvalId: id,
      actionId,
      decision: finalStatus,
      hasSecret: Boolean(issuedSecret),
    },
    stateDir,
  });

  emitNotificationSafe(
    {
      category: "approval_decided",
      title: execOk ? "Handling godkjent og utført" : "Godkjent handling feilet",
      href: "/approvals",
      severity: execOk ? "info" : "warn",
      source: MODULE_NAME,
      actor: ctx.actor,
    },
    { stateDir },
  );

  return { ok: true, approval: updatedRecord };
}

/**
 * Reject a pending action.
 * Enforces interactive browser session + manager role + non-read-only mode,
 * and re-validates status & expiry inside SQLite `BEGIN IMMEDIATE`.
 */
export function rejectAction(
  id: string,
  ctx: DecisionActorContext,
  opts?: ApprovalsOptions,
): DecisionResult {
  const eff = getEffectiveOptions(opts);
  if (checkReadOnly(eff)) {
    return {
      ok: false,
      status: 403,
      code: "read_only_mode",
      message: "Lesemodus er aktiv. Avvisning er sperret.",
    };
  }
  if (!ctx.interactiveBrowser) {
    return refuseMachine(id, ctx, "Avvisning krever en interaktiv nettleserøkt.", eff.stateDir);
  }
  if (!ctx.isManager) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Aktøren mangler tillatelse til å avvise forespørselen.",
    };
  }

  const stateDir = resolvePulseStateDir(eff.stateDir);
  const nowIso = new Date(getNowMs(eff)).toISOString();
  const decisionNote = ctx.decisionNote?.trim().slice(0, 500) || null;

  const db = openApprovalsDb(stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const row = db
        .query(`SELECT id, action_id, status, expires_at FROM pending_actions WHERE id = ?`)
        .get(id) as { id: string; action_id: string; status: string; expires_at: string } | null;

      if (!row) {
        db.exec("ROLLBACK;");
        return { ok: false, status: 404, code: "not_found", message: "Fant ikke godkjenningsforespørselen." };
      }

      if (row.status === "pending" && row.expires_at <= nowIso) {
        db.query(`UPDATE pending_actions SET status = 'expired' WHERE id = ?`).run(id);
        db.exec("COMMIT;");
        return {
          ok: false,
          status: 410,
          code: "approval_expired",
          message: "Forespørselen har allerede utløpt.",
        };
      }

      if (row.status !== "pending") {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 409,
          code: "invalid_state",
          message: `Forespørselen er allerede '${row.status}'.`,
          extra: { currentStatus: row.status },
        };
      }

      db.query(
        `UPDATE pending_actions
         SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(ctx.actor, nowIso, decisionNote, id);

      const updated = db
        .query(`${SELECT_JOINED} WHERE p.id = ?`)
        .get(id) as JoinedPendingRow;
      db.exec("COMMIT;");

      logOpsEvent({
        eventType: "approval.decided",
        actor: ctx.actor,
        detail: { approvalId: id, actionId: row.action_id, decision: "rejected" },
        stateDir,
      });

      return { ok: true, approval: mapPendingRow(updated) };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

/**
 * One-time SecretReveal (F-133).
 * Decrypts `action_secrets.secret_enc` once and immediately wipes `secret_enc`
 * inside the same `BEGIN IMMEDIATE` transaction while retaining `secret_sha256`.
 * Subsequent calls return HTTP 410 Gone.
 */
export function revealApprovalSecret(
  approvalId: string,
  ctx: DecisionActorContext,
  opts?: ApprovalsOptions,
): SecretRevealResult {
  const eff = getEffectiveOptions(opts);
  if (checkReadOnly(eff)) {
    return {
      ok: false,
      status: 403,
      code: "read_only_mode",
      message: "Hemmeligheter kan ikke vises i lesemodus.",
    };
  }
  if (!ctx.interactiveBrowser) {
    return refuseMachine(approvalId, ctx, "Engangsvisning av hemmelighet krever en interaktiv nettleserøkt.", eff.stateDir);
  }
  if (!ctx.isManager) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Aktøren mangler tilgang til å vise denne hemmeligheten.",
    };
  }

  const stateDir = resolvePulseStateDir(eff.stateDir);
  const nowIso = new Date(getNowMs(eff)).toISOString();

  const db = openApprovalsDb(stateDir);
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const row = db
        .query(
          `SELECT approval_id, secret_enc, secret_sha256, label, revealed_at
           FROM action_secrets
           WHERE approval_id = ?`,
        )
        .get(approvalId) as {
        approval_id: string;
        secret_enc: string;
        secret_sha256: string;
        label: string;
        revealed_at: string | null;
      } | null;

      if (!row) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 404,
          code: "secret_not_found",
          message: "Ingen engangshemmelighet er knyttet til denne godkjenningen.",
        };
      }

      if (row.revealed_at !== null || !row.secret_enc) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 410,
          code: "secret_already_revealed",
          message: "Hemmeligheten er allerede vist én gang og slettet fra lagring.",
          extra: {
            revealedAt: row.revealed_at,
            secretSha256: row.secret_sha256,
          },
        };
      }

      const ring = eff.keyRing ?? loadKeyRing({ stateDir });
      const plaintext = decryptText(row.secret_enc, ring);

      // Wipe encrypted secret immediately in the same transaction; keep only SHA-256 and revealed_at
      const wiped = db
        .query(
          `UPDATE action_secrets
           SET secret_enc = '', revealed_at = ?
           WHERE approval_id = ? AND revealed_at IS NULL`,
        )
        .run(nowIso, approvalId);

      if (wiped.changes !== 1) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 410,
          code: "secret_already_revealed",
          message: "Hemmeligheten ble allerede hentet.",
        };
      }

      db.exec("COMMIT;");

      logOpsEvent({
        eventType: "approval.decided",
        actor: ctx.actor,
        detail: { approvalId, action: "secret_revealed", secretSha256Prefix: row.secret_sha256.slice(0, 12) },
        stateDir,
      });

      return {
        ok: true,
        approvalId,
        label: row.label,
        secret: plaintext,
        secretSha256: row.secret_sha256,
        revealedAt: nowIso,
      };
    } catch (err) {
      try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

// ── MCP Tools (F-130, F-132) ─────────────────────────────────────────────────

export function getApprovalsMcpTools(opts?: ApprovalsOptions): McpToolDef[] {
  return [
    {
      name: "request_action",
      module: MODULE_NAME,
      description:
        "Queue a confirm:true LifeOS action for interactive human approval in /approvals. Never self-approves.",
      write: true,
      inputSchema: {
        type: "object",
        required: ["actionId"],
        properties: {
          actionId: { type: "string", description: "Catalog action ID (must have confirm: true)" },
          payload: { type: "object", description: "Action-specific parameters" },
          summary: { type: "string", description: "Optional human-readable summary override" },
          dedupeKey: { type: "string", description: "Optional deduplication key" },
        },
      },
      async handler(args: Record<string, unknown>, ctx: OperationContext) {
        const actionId = typeof args.actionId === "string" ? args.actionId : "";
        const payload =
          args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
            ? (args.payload as Record<string, unknown>)
            : {};
        const res = requestAction(
          {
            actionId,
            payload,
            requestedBy: ctx.actor,
            requestedVia: ctx.via ?? "mcp",
            summary: typeof args.summary === "string" ? args.summary : undefined,
            dedupeKey: typeof args.dedupeKey === "string" ? args.dedupeKey : undefined,
          },
          { ...opts, readOnlyFn: ctx.readOnly !== undefined ? () => Boolean(ctx.readOnly) : opts?.readOnlyFn },
        );

        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: res.code, message: res.message }) }],
          };
        }

        const out = {
          approvalId: res.approval.id,
          actionId: res.approval.actionId,
          status: res.approval.status,
          summary: res.approval.summary,
          expiresAt: res.approval.expiresAt,
          deduplicated: res.deduplicated,
          approvalsPath: "/approvals",
        };
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
          structuredContent: out,
        };
      },
    },
    {
      name: "get_action_request",
      module: MODULE_NAME,
      description:
        "Inspect the status of a queued approval request by approvalId (never exposes secrets).",
      write: false,
      inputSchema: {
        type: "object",
        required: ["approvalId"],
        properties: {
          approvalId: { type: "string", description: "Approval request UUID" },
        },
      },
      async handler(args: Record<string, unknown>) {
        const approvalId = typeof args.approvalId === "string" ? args.approvalId.trim() : "";
        if (!approvalId) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "missing_id", message: "approvalId is required" }) }],
          };
        }
        const found = getApproval(approvalId, opts);
        if (!found) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: "Approval request not found" }) }],
          };
        }
        const safeOut = {
          approvalId: found.id,
          actionId: found.actionId,
          status: found.status,
          summary: found.summary,
          requestedBy: found.requestedBy,
          requestedVia: found.requestedVia,
          expiresAt: found.expiresAt,
          decidedBy: found.decidedBy,
          decidedAt: found.decidedAt,
          hasUnrevealedSecret: found.hasUnrevealedSecret,
          result: found.result,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(safeOut) }],
          structuredContent: safeOut,
        };
      },
    },
  ];
}

// ── Pulse Module Contract & HTTP Router ──────────────────────────────────────

export async function start(): Promise<void> {
  moduleState.running = true;
  moduleState.startedAt = new Date();
  // Ensure schema exists at startup
  const db = openApprovalsDb(moduleState.defaults.stateDir);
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
    },
  };
}

function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: ApprovalsOptions,
): Promise<Response | null> {
  if (pathname !== "/api/approvals" && !pathname.startsWith("/api/approvals/")) {
    return null;
  }

  const eff = getEffectiveOptions(opts);
  const method = req.method.toUpperCase();
  const actor = resolveActor(req);
  const interactive = isInteractiveBrowser(req);
  const url = new URL(req.url);

  // GET /api/approvals/actions — list confirm:true actions in catalog
  if (pathname === "/api/approvals/actions") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const catalog = eff.catalog ?? defaultActionCatalog;
    return jsonNoStore({ actions: catalog.list({ confirmOnly: true }) });
  }

  // GET /api/approvals — list approvals
  if (pathname === "/api/approvals") {
    if (method === "GET" || method === "HEAD") {
      const status = url.searchParams.get("status");
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
      const items = listApprovals(
        { status, limit: Number.isFinite(limit) ? limit : undefined },
        eff,
      );
      const pendingCount = items.filter((i) => i.status === "pending").length;
      return jsonNoStore({ approvals: items, pendingCount });
    }

    if (method === "POST") {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 64 * 1024);
      if (!parsed.ok) return parsed.response;

      const body = parsed.data;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return errorResponse(400, "invalid_json", "Request body must be a JSON object");
      }

      const actionId = typeof body.actionId === "string" ? body.actionId.trim() : "";
      const payload =
        body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : {};
      const requestedVia =
        typeof body.requestedVia === "string" && body.requestedVia.trim()
          ? body.requestedVia.trim().slice(0, 40)
          : req.headers.get("x-lifeos-mcp")
            ? "mcp"
            : req.headers.get("x-lifeos-automation")
              ? "automation"
              : req.headers.get("authorization")
                ? "token"
                : "http";

      const result = requestAction(
        {
          actionId,
          payload,
          requestedBy: actor.id,
          requestedVia,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          dedupeKey: typeof body.dedupeKey === "string" ? body.dedupeKey : undefined,
        },
        eff,
      );

      if (!result.ok) {
        return errorResponse(result.status, result.code, result.message, result.extra);
      }

      return jsonNoStore(
        { approval: result.approval, deduplicated: result.deduplicated },
        result.deduplicated ? 200 : 201,
      );
    }

    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }

  // Match /api/approvals/:id[/approve|/reject|/secret]
  const sub = pathname.slice("/api/approvals/".length);
  const parts = sub.split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > 2) {
    return null;
  }

  const id = decodeURIComponent(parts[0]!);
  const verb = parts[1];

  // GET /api/approvals/:id
  if (!verb) {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const found = getApproval(id, eff);
    if (!found) {
      return errorResponse(404, "not_found", "Fant ikke godkjenningsforespørselen.");
    }
    return jsonNoStore({ approval: found });
  }

  if (verb === "approve") {
    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    // Optional JSON body with { note?: string }
    let note: string | null = null;
    if (req.body) {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 16 * 1024);
      if (parsed.ok && parsed.data && typeof parsed.data === "object") {
        note = typeof parsed.data.note === "string" ? parsed.data.note : null;
      }
    }

    const res = await approveAction(
      id,
      {
        actor: actor.id,
        isManager: actor.isManager,
        interactiveBrowser: interactive,
        decisionNote: note,
      },
      eff,
    );
    if (!res.ok) {
      return errorResponse(res.status, res.code, res.message, res.extra);
    }
    return jsonNoStore({ approval: res.approval });
  }

  if (verb === "reject") {
    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    let note: string | null = null;
    if (req.body) {
      const parsed = await readJsonBodyWithLimit<Record<string, unknown>>(req, 16 * 1024);
      if (parsed.ok && parsed.data && typeof parsed.data === "object") {
        const rawNote = parsed.data.note ?? parsed.data.reason;
        note = typeof rawNote === "string" ? rawNote : null;
      }
    }

    const res = rejectAction(
      id,
      {
        actor: actor.id,
        isManager: actor.isManager,
        interactiveBrowser: interactive,
        decisionNote: note,
      },
      eff,
    );
    if (!res.ok) {
      return errorResponse(res.status, res.code, res.message, res.extra);
    }
    return jsonNoStore({ approval: res.approval });
  }

  if (verb === "secret") {
    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    const res = revealApprovalSecret(
      id,
      {
        actor: actor.id,
        isManager: actor.isManager,
        interactiveBrowser: interactive,
      },
      eff,
    );
    if (!res.ok) {
      return Response.json(
        {
          error: res.code,
          code: res.code,
          message: res.message,
          ...(res.extra ?? {}),
        },
        {
          status: res.status,
          headers: {
            "Cache-Control": "private, no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            Pragma: "no-cache",
          },
        },
      );
    }
    return Response.json(
      {
        approvalId: res.approvalId,
        label: res.label,
        secret: res.secret,
        secretSha256: res.secretSha256,
        revealedAt: res.revealedAt,
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "private, no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          Pragma: "no-cache",
        },
      },
    );
  }

  return null;
}
