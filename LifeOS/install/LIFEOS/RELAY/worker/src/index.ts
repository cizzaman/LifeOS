/**
 * Cloudflare Worker for LifeOS Tex / Relay (Linq iMessage webhook + atomic queue).
 *
 * Routes:
 *   POST /webhook/linq  - verifies webhook signature/secret, enforces owner allowlist,
 *                         enqueues text, audio, attachments, and tapbacks in KV (24h TTL)
 *   GET  /poll          - Bearer-authenticated poll for the local bridge (?ack=true for atomic dequeue)
 *   POST /ack           - Bearer-authenticated explicit acknowledgement ({ ids: string[] })
 *   GET  /health        - liveness check
 */

export interface KVNamespaceListKey {
  name: string;
  expiration?: number;
  metadata?: unknown;
}

export interface KVNamespace {
  get(key: string, type?: "text"): Promise<string | null>;
  get<T>(key: string, type: "json"): Promise<T | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; metadata?: Record<string, unknown> },
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    keys: KVNamespaceListKey[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface WorkerEnv {
  RELAY_QUEUE: KVNamespace;
  RELAY_API_TOKEN: string;
  LINQ_WEBHOOK_SECRET: string;
  ALLOWED_SENDERS: string;
  QUEUE_TTL_SECONDS?: string;
}

export type WorkerTapbackType = "seen" | "approve" | "reject" | "thanks";

export interface QueuedAttachment {
  id: string;
  kind: "audio" | "image" | "file";
  mimeType: string;
  url: string;
  filename?: string;
  sizeBytes?: number;
}

export interface QueuedRelayMessage {
  id: string;
  transport: "linq";
  externalId: string;
  senderId: string;
  threadId: string;
  timestamp: string;
  text: string;
  attachments: QueuedAttachment[];
  tapback?: {
    type: WorkerTapbackType;
    targetMessageId?: string;
    raw?: string;
  };
}

const DEFAULT_TTL_SECONDS = 86_400; // 24 hours
const KEY_PREFIX = "msg:";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("+")) {
    return "+" + trimmed.slice(1).replace(/[\s\-().]/g, "");
  }
  return trimmed.replace(/[\s\-().]/g, "");
}

export function parseAllowedSenders(csv: string | undefined): Set<string> {
  const set = new Set<string>();
  if (!csv) return set;
  for (const part of csv.split(",")) {
    const normalized = normalizePhone(part);
    if (normalized) set.add(normalized);
  }
  return set;
}

export async function computeHmacSha256Hex(
  secret: string,
  payload: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies either an HMAC-SHA256 signature header (X-Linq-Signature / X-Webhook-Signature,
 * optionally prefixed with "sha256=") or a shared secret header (X-Webhook-Secret).
 */
export async function verifyWebhookSignature(
  request: Request,
  rawBody: string,
  secret: string,
): Promise<boolean> {
  if (!secret || !secret.trim()) return false;

  const sigHeader =
    request.headers.get("x-linq-signature") ||
    request.headers.get("x-webhook-signature") ||
    "";
  if (sigHeader.trim()) {
    const cleaned = sigHeader.trim().replace(/^sha256=/i, "").toLowerCase();
    const expected = await computeHmacSha256Hex(secret, rawBody);
    return timingSafeEqualString(cleaned, expected);
  }

  const sharedHeader = request.headers.get("x-webhook-secret") || "";
  if (sharedHeader.trim()) {
    return timingSafeEqualString(sharedHeader.trim(), secret.trim());
  }

  return false;
}

function verifyBearerToken(request: Request, expectedToken: string): boolean {
  if (!expectedToken || !expectedToken.trim()) return false;
  const auth = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match) return false;
  return timingSafeEqualString(match[1].trim(), expectedToken.trim());
}

