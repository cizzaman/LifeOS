/**
 * At-most-once email delivery service with encrypted quiet-hours queue.
 *
 * Guarantees:
 *   1. Messages sent during quiet hours (default 21:00–06:00 Europe/Oslo) are
 *      stored encrypted (AES-256-GCM via lib/crypto.ts) in `held_mails` with
 *      `send_after` set to the next wake time.
 *   2. `drainHeldMails(maxBatch = 20)` atomically transitions `held -> sending`
 *      inside `BEGIN IMMEDIATE` BEFORE any transport call, capping each batch
 *      at most 20 mails so morning bursts never starve the scheduler.
 *   3. When a transport throws `MailOutcomeUnknown` (e.g. network timeout after
 *      submission), the row transitions to `unknown` and is NEVER auto-retried.
 *   4. Rows stuck in `sending` longer than 15 minutes are settled as `unknown`
 *      by `recoverStaleSendingMails()` and are NEVER re-sent.
 *   5. `mail_deliveries` records ONLY metadata (template, SHA-256 recipient
 *      hash, outcome, transport, timestamp) — never raw email addresses or body.
 */

import type { Database } from "bun:sqlite";
import {
  decryptText,
  encryptText,
  loadKeyRing,
  sha256Hex,
  type KeyRing,
} from "./crypto";
import { openOpsDb } from "./ops-events";
import { sanitizeHeaderValue } from "./mail-templates";
import {
  MailOutcomeUnknown,
  resolveMailTransport,
  type MailTransport,
  type MailTransportName,
} from "./mail-transport";
import {
  isQuietNow,
  nextWakeTime,
  resolveQuietHoursConfig,
  type QuietHoursConfig,
} from "./quiet-hours";

export const MAX_DRAIN_BATCH = 20;
export const DEFAULT_STALE_SENDING_MINUTES = 15;
export const MAIL_RETENTION_DAYS = 90;

export type HeldMailStatus =
  | "held"
  | "sending"
  | "sent"
  | "unknown"
  | "failed"
  | "disabled";

export type MailDeliveryOutcome =
  | "sent"
  | "held"
  | "unknown"
  | "failed"
  | "disabled";

export interface SendMailInput {
  to: string;
  template: string;
  subject: string;
  text: string;
  html?: string;
  bypassQuietHours?: boolean;
}

export interface MailerOptions {
  now?: Date;
  stateDir?: string;
  transport?: MailTransport | MailTransportName;
  quietHours?: Partial<QuietHoursConfig>;
  keyRing?: KeyRing;
  staleMinutes?: number;
}

export interface SendMailOutcome {
  outcome: MailDeliveryOutcome;
  transport: MailTransportName;
  heldId?: number;
  sendAfter?: string;
  messageId?: string;
  errorCode?: string;
}

export interface DrainHeldMailsResult {
  skippedQuietHours: boolean;
  recoveredStale: number;
  processed: number;
  sent: number;
  unknown: number;
  failed: number;
  disabled: number;
}

export interface MailDeliveryRow {
  id: number;
  template: string;
  recipient_hash: string;
  outcome: MailDeliveryOutcome;
  transport: string;
  created_at: string;
}

export interface MailQueueStatus {
  heldCount: number;
  sendingCount: number;
  unknownCount: number;
  transport: MailTransportName;
  transportConfigured: boolean;
  quietHours: QuietHoursConfig & { active: boolean };
  lastDelivery: MailDeliveryRow | null;
}

export function hashRecipient(email: string): string {
  return sha256Hex(email.trim().toLowerCase());
}

export function ensureMailerTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS held_mails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_hash TEXT NOT NULL,
      recipient_enc TEXT NOT NULL,
      subject_enc TEXT NOT NULL,
      text_enc TEXT NOT NULL,
      html_enc TEXT,
      template TEXT NOT NULL,
      status TEXT NOT NULL,
      send_after TEXT NOT NULL,
      claimed_at TEXT,
      sent_at TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_held_mails_status_send_after
      ON held_mails(status, send_after);
    CREATE INDEX IF NOT EXISTS idx_held_mails_status_claimed
      ON held_mails(status, claimed_at);

    CREATE TABLE IF NOT EXISTS mail_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      template TEXT NOT NULL,
      recipient_hash TEXT NOT NULL,
      outcome TEXT NOT NULL,
      transport TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mail_deliveries_created
      ON mail_deliveries(created_at DESC);
  `);
}

function recordDelivery(
  db: Database,
  template: string,
  recipientHash: string,
  outcome: MailDeliveryOutcome,
  transport: string,
  createdAt: string,
): void {
  db.query(
    `INSERT INTO mail_deliveries (template, recipient_hash, outcome, transport, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(template, recipientHash, outcome, transport, createdAt);
}

