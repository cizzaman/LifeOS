/**
 * In-app Notification Bell module (`notifications` table in `ops.sqlite`).
 *
 * Security & privacy invariants:
 *   - Titles are enforced through `NOTIFICATION_TEMPLATES` so encrypted user
 *     text (such as change wish content or private bodies) can never leak into
 *     notification titles or bodies.
 *   - Every `href` is validated with `safeLocalUrl()` — external URLs, protocol
 *     handlers, and control characters are rejected.
 *   - `emitNotification()` is 100% fail-safe and never throws into callers.
 *   - `GET /api/notifications` returns an empty hidden payload in Observer mode
 *     or server-enforced read-only mode, and mutations are rejected with 403.
 */

import type { Database } from "bun:sqlite";
import { resolveActor, LOCAL_PRINCIPAL } from "../lib/actor";
import { getMailQueueStatus } from "../lib/mailer";
import {
  openOpsDb,
  registerNotificationSink,
  type NotificationEmitInput,
} from "../lib/ops-events";
import { isReadOnly } from "../lib/read-only";
import {
  errorResponse,
  readJsonBodyWithLimit,
  safeLocalUrl,
} from "../lib/security-headers";

const MODULE_NAME = "notifications";
export const NOTIFICATION_RETENTION_DAYS = 90;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

export type NotificationSeverity = "info" | "warn" | "error";

export type NotificationCategory =
  | "wish_created"
  | "wish_status"
  | "worklist_done"
  | "cron_failed"
  | "security_alert"
  | "upgrade_ready"
  | "approval_pending"
  | "automation_paused"
  | "system_notice";

export interface NotificationTemplateDef {
  category: NotificationCategory;
  defaultTitle: string;
  defaultHref: string;
  defaultSeverity: NotificationSeverity;
  /** Safe reference-aware formatter; never embeds freeform user prose. */
  formatTitle: (safeRef?: string) => string;
}