function mapLinqTapback(raw: string | undefined): WorkerTapbackType | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "👍" || value === "like" || value === "thumbs_up" || value === "approve") {
    return "approve";
  }
  if (value === "👎" || value === "dislike" || value === "thumbs_down" || value === "reject") {
    return "reject";
  }
  if (value === "❤️" || value === "❤" || value === "love" || value === "heart") {
    return "thanks";
  }
  if (value === "👀" || value === "eyes" || value === "seen") {
    return "seen";
  }
  return undefined;
}

function classifyAttachmentKind(mimeType: string, filename?: string): "audio" | "image" | "file" {
  const mime = mimeType.toLowerCase();
  if (
    mime.startsWith("audio/") ||
    /\.(caf|m4a|ogg|opus|mp3|wav|aac|amr)$/i.test(filename || "")
  ) {
    return "audio";
  }
  if (
    mime.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|heic|heif)$/i.test(filename || "")
  ) {
    return "image";
  }
  return "file";
}

/**
 * Normalizes a Linq webhook JSON payload into a QueuedRelayMessage.
 */
export function normalizeLinqEvent(payload: unknown): QueuedRelayMessage | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const data =
    root.data && typeof root.data === "object"
      ? (root.data as Record<string, unknown>)
      : root;

  // Ignore outbound echoes from our own bot number
  const direction = String(data.direction ?? root.direction ?? "inbound").toLowerCase();
  if (direction === "outbound" || data.is_from_me === true) {
    return null;
  }

  const rawSender =
    (typeof data.from === "string" && data.from) ||
    (typeof data.sender === "string" && data.sender) ||
    (typeof (data.sender as Record<string, unknown> | undefined)?.phone === "string" &&
      ((data.sender as Record<string, unknown>).phone as string)) ||
    (typeof data.from_number === "string" && data.from_number) ||
    "";
  const senderId = normalizePhone(rawSender);
  if (!senderId) return null;

  const externalId = String(
    data.id ?? data.message_id ?? root.id ?? crypto.randomUUID(),
  );
  const threadId = String(data.chat_id ?? data.thread_id ?? `linq:${senderId}`);
  const timestamp =
    typeof data.created_at === "string"
      ? data.created_at
      : typeof data.timestamp === "string"
        ? data.timestamp
        : new Date().toISOString();

  const text = String(data.text ?? data.body ?? data.message ?? "").trim();

  const rawAttachments = Array.isArray(data.attachments)
    ? data.attachments
    : Array.isArray(data.media)
      ? data.media
      : [];

  const attachments: QueuedAttachment[] = [];
  for (let i = 0; i < rawAttachments.length; i++) {
    const item = rawAttachments[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const url = String(rec.url ?? rec.media_url ?? "").trim();
    if (!url) continue;
    const mimeType = String(
      rec.mime_type ?? rec.content_type ?? rec.mimeType ?? "application/octet-stream",
    );
    const filename =
      typeof rec.filename === "string"
        ? rec.filename
        : typeof rec.name === "string"
          ? rec.name
          : undefined;
    attachments.push({
      id: String(rec.id ?? `${externalId}-att-${i}`),
      kind: classifyAttachmentKind(mimeType, filename),
      mimeType,
      url,
      filename,
      sizeBytes: typeof rec.size === "number" ? rec.size : undefined,
    });
  }

  const reactionObj =
    data.reaction && typeof data.reaction === "object"
      ? (data.reaction as Record<string, unknown>)
      : data.tapback && typeof data.tapback === "object"
        ? (data.tapback as Record<string, unknown>)
        : undefined;

  const rawReaction =
    typeof data.reaction === "string"
      ? data.reaction
      : typeof reactionObj?.type === "string"
        ? reactionObj.type
        : typeof reactionObj?.emoji === "string"
          ? reactionObj.emoji
          : undefined;

  const tapbackType = mapLinqTapback(rawReaction);
  const tapback = tapbackType
    ? {
        type: tapbackType,
        targetMessageId:
          typeof reactionObj?.message_id === "string"
            ? reactionObj.message_id
            : typeof data.target_message_id === "string"
              ? data.target_message_id
              : undefined,
        raw: rawReaction,
      }
    : undefined;

  if (!text && attachments.length === 0 && !tapback) {
    return null;
  }

  const sortableTs = String(Date.now()).padStart(15, "0");
  const id = `${sortableTs}-${crypto.randomUUID().slice(0, 8)}`;

  return {
    id,
    transport: "linq",
    externalId,
    senderId,
    threadId,
    timestamp,
    text,
    attachments,
    tapback,
  };
}

