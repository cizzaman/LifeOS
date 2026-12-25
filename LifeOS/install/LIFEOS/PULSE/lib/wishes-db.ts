/**
 * Encrypted SQLite persistence layer for Change Wishes & Worklist (`wishes.sqlite`).
 *
 * Security & durability invariants:
 *   - Opens `${stateDir}/wishes.sqlite` with `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`.
 *   - All mutations execute inside `BEGIN IMMEDIATE ... COMMIT` transactions.
 *   - All user-authored texts (link, title, description, notes, filenames), attachment blobs,
 *     and external worklist tokens are encrypted at rest with AES-256-GCM (`lib/crypto.ts`).
 *   - `wish_attachment_contents` is separated from `wish_attachments` so list queries never
 *     read attachment blobs.
 *   - `wish_events` NEVER stores user text or filenames.
 */

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  AttachmentValidationError,
  MAX_ATTACHMENTS_PER_WISH,
  MAX_FILE_BYTES,
  MAX_FILES_PER_UPLOAD,
  MAX_TOTAL_STORAGE_BYTES,
  validateAttachmentBatch,
  type AttachmentInput,
  type AttachmentValidationLimits,
} from "./attachment-validator";
import {
  decryptBuffer,
  decryptText,
  encryptBuffer,
  encryptText,
  loadKeyRing,
  resolvePulseStateDir,
  type KeyRing,
} from "./crypto";

export const WISH_KINDS = [
  "feil",
  "forbedring",
  "ny_funksjon",
  "dokumentasjon",
] as const;
export type WishKind = (typeof WISH_KINDS)[number];

export const WISH_IMPORTANCES = [
  "kritisk",
  "viktig",
  "normal",
  "lav",
] as const;
export type WishImportance = (typeof WISH_IMPORTANCES)[number];

export const WISH_STATUSES = [
  "new",
  "needs_answer",
  "in_progress",
  "done",
  "declined",
] as const;
export type WishStatus = (typeof WISH_STATUSES)[number];

export const OPEN_WISH_STATUSES: readonly WishStatus[] = [
  "new",
  "needs_answer",
  "in_progress",
] as const;

export const CLOSED_WISH_STATUSES: readonly WishStatus[] = [
  "done",
  "declined",
] as const;

export const WISH_PURPOSES = ["general", "documentation"] as const;
export type WishPurpose = (typeof WISH_PURPOSES)[number];

export type CodeAgentMode = "direct" | "approval";
export type DeliveryMode = "main" | "pull_request";

export const MAX_TITLE_LENGTH = 150;
export const MAX_DESCRIPTION_LENGTH = 10_000;
export const MAX_LINK_LENGTH = 500;
export const MAX_NOTE_LENGTH = 2_000;

export const IMPORTANCE_RANK: Record<WishImportance, number> = {
  kritisk: 0,
  viktig: 1,
  normal: 2,
  lav: 3,
};

export interface WishesDbOptions {
  stateDir?: string;
  keyRing?: KeyRing;
  attachmentLimits?: AttachmentValidationLimits;
}

export interface WishAttachmentMeta {
  id: number;
  wishId: number;
  filename: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  createdAt: string;
}

export interface WishEventRecord {
  id: number;
  wishId: number;
  eventType: string;
  actor: string;
  fromStatus: string | null;
  toStatus: string | null;
  createdAt: string;
}

export interface DecryptedWish {
  id: number;
  publicId: string;
  kind: WishKind;
  importance: WishImportance;
  placeKey: string;
  link: string;
  title: string;
  description: string;
  status: WishStatus;
  purpose: WishPurpose;
  reporter: string;
  agentApproved: boolean;
  agentClaimedBy: string | null;
  agentClaimedAt: string | null;
  agentDeliveryRef: string | null;
  agentNote: string | null;
  ownerNote: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  attachments: WishAttachmentMeta[];
  events?: WishEventRecord[];
}

export interface WishAccessRecord {
  actor: string;
  canReport: boolean;
  allowedPlaces: string[] | null;
  updatedAt: string;
}

export interface WishSettings {
  codeAgentEnabled: boolean;
  codeAgentMode: CodeAgentMode;
  deliveryMode: DeliveryMode;
}

export interface WorklistSourceRecord {
  id: string;
  name: string;
  url: string;
  token: string | null;
  enabled: boolean;
  lastOkAt: string | null;
  lastError: string | null;
}

export interface WishFlowSourceRecord {
  id: number;
  status: WishStatus;
  reporter: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  events: Array<{
    eventType: string;
    fromStatus: string | null;
    toStatus: string | null;
    createdAt: string;
  }>;
}

export class WishDbError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "WishDbError";
    this.code = code;
    this.status = status;
  }
}

