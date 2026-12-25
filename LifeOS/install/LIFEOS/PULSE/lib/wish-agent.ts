/**
 * Code-agent switch, per-wish approval, atomic claim/report, and queue status (`F-096`).
 *
 * Security invariants:
 *   - All state transitions execute inside SQLite `BEGIN IMMEDIATE ... COMMIT` transactions
 *     with conditional `WHERE status = 'new' AND agent_claimed_at IS NULL` updates so two
 *     workers can never claim the same wish concurrently.
 *   - `stopped` puts technical diagnostics exclusively into `owner_note_enc` (visible only
 *     to managers/owner) while showing a neutral line to the reporter and invalidating approval.
 *   - `done` requires a valid Git commit SHA (`/^[0-9a-f]{7,40}$/i`).
 *   - `pull_request` requires a strict `https://` URL without credentials or control chars.
 */

import type { Database } from "bun:sqlite";
import { decryptText, encryptText, type KeyRing } from "./crypto";
import { buildWishAgentBrief, type WishAgentBriefResult } from "./wish-agent-brief";
import {
  IMPORTANCE_RANK,
  MAX_NOTE_LENGTH,
  WishDbError,
  decryptWishRow,
  getWishSettings,
  insertWishEventTx,
  readWishSettingsFromDb,
  resolveWishNumericId,
  updateWishSettings,
  withImmediateTransaction,
  withWishesDb,
  type CodeAgentMode,
  type DecryptedWish,
  type DeliveryMode,
  type WishImportance,
  type WishSettings,
  type WishesDbOptions,
} from "./wishes-db";

export const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
export const AGENT_START_NOTE = "Kodeagenten har startet arbeidet med ønsket.";
export const AGENT_STOP_PUBLIC_NOTE =
  "Vi må avklare noe før vi kan fullføre dette ønsket. Du hører fra oss.";
export const AGENT_PR_PUBLIC_NOTE =
  "Endringen er laget som pull request og venter på gjennomgang før den tas i bruk.";
export const AGENT_DONE_DEFAULT_NOTE = "Endringen er fullført og levert.";

export type WishReportOutcome = "done" | "needs_answer" | "stopped" | "pull_request";

export interface WishReportPayload {
  outcome: WishReportOutcome;
  note?: string;
  ownerNote?: string;
  commit?: string;
  pullRequestUrl?: string;
}

export interface ClaimNextWishResult {
  claimed: boolean;
  reason?: "disabled" | "empty";
  wish: DecryptedWish | null;
  deliveryMode?: DeliveryMode;
  brief?: WishAgentBriefResult;
}

export interface WishQueueStatus {
  enabled: boolean;
  mode: CodeAgentMode;
  deliveryMode: DeliveryMode;
  readyCount: number;
  readyIds: string[];
  waitingApprovalCount: number;
  inProgressCount: number;
  pullRequestCount: number;
  stoppedCount: number;
  activeClaims: Array<{
    id: number;
    publicId: string;
    claimedBy: string | null;
    claimedAt: string | null;
    deliveryRef: string | null;
  }>;
}