export function createWorkerHandler() {
  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (request.method === "GET" && path === "/health") {
        return jsonResponse({
          ok: true,
          service: "lifeos-relay-worker",
          timestamp: new Date().toISOString(),
          kvBound: Boolean(env.RELAY_QUEUE),
        });
      }

      if (request.method === "POST" && path === "/webhook/linq") {
        const rawBody = await request.text();
        const validSig = await verifyWebhookSignature(
          request,
          rawBody,
          env.LINQ_WEBHOOK_SECRET,
        );
        if (!validSig) {
          return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
        }

        let payload: unknown;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }

        const message = normalizeLinqEvent(payload);
        if (!message) {
          return jsonResponse({ ok: true, accepted: false, reason: "ignored_event" }, 200);
        }

        const allowed = parseAllowedSenders(env.ALLOWED_SENDERS);
        if (allowed.size === 0 || !allowed.has(message.senderId)) {
          return jsonResponse(
            { ok: true, accepted: false, reason: "sender_not_allowed" },
            200,
          );
        }

        const ttl = Number.parseInt(env.QUEUE_TTL_SECONDS || "", 10) || DEFAULT_TTL_SECONDS;
        const key = `${KEY_PREFIX}${message.id}`;
        await env.RELAY_QUEUE.put(key, JSON.stringify(message), {
          expirationTtl: ttl,
          metadata: {
            senderId: message.senderId,
            timestamp: message.timestamp,
          },
        });

        return jsonResponse({ ok: true, accepted: true, id: message.id }, 200);
      }

      if (request.method === "GET" && path === "/poll") {
        if (!verifyBearerToken(request, env.RELAY_API_TOKEN)) {
          return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        }

        const limitParam = Number.parseInt(url.searchParams.get("limit") || "25", 10);
        const limit = Math.max(1, Math.min(Number.isNaN(limitParam) ? 25 : limitParam, 100));
        const autoAck = url.searchParams.get("ack") !== "false";

        const listed = await env.RELAY_QUEUE.list({ prefix: KEY_PREFIX, limit });
        const keys = [...listed.keys].sort((a, b) => a.name.localeCompare(b.name));

        const messages: QueuedRelayMessage[] = [];
        for (const k of keys) {
          const item = await env.RELAY_QUEUE.get<QueuedRelayMessage>(k.name, "json");
          if (item) {
            messages.push(item);
          }
          if (autoAck) {
            await env.RELAY_QUEUE.delete(k.name);
          }
        }

        return jsonResponse({
          ok: true,
          count: messages.length,
          acked: autoAck,
          messages,
        });
      }

      if (request.method === "POST" && path === "/ack") {
        if (!verifyBearerToken(request, env.RELAY_API_TOKEN)) {
          return jsonResponse({ ok: false, error: "unauthorized" }, 401);
        }

        let body: { ids?: unknown };
        try {
          body = (await request.json()) as { ids?: unknown };
        } catch {
          return jsonResponse({ ok: false, error: "invalid_json" }, 400);
        }

        if (!Array.isArray(body.ids)) {
          return jsonResponse({ ok: false, error: "ids_must_be_array" }, 400);
        }

        const acked: string[] = [];
        for (const rawId of body.ids) {
          if (typeof rawId !== "string" || !rawId.trim()) continue;
          const id = rawId.trim();
          await env.RELAY_QUEUE.delete(`${KEY_PREFIX}${id}`);
          acked.push(id);
        }

        return jsonResponse({ ok: true, acked });
      }

      return jsonResponse({ ok: false, error: "not_found" }, 404);
    },
  };
}

export default createWorkerHandler();