interface RawWishRow {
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

interface RawAttachmentRow {
  id: number;
  wish_id: number;
  filename_enc: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  created_at: string;
}

interface RawEventRow {
  id: number;
  wish_id: number;
  event_type: string;
  actor: string;
  from_status: string | null;
  to_status: string | null;
  created_at: string;
}

interface RawAccessRow {
  actor: string;
  can_report: number;
  allowed_places_json: string | null;
  updated_at: string;
}

interface RawSourceRow {
  id: string;
  name: string;
  url: string;
  token_enc: string | null;
  enabled: number;
  last_ok_at: string | null;
  last_error: string | null;
}

export function isWishOpenStatus(status: string): boolean {
  return status === "new" || status === "needs_answer" || status === "in_progress";
}

export function isWishClosedStatus(status: string): boolean {
  return status === "done" || status === "declined";
}

export function isValidWishKind(value: string): value is WishKind {
  return (WISH_KINDS as readonly string[]).includes(value);
}

export function isValidWishImportance(value: string): value is WishImportance {
  return (WISH_IMPORTANCES as readonly string[]).includes(value);
}

export function isValidWishStatus(value: string): value is WishStatus {
  return (WISH_STATUSES as readonly string[]).includes(value);
}

export function isValidWishPurpose(value: string): value is WishPurpose {
  return (WISH_PURPOSES as readonly string[]).includes(value);
}

export function resolveWishesDbPath(stateDir?: string): string {
  return join(resolvePulseStateDir(stateDir), "wishes.sqlite");
}

export function getActiveKeyRing(opts?: WishesDbOptions): KeyRing {
  return opts?.keyRing ?? loadKeyRing({ stateDir: opts?.stateDir });
}

export function openWishesDb(opts?: WishesDbOptions): Database {
  const dir = resolvePulseStateDir(opts?.stateDir);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "wishes.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS wishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT UNIQUE NOT NULL,
      kind TEXT NOT NULL,
      importance TEXT NOT NULL,
      place_key TEXT NOT NULL,
      link_enc TEXT NOT NULL,
      title_enc TEXT NOT NULL,
      description_enc TEXT NOT NULL,
      status TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'general',
      reporter TEXT NOT NULL,
      agent_approved INTEGER NOT NULL DEFAULT 0,
      agent_claimed_by TEXT,
      agent_claimed_at TEXT,
      agent_delivery_ref TEXT,
      agent_note_enc TEXT,
      owner_note_enc TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wishes_status_importance ON wishes(status, importance, created_at);
    CREATE INDEX IF NOT EXISTS idx_wishes_reporter ON wishes(reporter);

    CREATE TABLE IF NOT EXISTS wish_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wish_id INTEGER NOT NULL REFERENCES wishes(id) ON DELETE CASCADE,
      filename_enc TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wish_attachments_wish_id ON wish_attachments(wish_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wish_attachments_wish_sha256 ON wish_attachments(wish_id, sha256);

    CREATE TABLE IF NOT EXISTS wish_attachment_contents (
      attachment_id INTEGER PRIMARY KEY REFERENCES wish_attachments(id) ON DELETE CASCADE,
      blob_enc BLOB NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wish_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wish_id INTEGER NOT NULL REFERENCES wishes(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wish_events_wish_id ON wish_events(wish_id, id);
    CREATE INDEX IF NOT EXISTS idx_wish_events_created_at ON wish_events(created_at);

    CREATE TABLE IF NOT EXISTS wish_access (
      actor TEXT PRIMARY KEY,
      can_report INTEGER NOT NULL DEFAULT 1,
      allowed_places_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wish_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worklist_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      token_enc TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_ok_at TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS worklist_notices (
      notice_key TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_worklist_notices_created_at ON worklist_notices(created_at);
  `);
  return db;
}

let savepointSeq = 0;

/**
 * Executes `fn` inside a SQLite `BEGIN IMMEDIATE ... COMMIT` write transaction.
 * If already inside a transaction on the same connection, uses a `SAVEPOINT`.
 */
export function withImmediateTransaction<T>(db: Database, fn: () => T): T {
  if (db.inTransaction) {
    const sp = `sp_wishes_${++savepointSeq}`;
    db.exec(`SAVEPOINT ${sp};`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp};`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
        db.exec(`RELEASE SAVEPOINT ${sp};`);
      } catch {
        // Ignore rollback cleanup errors
      }
      throw err;
    }
  }

  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback cleanup errors
    }
    throw err;
  }
}

export function withWishesDb<T>(
  opts: WishesDbOptions | undefined,
  fn: (db: Database, ring: KeyRing) => T,
): T {
  const ring = getActiveKeyRing(opts);
  const db = openWishesDb(opts);
  try {
    return fn(db, ring);
  } finally {
    db.close();
  }
}

function formatPublicId(id: number): string {
  return `W-${String(id).padStart(3, "0")}`;
}

export function resolveWishNumericId(db: Database, idOrPublicId: number | string): number | null {
  if (typeof idOrPublicId === "number") {
    if (!Number.isInteger(idOrPublicId) || idOrPublicId <= 0) return null;
    const row = db.query("SELECT id FROM wishes WHERE id = ?").get(idOrPublicId) as { id: number } | null;
    return row ? row.id : null;
  }

  const trimmed = idOrPublicId.trim();
  if (!trimmed) return null;
  if (/^[1-9]\d{0,9}$/.test(trimmed)) {
    const num = Number(trimmed);
    const row = db.query("SELECT id FROM wishes WHERE id = ?").get(num) as { id: number } | null;
    return row ? row.id : null;
  }

  const normalizedPublic = trimmed.toUpperCase();
  if (/^W-\d{1,10}$/.test(normalizedPublic)) {
    const row = db
      .query("SELECT id FROM wishes WHERE UPPER(public_id) = ?")
      .get(normalizedPublic) as { id: number } | null;
    return row ? row.id : null;
  }

  return null;
}

function decryptAttachmentRow(row: RawAttachmentRow, ring: KeyRing): WishAttachmentMeta {
  return {
    id: row.id,
    wishId: row.wish_id,
    filename: decryptText(row.filename_enc, ring),
    mime: row.mime,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    createdAt: row.created_at,
  };
}

function mapEventRow(row: RawEventRow): WishEventRecord {
  return {
    id: row.id,
    wishId: row.wish_id,
    eventType: row.event_type,
    actor: row.actor,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    createdAt: row.created_at,
  };
}

export function decryptWishRow(
  row: RawWishRow,
  ring: KeyRing,
  opts?: {
    attachments?: WishAttachmentMeta[];
    events?: WishEventRecord[];
    includeOwnerNote?: boolean;
  },
): DecryptedWish {
  const includeOwnerNote = opts?.includeOwnerNote ?? true;
  return {
    id: row.id,
    publicId: row.public_id,
    kind: row.kind as WishKind,
    importance: row.importance as WishImportance,
    placeKey: row.place_key,
    link: decryptText(row.link_enc, ring),
    title: decryptText(row.title_enc, ring),
    description: decryptText(row.description_enc, ring),
    status: row.status as WishStatus,
    purpose: (row.purpose === "documentation" ? "documentation" : "general") as WishPurpose,
    reporter: row.reporter,
    agentApproved: row.agent_approved === 1,
    agentClaimedBy: row.agent_claimed_by,
    agentClaimedAt: row.agent_claimed_at,
    agentDeliveryRef: row.agent_delivery_ref,
    agentNote: row.agent_note_enc ? decryptText(row.agent_note_enc, ring) : null,
    ownerNote:
      includeOwnerNote && row.owner_note_enc ? decryptText(row.owner_note_enc, ring) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
    attachments: opts?.attachments ?? [],
    ...(opts?.events ? { events: opts.events } : {}),
  };
}

/**
 * Canonical work order:
 *   1. Open wishes (`new`, `needs_answer`, `in_progress`) first:
 *      importance (`kritisk` -> `viktig` -> `normal` -> `lav`), then oldest (`createdAt ASC`, `id ASC`).
 *   2. Closed wishes (`done`, `declined`) after:
 *      newest closed first (`closedAt DESC`, fallback `updatedAt DESC`, tie-breaker `id DESC`).
 */
export function sortWishesWorkOrder<
  T extends {
    id: number;
    status: WishStatus;
    importance: WishImportance;
    createdAt: string;
    updatedAt: string;
    closedAt: string | null;
  },
>(wishes: readonly T[]): T[] {
  return [...wishes].sort((a, b) => {
    const aOpen = isWishOpenStatus(a.status);
    const bOpen = isWishOpenStatus(b.status);
    if (aOpen !== bOpen) return aOpen ? -1 : 1;

    if (aOpen && bOpen) {
      const rankDiff =
        (IMPORTANCE_RANK[a.importance] ?? 99) - (IMPORTANCE_RANK[b.importance] ?? 99);
      if (rankDiff !== 0) return rankDiff;
      const createdDiff = a.createdAt.localeCompare(b.createdAt);
      if (createdDiff !== 0) return createdDiff;
      return a.id - b.id;
    }

    const aClosed = a.closedAt ?? a.updatedAt;
    const bClosed = b.closedAt ?? b.updatedAt;
    const closedDiff = bClosed.localeCompare(aClosed);
    if (closedDiff !== 0) return closedDiff;
    return b.id - a.id;
  });
}

export function insertWishEventTx(
  db: Database,
  wishId: number,
  eventType: string,
  actor: string,
  fromStatus: string | null,
  toStatus: string | null,
  createdAt?: string,
): void {
  const ts = createdAt ?? new Date().toISOString();
  db.query(
    `INSERT INTO wish_events (wish_id, event_type, actor, from_status, to_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(wishId, eventType, actor, fromStatus, toStatus, ts);
}

export function addWishAttachmentsTx(
  db: Database,
  ring: KeyRing,
  wishId: number,
  actor: string,
  files: readonly AttachmentInput[],
  limits?: AttachmentValidationLimits,
  nowIso?: string,
): WishAttachmentMeta[] {
  if (files.length === 0) return [];

  const existingRows = db
    .query("SELECT sha256 FROM wish_attachments WHERE wish_id = ?")
    .all(wishId) as Array<{ sha256: string }>;
  const totalRow = db
    .query("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM wish_attachments")
    .get() as { total: number };

  const validated = validateAttachmentBatch(files, {
    maxFileBytes: limits?.maxFileBytes ?? MAX_FILE_BYTES,
    maxFilesPerUpload: limits?.maxFilesPerUpload ?? MAX_FILES_PER_UPLOAD,
    maxAttachmentsPerWish: limits?.maxAttachmentsPerWish ?? MAX_ATTACHMENTS_PER_WISH,
    maxTotalStorageBytes: limits?.maxTotalStorageBytes ?? MAX_TOTAL_STORAGE_BYTES,
    existingHashes: existingRows.map((r) => r.sha256),
    existingWishAttachmentCount: existingRows.length,
    existingTotalStorageBytes: Number(totalRow?.total ?? 0),
  });

  const ts = nowIso ?? new Date().toISOString();
  const inserted: WishAttachmentMeta[] = [];

  for (const file of validated) {
    const filenameEnc = encryptText(file.filename, ring);
    const blobEnc = encryptBuffer(file.bytes, ring);
    const res = db
      .query(
        `INSERT INTO wish_attachments
         (wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        wishId,
        filenameEnc,
        file.mime,
        file.sizeBytes,
        file.sha256,
        file.width,
        file.height,
        ts,
      );
    const attachmentId = Number(res.lastInsertRowid);
    db.query(
      `INSERT INTO wish_attachment_contents (attachment_id, blob_enc)
       VALUES (?, ?)`,
    ).run(attachmentId, blobEnc);

    insertWishEventTx(db, wishId, "attachment_added", actor, null, null, ts);

    inserted.push({
      id: attachmentId,
      wishId,
      filename: file.filename,
      mime: file.mime,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      width: file.width,
      height: file.height,
      createdAt: ts,
    });
  }

  return inserted;
}

export interface CreateWishInput {
  kind: WishKind;
  importance: WishImportance;
  placeKey: string;
  link: string;
  title: string;
  description: string;
  reporter: string;
  purpose?: WishPurpose;
  attachments?: readonly AttachmentInput[];
  createdAt?: string;
}

export function createWish(
  input: CreateWishInput,
  opts?: WishesDbOptions,
): DecryptedWish {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const now = input.createdAt ?? new Date().toISOString();
      const purpose: WishPurpose = input.purpose === "documentation" ? "documentation" : "general";
      const tempPublicId = `pending-${randomBytes(8).toString("hex")}`;

      const insertRes = db
        .query(
          `INSERT INTO wishes (
             public_id, kind, importance, place_key,
             link_enc, title_enc, description_enc,
             status, purpose, reporter, agent_approved,
             created_at, updated_at, closed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, 0, ?, ?, NULL)`,
        )
        .run(
          tempPublicId,
          input.kind,
          input.importance,
          input.placeKey,
          encryptText(input.link, ring),
          encryptText(input.title, ring),
          encryptText(input.description, ring),
          purpose,
          input.reporter,
          now,
          now,
        );

      const id = Number(insertRes.lastInsertRowid);
      const publicId = formatPublicId(id);
      db.query("UPDATE wishes SET public_id = ? WHERE id = ?").run(publicId, id);

      insertWishEventTx(db, id, "created", input.reporter, null, "new", now);

      const attachments =
        input.attachments && input.attachments.length > 0
          ? addWishAttachmentsTx(
              db,
              ring,
              id,
              input.reporter,
              input.attachments,
              opts?.attachmentLimits,
              now,
            )
          : [];

      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow;
      return decryptWishRow(row, ring, { attachments, includeOwnerNote: true });
    });
  });
}