function sanitizeErrorCode(err: unknown): string {
  if (err instanceof MailOutcomeUnknown) return "mail_outcome_unknown";
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(code)) {
      return code.toLowerCase();
    }
    const name = err.name.replace(/[^a-z0-9_.-]/gi, "_").toLowerCase().slice(0, 48);
    return name || "send_error";
  }
  return "send_error";
}

function sanitizeTemplateName(template: string): string {
  const cleaned = template.trim().replace(/[^a-z0-9_.-]/gi, "_").slice(0, 64);
  return cleaned || "generic";
}

/**
 * Send a mail immediately or hold it encrypted until the end of quiet hours.
 */
export async function sendOrHoldMail(
  input: SendMailInput,
  opts?: MailerOptions,
): Promise<SendMailOutcome> {
  const now = opts?.now ?? new Date();
  const nowIso = now.toISOString();
  const transport = resolveMailTransport(opts?.transport);
  const template = sanitizeTemplateName(input.template);
  const cleanTo = sanitizeHeaderValue(input.to, 320);
  const cleanSubject = sanitizeHeaderValue(input.subject, 250);
  const recipientHash = hashRecipient(cleanTo);

  if (!cleanTo || !cleanTo.includes("@")) {
    const db = openOpsDb(opts?.stateDir);
    try {
      ensureMailerTables(db);
      recordDelivery(db, template, recipientHash, "failed", transport.name, nowIso);
    } finally {
      db.close();
    }
    return {
      outcome: "failed",
      transport: transport.name,
      errorCode: "invalid_recipient",
    };
  }

  if (!transport.isConfigured()) {
    const db = openOpsDb(opts?.stateDir);
    try {
      ensureMailerTables(db);
      recordDelivery(db, template, recipientHash, "disabled", transport.name, nowIso);
    } finally {
      db.close();
    }
    return {
      outcome: "disabled",
      transport: transport.name,
    };
  }

  const quietCfg = resolveQuietHoursConfig(opts?.quietHours);
  if (!input.bypassQuietHours && isQuietNow(now, quietCfg)) {
    const ring = opts?.keyRing ?? loadKeyRing({ stateDir: opts?.stateDir });
    const sendAfter = nextWakeTime(now, quietCfg).toISOString();
    const recipientEnc = encryptText(cleanTo, ring);
    const subjectEnc = encryptText(cleanSubject, ring);
    const textEnc = encryptText(input.text, ring);
    const htmlEnc = input.html !== undefined ? encryptText(input.html, ring) : null;

    const db = openOpsDb(opts?.stateDir);
    try {
      ensureMailerTables(db);
      const res = db
        .query(
          `INSERT INTO held_mails (
             recipient_hash, recipient_enc, subject_enc, text_enc, html_enc,
             template, status, send_after, claimed_at, sent_at, error_code, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'held', ?, NULL, NULL, NULL, ?)`,
        )
        .run(
          recipientHash,
          recipientEnc,
          subjectEnc,
          textEnc,
          htmlEnc,
          template,
          sendAfter,
          nowIso,
        );
      recordDelivery(db, template, recipientHash, "held", transport.name, nowIso);
      return {
        outcome: "held",
        transport: transport.name,
        heldId: Number(res.lastInsertRowid),
        sendAfter,
      };
    } finally {
      db.close();
    }
  }

  // Immediate delivery path (outside quiet hours)
  let outcome: MailDeliveryOutcome;
  let messageId: string | undefined;
  let errorCode: string | undefined;

  try {
    const result = await transport.send({
      to: cleanTo,
      subject: cleanSubject,
      text: input.text,
      html: input.html,
      template,
    });
    if (result.skipped) {
      outcome = "disabled";
    } else if (result.accepted) {
      outcome = "sent";
      messageId = result.messageId;
    } else {
      outcome = "failed";
      errorCode = "not_accepted";
    }
  } catch (err) {
    if (err instanceof MailOutcomeUnknown) {
      outcome = "unknown";
      errorCode = "mail_outcome_unknown";
    } else {
      outcome = "failed";
      errorCode = sanitizeErrorCode(err);
    }
  }

  const db = openOpsDb(opts?.stateDir);
  try {
    ensureMailerTables(db);
    recordDelivery(db, template, recipientHash, outcome, transport.name, nowIso);
  } finally {
    db.close();
  }

  return {
    outcome,
    transport: transport.name,
    messageId,
    errorCode,
  };
}

/**
 * Settle rows stuck in `sending` longer than `staleMinutes` (default 15m)
 * as `unknown` without ever re-sending them.
 */