const SAFE_NUMERIC_REF_RE = /^\d{1,12}$/;
const SAFE_IDENT_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function sanitizeNumericRef(ref?: string | number | null): string | undefined {
  if (ref === null || ref === undefined) return undefined;
  const str = String(ref).trim().replace(/^#/, "");
  return SAFE_NUMERIC_REF_RE.test(str) ? str : undefined;
}

function sanitizeIdentRef(ref?: string | number | null): string | undefined {
  if (ref === null || ref === undefined) return undefined;
  const str = String(ref).trim();
  return SAFE_IDENT_REF_RE.test(str) ? str : undefined;
}

export const NOTIFICATION_TEMPLATES: Readonly<
  Record<NotificationCategory, NotificationTemplateDef>
> = Object.freeze({
  wish_created: {
    category: "wish_created",
    defaultTitle: "New change wish recorded",
    defaultHref: "/wishes",
    defaultSeverity: "info",
    formatTitle: (ref) => {
      const id = sanitizeNumericRef(ref);
      return id ? `New change wish #${id} recorded` : "New change wish recorded";
    },
  },
  wish_status: {
    category: "wish_status",
    defaultTitle: "Change wish status updated",
    defaultHref: "/wishes",
    defaultSeverity: "info",
    formatTitle: (ref) => {
      const id = sanitizeNumericRef(ref);
      return id ? `Change wish #${id} status updated` : "Change wish status updated";
    },
  },
  worklist_done: {
    category: "worklist_done",
    defaultTitle: "Worklist item completed",
    defaultHref: "/worklist",
    defaultSeverity: "info",
    formatTitle: (ref) => {
      const id = sanitizeNumericRef(ref);
      return id ? `Worklist item #${id} completed` : "Worklist item completed";
    },
  },
  cron_failed: {
    category: "cron_failed",
    defaultTitle: "Scheduled job failed",
    defaultHref: "/jobs",
    defaultSeverity: "error",
    formatTitle: (ref) => {
      const name = sanitizeIdentRef(ref);
      return name ? `Scheduled job ${name} failed` : "Scheduled job failed";
    },
  },
  security_alert: {
    category: "security_alert",
    defaultTitle: "Security signal requires attention",
    defaultHref: "/security",
    defaultSeverity: "warn",
    formatTitle: () => "Security signal requires attention",
  },
  upgrade_ready: {
    category: "upgrade_ready",
    defaultTitle: "System upgrade recommendation ready",
    defaultHref: "/upgrades",
    defaultSeverity: "info",
    formatTitle: () => "System upgrade recommendation ready",
  },
  approval_pending: {
    category: "approval_pending",
    defaultTitle: "Action awaiting approval",
    defaultHref: "/approvals",
    defaultSeverity: "warn",
    formatTitle: (ref) => {
      const id = sanitizeNumericRef(ref);
      return id ? `Action #${id} awaiting approval` : "Action awaiting approval";
    },
  },
  automation_paused: {
    category: "automation_paused",
    defaultTitle: "Automation paused after failures",
    defaultHref: "/automations",
    defaultSeverity: "warn",
    formatTitle: (ref) => {
      const name = sanitizeIdentRef(ref);
      return name ? `Automation ${name} paused` : "Automation paused after failures";
    },
  },
  system_notice: {
    category: "system_notice",
    defaultTitle: "System notice",
    defaultHref: "/",
    defaultSeverity: "info",
    formatTitle: (ref) => {
      const src = sanitizeIdentRef(ref);
      return src ? `System notice from ${src}` : "System notice";
    },
  },
});

export interface NotificationRecord {
  id: number;
  category: NotificationCategory;
  title: string;
  body: string | null;
  href: string;
  severity: NotificationSeverity;
  source: string | null;
  actor: string;
  read_at: string | null;
  created_at: string;
}

export interface EmitNotificationOptions {
  stateDir?: string;
  now?: Date;
  refId?: string | number;
}

export interface NotificationModuleOptions {
  stateDir?: string;
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  stateDir?: string;
  unsubscribeSink: (() => void) | null;
} = {
  running: false,
  startedAt: null,
  stateDir: undefined,
  unsubscribeSink: null,
};

export function ensureNotificationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      href TEXT,
      severity TEXT NOT NULL DEFAULT 'info',
      source TEXT,
      actor TEXT NOT NULL DEFAULT 'local-principal',
      read_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_actor_id
      ON notifications(actor, id DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_actor_read
      ON notifications(actor, read_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_created
      ON notifications(created_at);
  `);
}

function resolveCategory(rawCategory: string): NotificationCategory {
  const key = rawCategory.trim().toLowerCase() as NotificationCategory;
  if (key in NOTIFICATION_TEMPLATES) {
    return key;
  }
  return "system_notice";
}

function resolveSeverity(
  rawSeverity: string | undefined,
  fallback: NotificationSeverity,
): NotificationSeverity {
  if (rawSeverity === "info" || rawSeverity === "warn" || rawSeverity === "error") {
    return rawSeverity;
  }
  return fallback;
}

function extractSafeRef(
  category: NotificationCategory,
  input: NotificationEmitInput & { refId?: string | number },
  opts?: EmitNotificationOptions,
): string | undefined {
  if (opts?.refId !== undefined) return String(opts.refId);
  if (input.refId !== undefined) return String(input.refId);

  // For numeric-ID categories, extract `#123` only if present in href or source
  if (
    category === "wish_created" ||
    category === "wish_status" ||
    category === "worklist_done" ||
    category === "approval_pending"
  ) {
    if (input.href) {
      const hashMatch = input.href.match(/(?:#(?:wish|onske|item|approval)-?|\/)(\d{1,12})\b/i);
      if (hashMatch?.[1]) return hashMatch[1];
    }
    if (input.source && SAFE_NUMERIC_REF_RE.test(input.source.trim())) {
      return input.source.trim();
    }
    return undefined;
  }

  // For job/automation/system categories, only a safe slug identifier from source
  if (input.source) {
    return sanitizeIdentRef(input.source);
  }
  return undefined;
}

function sanitizeSource(raw?: string): string | null {
  if (!raw) return null;
  const clean = raw
    .trim()
    .replace(/[^a-z0-9._:/-]/gi, "_")
    .slice(0, 64);
  return clean || null;
}

/**
 * Emit an in-app notification using fixed non-sensitive templates and strict
 * local URL validation. 100% fail-safe: never throws into calling modules.
 */
export function emitNotification(
  input: NotificationEmitInput & { refId?: string | number },
  opts?: EmitNotificationOptions,
): NotificationRecord | null {
  try {
    const category = resolveCategory(input.category ?? "system_notice");
    const template = NOTIFICATION_TEMPLATES[category];
    const safeRef = extractSafeRef(category, input, opts);
    const title = template.formatTitle(safeRef);
    const href = input.href
      ? safeLocalUrl(input.href, template.defaultHref)
      : template.defaultHref;
    const severity = resolveSeverity(input.severity, template.defaultSeverity);
    const source = sanitizeSource(input.source);
    const actor = (input.actor ?? "").trim().toLowerCase() || LOCAL_PRINCIPAL;
    const createdAt = (opts?.now ?? new Date()).toISOString();

    // Never persist freeform user text in body to guarantee zero leakage of
    // encrypted wish text, emails, or arbitrary untrusted strings.
    const body: string | null = null;

    const db = openOpsDb(opts?.stateDir ?? moduleState.stateDir);
    try {
      ensureNotificationsTable(db);
      const res = db
        .query(
          `INSERT INTO notifications (
             category, title, body, href, severity, source, actor, read_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(category, title, body, href, severity, source, actor, createdAt);

      return {
        id: Number(res.lastInsertRowid),
        category,
        title,
        body,
        href,
        severity,
        source,
        actor,
        read_at: null,
        created_at: createdAt,
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export interface ListNotificationsResult {
  items: NotificationRecord[];
  unreadCount: number;
  nextCursor: number | null;
  hidden?: boolean;
}

export function listNotifications(opts?: {
  actor?: string;
  before?: number | null;
  limit?: number;
  stateDir?: string;
}): ListNotificationsResult {
  const actor = (opts?.actor ?? LOCAL_PRINCIPAL).trim().toLowerCase() || LOCAL_PRINCIPAL;
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts?.limit ?? DEFAULT_LIMIT)));
  const before =
    typeof opts?.before === "number" && Number.isInteger(opts.before) && opts.before > 0
      ? opts.before
      : null;

  const db = openOpsDb(opts?.stateDir ?? moduleState.stateDir);
  try {
    ensureNotificationsTable(db);

    const rows = (before !== null
      ? db
          .query(
            `SELECT id, category, title, body, href, severity, source, actor, read_at, created_at
             FROM notifications
             WHERE actor = ? AND id < ?
             ORDER BY id DESC
             LIMIT ?`,
          )
          .all(actor, before, limit + 1)
      : db
          .query(
            `SELECT id, category, title, body, href, severity, source, actor, read_at, created_at
             FROM notifications
             WHERE actor = ?
             ORDER BY id DESC
             LIMIT ?`,
          )
          .all(actor, limit + 1)) as NotificationRecord[];

    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
      ...row,
      href: safeLocalUrl(row.href ?? "/", "/"),
    }));
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;

    const unreadRow = db
      .query(
        "SELECT COUNT(*) AS c FROM notifications WHERE actor = ? AND read_at IS NULL",
      )
      .get(actor) as { c: number } | null;

    return {
      items,
      unreadCount: Number(unreadRow?.c ?? 0),
      nextCursor,
    };
  } finally {
    db.close();
  }
}

export function markNotificationsRead(opts: {
  actor?: string;
  ids?: number[];
  all?: boolean;
  stateDir?: string;
  now?: Date;
}): { updated: number; unreadCount: number } {
  const actor = (opts.actor ?? LOCAL_PRINCIPAL).trim().toLowerCase() || LOCAL_PRINCIPAL;
  const nowIso = (opts.now ?? new Date()).toISOString();

  const db = openOpsDb(opts.stateDir ?? moduleState.stateDir);
  try {
    ensureNotificationsTable(db);
    let updated = 0;

    if (opts.all) {
      const res = db
        .query(
          "UPDATE notifications SET read_at = ? WHERE actor = ? AND read_at IS NULL",
        )
        .run(nowIso, actor);
      updated = Number(res.changes);
    } else if (Array.isArray(opts.ids) && opts.ids.length > 0) {
      const cleanIds = Array.from(
        new Set(
          opts.ids
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0),
        ),
      ).slice(0, 200);

      if (cleanIds.length > 0) {
        const placeholders = cleanIds.map(() => "?").join(", ");
        const res = db
          .query(
            `UPDATE notifications
             SET read_at = ?
             WHERE actor = ? AND read_at IS NULL AND id IN (${placeholders})`,
          )
          .run(nowIso, actor, ...cleanIds);
        updated = Number(res.changes);
      }
    }

    const unreadRow = db
      .query(
        "SELECT COUNT(*) AS c FROM notifications WHERE actor = ? AND read_at IS NULL",
      )
      .get(actor) as { c: number } | null;

    return {
      updated,
      unreadCount: Number(unreadRow?.c ?? 0),
    };
  } finally {
    db.close();
  }
}

export function pruneNotifications(
  maxAgeDays = NOTIFICATION_RETENTION_DAYS,
  stateDir?: string,
  now: Date = new Date(),
): number {
  const days = Math.max(1, Math.floor(maxAgeDays));
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();

  const db = openOpsDb(stateDir ?? moduleState.stateDir);
  try {
    ensureNotificationsTable(db);
    const res = db
      .query("DELETE FROM notifications WHERE created_at < ?")
      .run(cutoff);
    return Number(res.changes);
  } finally {
    db.close();
  }
}

export function isObserverRequest(req: Request): boolean {
  const h1 = (req.headers.get("x-lifeos-observer") ?? "").trim().toLowerCase();
  const h2 = (req.headers.get("x-observer-mode") ?? "").trim().toLowerCase();
  return (
    h1 === "1" ||
    h1 === "true" ||
    h1 === "on" ||
    h2 === "1" ||
    h2 === "true" ||
    h2 === "on"
  );
}

export function getNotificationsStatus(opts?: {
  actor?: string;
  stateDir?: string;
}): {
  unreadCount: number;
  heldMails: number;
  sendingMails: number;
  unknownMails: number;
  transport: string;
  transportConfigured: boolean;
  quietHours: {
    enabled: boolean;
    quietFrom: string;
    quietUntil: string;
    timezone: string;
    active: boolean;
  };
  lastDelivery: {
    id: number;
    template: string;
    recipient_hash: string;
    outcome: string;
    transport: string;
    created_at: string;
  } | null;
} {
  const stateDir = opts?.stateDir ?? moduleState.stateDir;
  const actor = (opts?.actor ?? LOCAL_PRINCIPAL).trim().toLowerCase() || LOCAL_PRINCIPAL;
  const db = openOpsDb(stateDir);
  let unreadCount = 0;
  try {
    ensureNotificationsTable(db);
    const row = db
      .query("SELECT COUNT(*) AS c FROM notifications WHERE actor = ? AND read_at IS NULL")
      .get(actor) as { c: number } | null;
    unreadCount = Number(row?.c ?? 0);
  } finally {
    db.close();
  }

  const mailStatus = getMailQueueStatus({ stateDir });
  return {
    unreadCount,
    heldMails: mailStatus.heldCount,
    sendingMails: mailStatus.sendingCount,
    unknownMails: mailStatus.unknownCount,
    transport: mailStatus.transport,
    transportConfigured: mailStatus.transportConfigured,
    quietHours: mailStatus.quietHours,
    lastDelivery: mailStatus.lastDelivery,
  };
}

// ── Pulse module lifecycle & HTTP handler ──

export async function start(opts?: NotificationModuleOptions): Promise<void> {
  if (moduleState.unsubscribeSink) {
    moduleState.unsubscribeSink();
    moduleState.unsubscribeSink = null;
  }
  moduleState.stateDir = opts?.stateDir;
  moduleState.running = true;
  moduleState.startedAt = new Date();

  const db = openOpsDb(moduleState.stateDir);
  try {
    ensureNotificationsTable(db);
  } finally {
    db.close();
  }

  moduleState.unsubscribeSink = registerNotificationSink((input) => {
    emitNotification(input, { stateDir: moduleState.stateDir });
  });
}

export async function stop(): Promise<void> {
  if (moduleState.unsubscribeSink) {
    moduleState.unsubscribeSink();
    moduleState.unsubscribeSink = null;
  }
  moduleState.running = false;
  moduleState.stateDir = undefined;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  try {
    const status = getNotificationsStatus();
    return {
      status: moduleState.running ? "healthy" : "stopped",
      details: {
        module: MODULE_NAME,
        unreadCount: status.unreadCount,
        heldMails: status.heldMails,
        transport: status.transport,
      },
    };
  } catch {
    return { status: "degraded", details: { module: MODULE_NAME } };
  }
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: NotificationModuleOptions,
): Promise<Response | null> {
  const stateDir = opts?.stateDir ?? moduleState.stateDir;
  const sub = pathname.replace(/^\/api\/notifications/, "") || "/";
  const method = req.method.toUpperCase();

  if ((method === "GET" || method === "HEAD") && (sub === "/" || sub === "")) {
    if (isObserverRequest(req) || isReadOnly()) {
      const payload: ListNotificationsResult = {
        items: [],
        unreadCount: 0,
        nextCursor: null,
        hidden: true,
      };
      return Response.json(payload, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    const url = new URL(req.url);
    const rawBefore = url.searchParams.get("before");
    const rawLimit = url.searchParams.get("limit");
    const before =
      rawBefore !== null && /^\d+$/.test(rawBefore) ? Number(rawBefore) : null;
    const limit =
      rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : DEFAULT_LIMIT;
    const actor = resolveActor(req).id;

    const result = listNotifications({ actor, before, limit, stateDir });
    return Response.json(result, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if (method === "POST" && sub === "/read") {
    if (isReadOnly() || isObserverRequest(req)) {
      return errorResponse(
        403,
        "read_only_mode",
        "Notifications cannot be modified in read-only or observer mode",
      );
    }

    const parsed = await readJsonBodyWithLimit<{ ids?: number[]; all?: boolean }>(req);
    if (!parsed.ok) return parsed.response;

    const actor = resolveActor(req).id;
    const result = markNotificationsRead({
      actor,
      ids: parsed.data.ids,
      all: Boolean(parsed.data.all),
      stateDir,
    });

    return Response.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if ((method === "GET" || method === "HEAD") && (sub === "/status" || sub === "/health")) {
    const actor = resolveActor(req).id;
    return Response.json(getNotificationsStatus({ actor, stateDir }), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