export interface ListWishesOptions extends WishesDbOptions {
  reporter?: string;
  includeOwnerNote?: boolean;
  includeEvents?: boolean;
}

export function listWishes(opts?: ListWishesOptions): DecryptedWish[] {
  return withWishesDb(opts, (db, ring) => {
    const rows = opts?.reporter
      ? (db
          .query("SELECT * FROM wishes WHERE reporter = ? ORDER BY id ASC")
          .all(opts.reporter) as RawWishRow[])
      : (db.query("SELECT * FROM wishes ORDER BY id ASC").all() as RawWishRow[]);

    if (rows.length === 0) return [];

    // Load attachment metadata only (NEVER touches wish_attachment_contents!)
    const attRows = db
      .query(
        `SELECT id, wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at
         FROM wish_attachments
         ORDER BY id ASC`,
      )
      .all() as RawAttachmentRow[];

    const attByWish = new Map<number, WishAttachmentMeta[]>();
    for (const attRow of attRows) {
      const list = attByWish.get(attRow.wish_id) ?? [];
      list.push(decryptAttachmentRow(attRow, ring));
      attByWish.set(attRow.wish_id, list);
    }

    let eventsByWish: Map<number, WishEventRecord[]> | undefined;
    if (opts?.includeEvents) {
      const eventRows = db
        .query("SELECT * FROM wish_events ORDER BY id ASC")
        .all() as RawEventRow[];
      eventsByWish = new Map();
      for (const ev of eventRows) {
        const list = eventsByWish.get(ev.wish_id) ?? [];
        list.push(mapEventRow(ev));
        eventsByWish.set(ev.wish_id, list);
      }
    }

    const decrypted = rows.map((row) =>
      decryptWishRow(row, ring, {
        attachments: attByWish.get(row.id) ?? [],
        events: eventsByWish?.get(row.id),
        includeOwnerNote: opts?.includeOwnerNote ?? true,
      }),
    );

    return sortWishesWorkOrder(decrypted);
  });
}