interface RawCandidateRow {
  id: number;
  public_id: string;
  kind: string;
  importance: string;
  place_key: string;
  link_enc: string;
  title_enc: string;
  description_enc: string;
  status: string;
  purpose: string;
  reporter: string;
  agent_approved: number;
  agent_claimed_by: string | null;
  agent_claimed_at: string | null;
  agent_delivery_ref: string | null;
  agent_note_enc: string | null;
  owner_note_enc: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export function validateCommitSha(commit: string | undefined | null): string | null {
  if (typeof commit !== "string") return null;
  const trimmed = commit.trim().toLowerCase();
  if (!COMMIT_SHA_RE.test(trimmed)) return null;
  return trimmed;
}

export function validatePullRequestUrl(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isWishStoppedInDb(db: Database, wishId: number): boolean {
  const row = db
    .query(
      `SELECT event_type
       FROM wish_events
       WHERE wish_id = ?
         AND event_type IN ('agent_stopped', 'agent_approved', 'updated', 'agent_claimed')
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(wishId) as { event_type: string } | null;
  return row?.event_type === "agent_stopped";
}

export function getCodeAgentSettings(opts?: WishesDbOptions): WishSettings {
  return getWishSettings(opts);
}

export function setCodeAgentSettings(
  patch: Partial<WishSettings>,
  opts?: WishesDbOptions,
): WishSettings {
  return updateWishSettings(patch, opts);
}

export function approveWishForAgent(
  idOrPublicId: number | string,
  actor: string,
  opts?: WishesDbOptions,
): DecryptedWish {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      if (row.status !== "new") {
        throw new WishDbError(
          "invalid_status",
          "Only wishes with status 'new' can be approved for the code agent.",
          409,
        );
      }

      const now = new Date().toISOString();
      db.query(
        `UPDATE wishes
         SET agent_approved = 1,
             owner_note_enc = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, id);

      insertWishEventTx(db, id, "agent_approved", actor, row.status, row.status, now);

      const updated = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow;
      return decryptWishRow(updated, ring, { includeOwnerNote: true });
    });
  });
}

export function revokeWishAgentApproval(
  idOrPublicId: number | string,
  actor: string,
  opts?: WishesDbOptions,
): DecryptedWish {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      const now = new Date().toISOString();
      db.query("UPDATE wishes SET agent_approved = 0, updated_at = ? WHERE id = ?").run(now, id);
      insertWishEventTx(db, id, "agent_approval_revoked", actor, row.status, row.status, now);

      const updated = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow;
      return decryptWishRow(updated, ring, { includeOwnerNote: true });
    });
  });
}

function loadAttachmentMetaTx(db: Database, wishId: number, ring: KeyRing) {
  const rows = db
    .query(
      `SELECT id, wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at
       FROM wish_attachments
       WHERE wish_id = ?
       ORDER BY id ASC`,
    )
    .all(wishId) as Array<{
    id: number;
    wish_id: number;
    filename_enc: string;
    mime: string;
    size_bytes: number;
    sha256: string;
    width: number | null;
    height: number | null;
    created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    wishId: r.wish_id,
    filename: decryptText(r.filename_enc, ring),
    mime: r.mime,
    sizeBytes: r.size_bytes,
    sha256: r.sha256,
    width: r.width,
    height: r.height,
    createdAt: r.created_at,
  }));
}

/**
 * Atomically claims the highest-priority ready wish in `BEGIN IMMEDIATE`.
 */
export function claimNextWish(
  workerName: string,
  opts?: WishesDbOptions & { pulseRoot?: string },
): ClaimNextWishResult {
  const cleanWorker = workerName.trim().slice(0, 120) || "code-agent";

  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const settings = readWishSettingsFromDb(db);
      if (!settings.codeAgentEnabled) {
        return { claimed: false, reason: "disabled", wish: null };
      }

      const candidates = db
        .query(
          `SELECT * FROM wishes
           WHERE status = 'new'
             AND agent_claimed_at IS NULL`,
        )
        .all() as RawCandidateRow[];

      const eligible = candidates
        .filter((row) => {
          if (isWishStoppedInDb(db, row.id)) return false;
          if (settings.codeAgentMode === "direct") return true;
          return row.agent_approved === 1;
        })
        .sort((a, b) => {
          const rankDiff =
            (IMPORTANCE_RANK[a.importance as WishImportance] ?? 99) -
            (IMPORTANCE_RANK[b.importance as WishImportance] ?? 99);
          if (rankDiff !== 0) return rankDiff;
          const createdDiff = a.created_at.localeCompare(b.created_at);
          if (createdDiff !== 0) return createdDiff;
          return a.id - b.id;
        });

      for (const candidate of eligible) {
        const now = new Date().toISOString();
        const res = db
          .query(
            `UPDATE wishes
             SET status = 'in_progress',
                 agent_claimed_by = ?,
                 agent_claimed_at = ?,
                 agent_delivery_ref = NULL,
                 agent_note_enc = ?,
                 updated_at = ?
             WHERE id = ?
               AND status = 'new'
               AND agent_claimed_at IS NULL`,
          )
          .run(cleanWorker, now, encryptText(AGENT_START_NOTE, ring), now, candidate.id);

        if (Number(res.changes) !== 1) continue;

        insertWishEventTx(db, candidate.id, "agent_claimed", cleanWorker, "new", "in_progress", now);

        const updatedRow = db
          .query("SELECT * FROM wishes WHERE id = ?")
          .get(candidate.id) as RawCandidateRow;
        const attachments = loadAttachmentMetaTx(db, candidate.id, ring);
        const wish = decryptWishRow(updatedRow, ring, {
          attachments,
          includeOwnerNote: true,
        });
        const brief = buildWishAgentBrief(wish, {
          deliveryMode: settings.deliveryMode,
          pulseRoot: opts?.pulseRoot,
        });

        return {
          claimed: true,
          wish,
          deliveryMode: settings.deliveryMode,
          brief,
        };
      }

      return { claimed: false, reason: "empty", wish: null };
    });
  });
}