export function recoverStaleSendingMails(opts?: {
  now?: Date;
  staleMinutes?: number;
  stateDir?: string;
}): number {
  const now = opts?.now ?? new Date();
  const nowIso = now.toISOString();
  const staleMin = Math.max(1, Math.floor(opts?.staleMinutes ?? DEFAULT_STALE_SENDING_MINUTES));
  const cutoffIso = new Date(now.getTime() - staleMin * 60_000).toISOString();

  const db = openOpsDb(opts?.stateDir);
  try {
    ensureMailerTables(db);
    db.exec("BEGIN IMMEDIATE;");
    try {
      const staleRows = db
        .query(
          `SELECT id, template, recipient_hash
           FROM held_mails
           WHERE status = 'sending'
             AND (
               (claimed_at IS NOT NULL AND claimed_at <= ?)
               OR (claimed_at IS NULL AND created_at <= ?)
             )`,
        )
        .all(cutoffIso, cutoffIso) as Array<{
        id: number;
        template: string;
        recipient_hash: string;
      }>;

      if (staleRows.length === 0) {
        db.exec("COMMIT;");
        return 0;
      }

      const updateStmt = db.query(
        `UPDATE held_mails
         SET status = 'unknown', error_code = 'stale_sending_timeout'
         WHERE id = ? AND status = 'sending'`,
      );

      let settled = 0;
      for (const row of staleRows) {
        const res = updateStmt.run(row.id);
        if (Number(res.changes) === 1) {
          settled += 1;
          recordDelivery(db, row.template, row.recipient_hash, "unknown", "recovery", nowIso);
        }
      }

      db.exec("COMMIT;");
      return settled;
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  } finally {
    db.close();
  }
}

interface ClaimedHeldRow {
  id: number;
  recipient_hash: string;
  recipient_enc: string;
  subject_enc: string;
  text_enc: string;
  html_enc: string | null;
  template: string;
}

/**
 * Drain up to `maxBatch` (capped at 20) due held emails once quiet hours end.
 * Atomically claims `held -> sending` inside `BEGIN IMMEDIATE` before any
 * external transport call to enforce at-most-once delivery.
 */
export async function drainHeldMails(
  maxBatch = MAX_DRAIN_BATCH,
  opts?: MailerOptions,
): Promise<DrainHeldMailsResult> {
  const now = opts?.now ?? new Date();
  const nowIso = now.toISOString();
  const quietCfg = resolveQuietHoursConfig(opts?.quietHours);

  if (isQuietNow(now, quietCfg)) {
    return {
      skippedQuietHours: true,
      recoveredStale: 0,
      processed: 0,
      sent: 0,
      unknown: 0,
      failed: 0,
      disabled: 0,
    };
  }

  const recoveredStale = recoverStaleSendingMails({
    now,
    staleMinutes: opts?.staleMinutes,
    stateDir: opts?.stateDir,
  });

  const batchLimit = Math.min(MAX_DRAIN_BATCH, Math.max(1, Math.floor(maxBatch)));
  const transport = resolveMailTransport(opts?.transport);
  const ring = opts?.keyRing ?? loadKeyRing({ stateDir: opts?.stateDir });

  // Phase 1: Atomic claim (`held -> sending`) inside BEGIN IMMEDIATE before I/O
  const claimed: ClaimedHeldRow[] = [];
  const claimDb = openOpsDb(opts?.stateDir);
  try {
    ensureMailerTables(claimDb);
    claimDb.exec("BEGIN IMMEDIATE;");
    try {
      const dueRows = claimDb
        .query(
          `SELECT id, recipient_hash, recipient_enc, subject_enc, text_enc, html_enc, template
           FROM held_mails
           WHERE status = 'held' AND send_after <= ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(nowIso, batchLimit) as ClaimedHeldRow[];

      const claimStmt = claimDb.query(
        `UPDATE held_mails
         SET status = 'sending', claimed_at = ?
         WHERE id = ? AND status = 'held'`,
      );

      for (const row of dueRows) {
        const res = claimStmt.run(nowIso, row.id);
        if (Number(res.changes) === 1) {
          claimed.push(row);
        }
      }
      claimDb.exec("COMMIT;");
    } catch (err) {
      claimDb.exec("ROLLBACK;");
      throw err;
    }
  } finally {
    claimDb.close();
  }

  // Phase 2: Deliver each claimed row once and settle its terminal state
  const counts = {
    sent: 0,
    unknown: 0,
    failed: 0,
    disabled: 0,
  };

  for (const row of claimed) {
    let finalStatus: HeldMailStatus;
    let deliveryOutcome: "sent" | "unknown" | "failed" | "disabled";
    let errorCode: string | null = null;
    let sentAt: string | null = null;

    if (!transport.isConfigured()) {
      finalStatus = "disabled";
      deliveryOutcome = "disabled";
      errorCode = "transport_disabled";
    } else {
      try {
        const to = decryptText(row.recipient_enc, ring);
        const subject = decryptText(row.subject_enc, ring);
        const text = decryptText(row.text_enc, ring);
        const html = row.html_enc ? decryptText(row.html_enc, ring) : undefined;

        const sendRes = await transport.send({
          to,
          subject,
          text,
          html,
          template: row.template,
        });

        if (sendRes.skipped) {
          finalStatus = "disabled";
          deliveryOutcome = "disabled";
          errorCode = "transport_disabled";
        } else if (sendRes.accepted) {
          finalStatus = "sent";
          deliveryOutcome = "sent";
          sentAt = new Date().toISOString();
        } else {
          finalStatus = "failed";
          deliveryOutcome = "failed";
          errorCode = "not_accepted";
        }
      } catch (err) {
        if (err instanceof MailOutcomeUnknown) {
          finalStatus = "unknown";
          deliveryOutcome = "unknown";
          errorCode = "mail_outcome_unknown";
        } else {
          finalStatus = "failed";
          deliveryOutcome = "failed";
          errorCode = sanitizeErrorCode(err);
        }
      }
    }

    counts[deliveryOutcome] += 1;

    const settleDb = openOpsDb(opts?.stateDir);
    try {
      ensureMailerTables(settleDb);
      settleDb
        .query(
          `UPDATE held_mails
           SET status = ?, sent_at = ?, error_code = ?
           WHERE id = ? AND status = 'sending'`,
        )
        .run(finalStatus, sentAt, errorCode, row.id);
      recordDelivery(
        settleDb,
        row.template,
        row.recipient_hash,
        deliveryOutcome,
        transport.name,
        new Date().toISOString(),
      );
    } finally {
      settleDb.close();
    }
  }

  return {
    skippedQuietHours: false,
    recoveredStale,
    processed: claimed.length,
    ...counts,
  };
}

export function getMailQueueStatus(opts?: {
  stateDir?: string;
  transport?: MailTransport | MailTransportName;
  quietHours?: Partial<QuietHoursConfig>;
  now?: Date;
}): MailQueueStatus {
  const now = opts?.now ?? new Date();
  const transport = resolveMailTransport(opts?.transport);
  const quietCfg = resolveQuietHoursConfig(opts?.quietHours);

  const db = openOpsDb(opts?.stateDir);
  try {
    ensureMailerTables(db);
    const heldCount = Number(
      (db.query("SELECT COUNT(*) AS c FROM held_mails WHERE status = 'held'").get() as { c: number } | null)?.c ?? 0,
    );
    const sendingCount = Number(
      (db.query("SELECT COUNT(*) AS c FROM held_mails WHERE status = 'sending'").get() as { c: number } | null)?.c ?? 0,
    );
    const unknownCount = Number(
      (db.query("SELECT COUNT(*) AS c FROM held_mails WHERE status = 'unknown'").get() as { c: number } | null)?.c ?? 0,
    );
    const lastDelivery = (db
      .query(
        `SELECT id, template, recipient_hash, outcome, transport, created_at
         FROM mail_deliveries
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get() as MailDeliveryRow | null) ?? null;

    return {
      heldCount,
      sendingCount,
      unknownCount,
      transport: transport.name,
      transportConfigured: transport.isConfigured(),
      quietHours: {
        ...quietCfg,
        active: isQuietNow(now, quietCfg),
      },
      lastDelivery,
    };
  } finally {
    db.close();
  }
}

export function pruneMailRecords(
  retentionDays = MAIL_RETENTION_DAYS,
  stateDir?: string,
  now: Date = new Date(),
): { deliveriesDeleted: number; heldDeleted: number } {
  const days = Math.max(1, Math.floor(retentionDays));
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();

  const db = openOpsDb(stateDir);
  try {
    ensureMailerTables(db);
    const delDeliveries = db
      .query("DELETE FROM mail_deliveries WHERE created_at < ?")
      .run(cutoff);
    const delHeld = db
      .query(
        `DELETE FROM held_mails
         WHERE status IN ('sent', 'failed', 'unknown', 'disabled')
           AND created_at < ?`,
      )
      .run(cutoff);
    return {
      deliveriesDeleted: Number(delDeliveries.changes),
      heldDeleted: Number(delHeld.changes),
    };
  } finally {
    db.close();
  }
}