export interface GetWishOptions extends WishesDbOptions {
  includeOwnerNote?: boolean;
  includeEvents?: boolean;
}

export function getWishById(
  idOrPublicId: number | string,
  opts?: GetWishOptions,
): DecryptedWish | null {
  return withWishesDb(opts, (db, ring) => {
    const id = resolveWishNumericId(db, idOrPublicId);
    if (id === null) return null;

    const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow | null;
    if (!row) return null;

    const attRows = db
      .query(
        `SELECT id, wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at
         FROM wish_attachments
         WHERE wish_id = ?
         ORDER BY id ASC`,
      )
      .all(id) as RawAttachmentRow[];
    const attachments = attRows.map((r) => decryptAttachmentRow(r, ring));

    let events: WishEventRecord[] | undefined;
    if (opts?.includeEvents !== false) {
      const evRows = db
        .query("SELECT * FROM wish_events WHERE wish_id = ? ORDER BY id ASC")
        .all(id) as RawEventRow[];
      events = evRows.map(mapEventRow);
    }

    return decryptWishRow(row, ring, {
      attachments,
      events,
      includeOwnerNote: opts?.includeOwnerNote ?? true,
    });
  });
}

export interface UpdateWishFieldsInput {
  kind?: WishKind;
  importance?: WishImportance;
  placeKey?: string;
  link?: string;
  title?: string;
  description?: string;
}