export function reportWishOutcome(
  idOrPublicId: number | string,
  payload: WishReportPayload,
  actor: string,
  opts?: WishesDbOptions,
): DecryptedWish {
  const validOutcomes: readonly WishReportOutcome[] = [
    "done",
    "needs_answer",
    "stopped",
    "pull_request",
  ];
  if (!validOutcomes.includes(payload.outcome)) {
    throw new WishDbError(
      "invalid_outcome",
      `Outcome must be one of: ${validOutcomes.join(", ")}.`,
      400,
    );
  }

  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      if (row.status !== "in_progress" || !row.agent_claimed_at) {
        throw new WishDbError(
          "not_claimed",
          "Wish is not currently claimed by the code agent.",
          409,
        );
      }

      const now = new Date().toISOString();
      const rawNote = (payload.note ?? "").trim().slice(0, MAX_NOTE_LENGTH);
      const rawOwnerNote = (payload.ownerNote ?? payload.note ?? "").trim().slice(0, MAX_NOTE_LENGTH);

      switch (payload.outcome) {
        case "done": {
          const sha = validateCommitSha(payload.commit);
          if (!sha) {
            throw new WishDbError(
              "invalid_commit",
              "Outcome 'done' requires a valid Git commit SHA (7 to 40 hex chars).",
              400,
            );
          }
          const finalNote = rawNote || AGENT_DONE_DEFAULT_NOTE;
          db.query(
            `UPDATE wishes
             SET status = 'done',
                 agent_delivery_ref = ?,
                 agent_note_enc = ?,
                 updated_at = ?,
                 closed_at = ?
             WHERE id = ?`,
          ).run(sha, encryptText(finalNote, ring), now, now, id);
          insertWishEventTx(db, id, "agent_reported_done", actor, "in_progress", "done", now);
          break;
        }

        case "needs_answer": {
          if (!rawNote) {
            throw new WishDbError(
              "missing_note",
              "Outcome 'needs_answer' requires a note explaining what needs clarification.",
              400,
            );
          }
          db.query(
            `UPDATE wishes
             SET status = 'needs_answer',
                 agent_claimed_by = NULL,
                 agent_claimed_at = NULL,
                 agent_note_enc = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(encryptText(rawNote, ring), now, id);
          insertWishEventTx(
            db,
            id,
            "agent_reported_needs_answer",
            actor,
            "in_progress",
            "needs_answer",
            now,
          );
          break;
        }

        case "stopped": {
          if (!rawOwnerNote) {
            throw new WishDbError(
              "missing_owner_note",
              "Outcome 'stopped' requires a technical note for the owner.",
              400,
            );
          }
          db.query(
            `UPDATE wishes
             SET status = 'new',
                 agent_approved = 0,
                 agent_claimed_by = NULL,
                 agent_claimed_at = NULL,
                 agent_delivery_ref = NULL,
                 agent_note_enc = ?,
                 owner_note_enc = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            encryptText(AGENT_STOP_PUBLIC_NOTE, ring),
            encryptText(rawOwnerNote, ring),
            now,
            id,
          );
          insertWishEventTx(db, id, "agent_stopped", actor, "in_progress", "new", now);
          break;
        }

        case "pull_request": {
          const prUrl = validatePullRequestUrl(payload.pullRequestUrl);
          if (!prUrl) {
            throw new WishDbError(
              "invalid_pull_request_url",
              "Outcome 'pull_request' requires a valid https:// pull request URL.",
              400,
            );
          }
          const publicNote = rawNote || AGENT_PR_PUBLIC_NOTE;
          db.query(
            `UPDATE wishes
             SET status = 'in_progress',
                 agent_delivery_ref = ?,
                 agent_note_enc = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(prUrl, encryptText(publicNote, ring), now, id);
          insertWishEventTx(
            db,
            id,
            "agent_reported_pr",
            actor,
            "in_progress",
            "in_progress",
            now,
          );
          break;
        }
      }

      const updatedRow = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawCandidateRow;
      const attachments = loadAttachmentMetaTx(db, id, ring);
      return decryptWishRow(updatedRow, ring, {
        attachments,
        includeOwnerNote: true,
      });
    });
  });
}

/**
 * Live queue summary for `/wishes` header and `/harness` (zero user text!).
 */
export function getWishQueueStatus(opts?: WishesDbOptions): WishQueueStatus {
  return withWishesDb(opts, (db) => {
    const settings = readWishSettingsFromDb(db);
    const openRows = db
      .query(
        `SELECT id, public_id, importance, status, agent_approved, agent_claimed_by, agent_claimed_at, agent_delivery_ref, created_at
         FROM wishes
         WHERE status IN ('new', 'in_progress')`,
      )
      .all() as Array<{
      id: number;
      public_id: string;
      importance: string;
      status: string;
      agent_approved: number;
      agent_claimed_by: string | null;
      agent_claimed_at: string | null;
      agent_delivery_ref: string | null;
      created_at: string;
    }>;

    const ready: Array<{ publicId: string; importance: string; createdAt: string; id: number }> = [];
    let waitingApprovalCount = 0;
    let stoppedCount = 0;
    let pullRequestCount = 0;
    const activeClaims: WishQueueStatus["activeClaims"] = [];

    for (const row of openRows) {
      if (row.status === "in_progress") {
        if (row.agent_claimed_at) {
          activeClaims.push({
            id: row.id,
            publicId: row.public_id,
            claimedBy: row.agent_claimed_by,
            claimedAt: row.agent_claimed_at,
            deliveryRef: row.agent_delivery_ref,
          });
          if (row.agent_delivery_ref && row.agent_delivery_ref.startsWith("https://")) {
            pullRequestCount++;
          }
        }
        continue;
      }

      // status === 'new'
      if (isWishStoppedInDb(db, row.id)) {
        stoppedCount++;
        continue;
      }

      const isReady = settings.codeAgentMode === "direct" || row.agent_approved === 1;
      if (isReady) {
        ready.push({
          id: row.id,
          publicId: row.public_id,
          importance: row.importance,
          createdAt: row.created_at,
        });
      } else {
        waitingApprovalCount++;
      }
    }

    ready.sort((a, b) => {
      const rankDiff =
        (IMPORTANCE_RANK[a.importance as WishImportance] ?? 99) -
        (IMPORTANCE_RANK[b.importance as WishImportance] ?? 99);
      if (rankDiff !== 0) return rankDiff;
      const createdDiff = a.createdAt.localeCompare(b.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return a.id - b.id;
    });

    return {
      enabled: settings.codeAgentEnabled,
      mode: settings.codeAgentMode,
      deliveryMode: settings.deliveryMode,
      readyCount: ready.length,
      readyIds: ready.map((r) => r.publicId),
      waitingApprovalCount,
      inProgressCount: activeClaims.length,
      pullRequestCount,
      stoppedCount,
      activeClaims,
    };
  });
}