/**
 * Edits wish fields while in `new` or `needs_answer`.
 * Always moves status back to `new`, invalidates previous agent approval (`agent_approved = 0`),
 * and clears stale `owner_note_enc`.
 */
export function updateWishFields(
  idOrPublicId: number | string,
  patch: UpdateWishFieldsInput,
  actor: string,
  opts?: WishesDbOptions,
): DecryptedWish {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      if (row.status !== "new" && row.status !== "needs_answer") {
        throw new WishDbError(
          "not_editable",
          "Wish can only be edited while status is 'new' or 'needs_answer'.",
          409,
        );
      }

      const now = new Date().toISOString();
      const nextKind = patch.kind ?? (row.kind as WishKind);
      const nextImportance = patch.importance ?? (row.importance as WishImportance);
      const nextPlaceKey = patch.placeKey ?? row.place_key;
      const nextLinkEnc = patch.link !== undefined ? encryptText(patch.link, ring) : row.link_enc;
      const nextTitleEnc = patch.title !== undefined ? encryptText(patch.title, ring) : row.title_enc;
      const nextDescEnc =
        patch.description !== undefined
          ? encryptText(patch.description, ring)
          : row.description_enc;

      db.query(
        `UPDATE wishes
         SET kind = ?,
             importance = ?,
             place_key = ?,
             link_enc = ?,
             title_enc = ?,
             description_enc = ?,
             status = 'new',
             agent_approved = 0,
             owner_note_enc = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        nextKind,
        nextImportance,
        nextPlaceKey,
        nextLinkEnc,
        nextTitleEnc,
        nextDescEnc,
        now,
        id,
      );

      insertWishEventTx(db, id, "updated", actor, row.status, "new", now);

      const updated = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow;
      const attRows = db
        .query("SELECT * FROM wish_attachments WHERE wish_id = ? ORDER BY id ASC")
        .all(id) as RawAttachmentRow[];
      return decryptWishRow(updated, ring, {
        attachments: attRows.map((r) => decryptAttachmentRow(r, ring)),
        includeOwnerNote: true,
      });
    });
  });
}

export interface SetWishStatusInput {
  status: WishStatus;
  agentNote?: string | null;
  ownerNote?: string | null;
  deliveryRef?: string | null;
  clearClaim?: boolean;
  timestamp?: string;
}

export function setWishStatus(
  idOrPublicId: number | string,
  input: SetWishStatusInput,
  actor: string,
  opts?: WishesDbOptions,
): { wish: DecryptedWish; previousStatus: WishStatus } {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      const row = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }

      const prevStatus = row.status as WishStatus;
      const now = input.timestamp ?? new Date().toISOString();
      const closedAt = isWishClosedStatus(input.status)
        ? isWishClosedStatus(prevStatus) && row.closed_at
          ? row.closed_at
          : now
        : null;

      const agentNoteEnc =
        input.agentNote !== undefined
          ? input.agentNote === null
            ? null
            : encryptText(input.agentNote, ring)
          : row.agent_note_enc;

      const ownerNoteEnc =
        input.ownerNote !== undefined
          ? input.ownerNote === null
            ? null
            : encryptText(input.ownerNote, ring)
          : row.owner_note_enc;

      const deliveryRef =
        input.deliveryRef !== undefined ? input.deliveryRef : row.agent_delivery_ref;

      const shouldClearClaim =
        input.clearClaim === true || input.status === "new" || input.status === "needs_answer";

      db.query(
        `UPDATE wishes
         SET status = ?,
             agent_note_enc = ?,
             owner_note_enc = ?,
             agent_delivery_ref = ?,
             agent_claimed_by = ?,
             agent_claimed_at = ?,
             updated_at = ?,
             closed_at = ?
         WHERE id = ?`,
      ).run(
        input.status,
        agentNoteEnc,
        ownerNoteEnc,
        deliveryRef,
        shouldClearClaim ? null : row.agent_claimed_by,
        shouldClearClaim ? null : row.agent_claimed_at,
        now,
        closedAt,
        id,
      );

      insertWishEventTx(db, id, "status_changed", actor, prevStatus, input.status, now);

      const updated = db.query("SELECT * FROM wishes WHERE id = ?").get(id) as RawWishRow;
      const attRows = db
        .query("SELECT * FROM wish_attachments WHERE wish_id = ? ORDER BY id ASC")
        .all(id) as RawAttachmentRow[];
      return {
        previousStatus: prevStatus,
        wish: decryptWishRow(updated, ring, {
          attachments: attRows.map((r) => decryptAttachmentRow(r, ring)),
          includeOwnerNote: true,
        }),
      };
    });
  });
}

/**
 * Atomically deletes (withdraws) a wish. Only allowed while `status === 'new'`.
 */
export function deleteWish(
  idOrPublicId: number | string,
  opts?: WishesDbOptions,
): { id: number; publicId: string } {
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      const row = db
        .query("SELECT id, public_id, status FROM wishes WHERE id = ?")
        .get(id) as { id: number; public_id: string; status: string } | null;
      if (!row) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      if (row.status !== "new") {
        throw new WishDbError(
          "cannot_withdraw",
          "Only wishes with status 'new' can be withdrawn.",
          409,
        );
      }

      db.query("DELETE FROM wishes WHERE id = ?").run(id);
      return { id: row.id, publicId: row.public_id };
    });
  });
}

export function addWishAttachments(
  idOrPublicId: number | string,
  actor: string,
  files: readonly AttachmentInput[],
  opts?: WishesDbOptions,
): WishAttachmentMeta[] {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const id = resolveWishNumericId(db, idOrPublicId);
      if (id === null) {
        throw new WishDbError("not_found", "Wish not found.", 404);
      }
      return addWishAttachmentsTx(db, ring, id, actor, files, opts?.attachmentLimits);
    });
  });
}

export function listWishAttachments(
  idOrPublicId: number | string,
  opts?: WishesDbOptions,
): WishAttachmentMeta[] {
  return withWishesDb(opts, (db, ring) => {
    const id = resolveWishNumericId(db, idOrPublicId);
    if (id === null) return [];
    const rows = db
      .query(
        `SELECT id, wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at
         FROM wish_attachments
         WHERE wish_id = ?
         ORDER BY id ASC`,
      )
      .all(id) as RawAttachmentRow[];
    return rows.map((r) => decryptAttachmentRow(r, ring));
  });
}

export function getWishAttachmentWithContent(
  idOrPublicId: number | string,
  attachmentId: number,
  opts?: WishesDbOptions,
): { meta: WishAttachmentMeta; bytes: Buffer } | null {
  return withWishesDb(opts, (db, ring) => {
    const wishId = resolveWishNumericId(db, idOrPublicId);
    if (wishId === null) return null;

    const metaRow = db
      .query(
        `SELECT id, wish_id, filename_enc, mime, size_bytes, sha256, width, height, created_at
         FROM wish_attachments
         WHERE id = ? AND wish_id = ?`,
      )
      .get(attachmentId, wishId) as RawAttachmentRow | null;
    if (!metaRow) return null;

    const contentRow = db
      .query("SELECT blob_enc FROM wish_attachment_contents WHERE attachment_id = ?")
      .get(attachmentId) as { blob_enc: Uint8Array | Buffer } | null;
    if (!contentRow) return null;

    return {
      meta: decryptAttachmentRow(metaRow, ring),
      bytes: decryptBuffer(contentRow.blob_enc, ring),
    };
  });
}

export function deleteWishAttachment(
  idOrPublicId: number | string,
  attachmentId: number,
  actor: string,
  opts?: WishesDbOptions,
): boolean {
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const wishId = resolveWishNumericId(db, idOrPublicId);
      if (wishId === null) return false;

      const res = db
        .query("DELETE FROM wish_attachments WHERE id = ? AND wish_id = ?")
        .run(attachmentId, wishId);
      if (Number(res.changes) === 0) return false;

      insertWishEventTx(db, wishId, "attachment_removed", actor, null, null);
      return true;
    });
  });
}

/**
 * Reads ONLY non-text timestamps and status transitions for `wish-flow.ts`.
 * Never decrypts or reads wish titles, descriptions, links, notes, or filenames.
 */
export function listWishFlowRecords(
  opts?: WishesDbOptions & { reporter?: string },
): WishFlowSourceRecord[] {
  return withWishesDb(opts, (db) => {
    const wishRows = opts?.reporter
      ? (db
          .query(
            `SELECT id, status, reporter, created_at, updated_at, closed_at
             FROM wishes
             WHERE reporter = ?
             ORDER BY id ASC`,
          )
          .all(opts.reporter) as Array<{
          id: number;
          status: string;
          reporter: string;
          created_at: string;
          updated_at: string;
          closed_at: string | null;
        }>)
      : (db
          .query(
            `SELECT id, status, reporter, created_at, updated_at, closed_at
             FROM wishes
             ORDER BY id ASC`,
          )
          .all() as Array<{
          id: number;
          status: string;
          reporter: string;
          created_at: string;
          updated_at: string;
          closed_at: string | null;
        }>);

    if (wishRows.length === 0) return [];

    const eventRows = db
      .query(
        `SELECT wish_id, event_type, from_status, to_status, created_at
         FROM wish_events
         ORDER BY id ASC`,
      )
      .all() as Array<{
      wish_id: number;
      event_type: string;
      from_status: string | null;
      to_status: string | null;
      created_at: string;
    }>;

    const eventsByWish = new Map<
      number,
      Array<{
        eventType: string;
        fromStatus: string | null;
        toStatus: string | null;
        createdAt: string;
      }>
    >();
    for (const ev of eventRows) {
      const list = eventsByWish.get(ev.wish_id) ?? [];
      list.push({
        eventType: ev.event_type,
        fromStatus: ev.from_status,
        toStatus: ev.to_status,
        createdAt: ev.created_at,
      });
      eventsByWish.set(ev.wish_id, list);
    }

    return wishRows.map((w) => ({
      id: w.id,
      status: w.status as WishStatus,
      reporter: w.reporter,
      createdAt: w.created_at,
      updatedAt: w.updated_at,
      closedAt: w.closed_at,
      events: eventsByWish.get(w.id) ?? [],
    }));
  });
}

// ── Settings (`wish_settings`) ──

export function readWishSettingsFromDb(db: Database): WishSettings {
  const rows = db.query("SELECT key, value FROM wish_settings").all() as Array<{
    key: string;
    value: string;
  }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const enabledRaw = map.get("code_agent_enabled");
  const modeRaw = map.get("code_agent_mode");
  const deliveryRaw = map.get("delivery_mode");

  return {
    codeAgentEnabled: enabledRaw !== "false" && enabledRaw !== "off" && enabledRaw !== "0",
    codeAgentMode: modeRaw === "direct" ? "direct" : "approval",
    deliveryMode: deliveryRaw === "pull_request" ? "pull_request" : "main",
  };
}

export function getWishSettings(opts?: WishesDbOptions): WishSettings {
  return withWishesDb(opts, (db) => readWishSettingsFromDb(db));
}

export function updateWishSettings(
  patch: Partial<WishSettings>,
  opts?: WishesDbOptions,
): WishSettings {
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const upsert = db.query(
        `INSERT INTO wish_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      );
      if (patch.codeAgentEnabled !== undefined) {
        upsert.run("code_agent_enabled", patch.codeAgentEnabled ? "true" : "false");
      }
      if (patch.codeAgentMode !== undefined) {
        upsert.run("code_agent_mode", patch.codeAgentMode === "direct" ? "direct" : "approval");
      }
      if (patch.deliveryMode !== undefined) {
        upsert.run(
          "delivery_mode",
          patch.deliveryMode === "pull_request" ? "pull_request" : "main",
        );
      }
      return readWishSettingsFromDb(db);
    });
  });
}

// ── Access rules (`wish_access`) ──

function mapAccessRow(row: RawAccessRow): WishAccessRecord {
  let allowedPlaces: string[] | null = null;
  if (row.allowed_places_json) {
    try {
      const parsed = JSON.parse(row.allowed_places_json);
      if (Array.isArray(parsed)) {
        allowedPlaces = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      allowedPlaces = null;
    }
  }
  return {
    actor: row.actor,
    canReport: row.can_report === 1,
    allowedPlaces,
    updatedAt: row.updated_at,
  };
}

export function listWishAccess(opts?: WishesDbOptions): WishAccessRecord[] {
  return withWishesDb(opts, (db) => {
    const rows = db
      .query("SELECT actor, can_report, allowed_places_json, updated_at FROM wish_access ORDER BY actor ASC")
      .all() as RawAccessRow[];
    return rows.map(mapAccessRow);
  });
}

export function getWishAccess(actor: string, opts?: WishesDbOptions): WishAccessRecord | null {
  const clean = actor.trim().toLowerCase();
  if (!clean) return null;
  return withWishesDb(opts, (db) => {
    const row = db
      .query("SELECT actor, can_report, allowed_places_json, updated_at FROM wish_access WHERE actor = ?")
      .get(clean) as RawAccessRow | null;
    return row ? mapAccessRow(row) : null;
  });
}

export function upsertWishAccess(
  actor: string,
  patch: { canReport?: boolean; allowedPlaces?: string[] | null },
  opts?: WishesDbOptions,
): WishAccessRecord {
  const clean = actor.trim().toLowerCase();
  if (!clean) {
    throw new WishDbError("invalid_actor", "Actor identifier must not be empty.", 400);
  }
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const existing = db
        .query("SELECT actor, can_report, allowed_places_json, updated_at FROM wish_access WHERE actor = ?")
        .get(clean) as RawAccessRow | null;

      const canReport =
        patch.canReport !== undefined ? (patch.canReport ? 1 : 0) : (existing?.can_report ?? 1);
      const allowedJson =
        patch.allowedPlaces !== undefined
          ? patch.allowedPlaces === null
            ? null
            : JSON.stringify(patch.allowedPlaces)
          : (existing?.allowed_places_json ?? null);
      const now = new Date().toISOString();

      db.query(
        `INSERT INTO wish_access (actor, can_report, allowed_places_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(actor) DO UPDATE SET
           can_report = excluded.can_report,
           allowed_places_json = excluded.allowed_places_json,
           updated_at = excluded.updated_at`,
      ).run(clean, canReport, allowedJson, now);

      const saved = db
        .query("SELECT actor, can_report, allowed_places_json, updated_at FROM wish_access WHERE actor = ?")
        .get(clean) as RawAccessRow;
      return mapAccessRow(saved);
    });
  });
}

export function deleteWishAccess(actor: string, opts?: WishesDbOptions): boolean {
  const clean = actor.trim().toLowerCase();
  if (!clean) return false;
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const res = db.query("DELETE FROM wish_access WHERE actor = ?").run(clean);
      return Number(res.changes) > 0;
    });
  });
}

// ── Worklist sources & notices (`worklist_sources`, `worklist_notices`) ──

export function listWorklistSources(opts?: WishesDbOptions): WorklistSourceRecord[] {
  return withWishesDb(opts, (db, ring) => {
    const rows = db
      .query(
        `SELECT id, name, url, token_enc, enabled, last_ok_at, last_error
         FROM worklist_sources
         ORDER BY name ASC, id ASC`,
      )
      .all() as RawSourceRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      token: row.token_enc ? decryptText(row.token_enc, ring) : null,
      enabled: row.enabled === 1,
      lastOkAt: row.last_ok_at,
      lastError: row.last_error,
    }));
  });
}

export function upsertWorklistSource(
  input: {
    id: string;
    name: string;
    url: string;
    token?: string | null;
    enabled?: boolean;
  },
  opts?: WishesDbOptions,
): WorklistSourceRecord {
  return withWishesDb(opts, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const existing = db
        .query("SELECT * FROM worklist_sources WHERE id = ?")
        .get(input.id) as RawSourceRow | null;
      const tokenEnc =
        input.token !== undefined
          ? input.token
            ? encryptText(input.token, ring)
            : null
          : (existing?.token_enc ?? null);
      const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);

      db.query(
        `INSERT INTO worklist_sources (id, name, url, token_enc, enabled, last_ok_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           url = excluded.url,
           token_enc = excluded.token_enc,
           enabled = excluded.enabled`,
      ).run(
        input.id,
        input.name,
        input.url,
        tokenEnc,
        enabled,
        existing?.last_ok_at ?? null,
        existing?.last_error ?? null,
      );

      const saved = db
        .query("SELECT * FROM worklist_sources WHERE id = ?")
        .get(input.id) as RawSourceRow;
      return {
        id: saved.id,
        name: saved.name,
        url: saved.url,
        token: saved.token_enc ? decryptText(saved.token_enc, ring) : null,
        enabled: saved.enabled === 1,
        lastOkAt: saved.last_ok_at,
        lastError: saved.last_error,
      };
    });
  });
}

export function deleteWorklistSource(id: string, opts?: WishesDbOptions): boolean {
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const res = db.query("DELETE FROM worklist_sources WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    });
  });
}

export function updateWorklistSourceHealth(
  id: string,
  status: { ok: true; at?: string } | { ok: false; error: string },
  opts?: WishesDbOptions,
): void {
  withWishesDb(opts, (db) => {
    withImmediateTransaction(db, () => {
      if (status.ok) {
        const at = status.at ?? new Date().toISOString();
        db.query(
          "UPDATE worklist_sources SET last_ok_at = ?, last_error = NULL WHERE id = ?",
        ).run(at, id);
      } else {
        db.query("UPDATE worklist_sources SET last_error = ? WHERE id = ?").run(
          status.error.slice(0, 120),
          id,
        );
      }
    });
  });
}

export function recordWorklistNoticeIfNew(
  input: {
    noticeKey: string;
    sourceId: string;
    taskId: string;
    status: string;
    createdAt?: string;
  },
  opts?: WishesDbOptions,
): boolean {
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const ts = input.createdAt ?? new Date().toISOString();
      const res = db
        .query(
          `INSERT OR IGNORE INTO worklist_notices (notice_key, source_id, task_id, status, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.noticeKey, input.sourceId, input.taskId, input.status, ts);
      return Number(res.changes) > 0;
    });
  });
}

export function hasWorklistNotice(noticeKey: string, opts?: WishesDbOptions): boolean {
  return withWishesDb(opts, (db) => {
    const row = db
      .query("SELECT 1 AS found FROM worklist_notices WHERE notice_key = ?")
      .get(noticeKey) as { found: number } | null;
    return row !== null;
  });
}

export function pruneWorklistNotices(
  retentionDays = 30,
  opts?: WishesDbOptions & { nowMs?: number },
): number {
  const days = Math.max(1, Math.floor(retentionDays));
  const nowMs = opts?.nowMs ?? Date.now();
  const cutoff = new Date(nowMs - days * 86_400_000).toISOString();
  return withWishesDb(opts, (db) => {
    return withImmediateTransaction(db, () => {
      const res = db.query("DELETE FROM worklist_notices WHERE created_at < ?").run(cutoff);
      return Number(res.changes);
    });
  });
}

export { AttachmentValidationError };
