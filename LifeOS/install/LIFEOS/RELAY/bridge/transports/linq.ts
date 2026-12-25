import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { readSecretFile, type WorkerConfig } from "../../config";
import { splitForMessaging } from "../formatter";
import type {
  Attachment,
  IncomingMessage,
  RelayTransportAdapter,
  SendMessageOptions,
  SentMessageReceipt,
  TapbackType,
} from "../types";

const DEFAULT_LINQ_API_BASE = "https://api.linqapp.com/v1";
const LINQ_MAX_CHUNK_CHARS = 1500;

interface WorkerPollResponse {
  ok: boolean;
  messages?: Array<{
    id: string;
    externalId: string;
    senderId: string;
    threadId: string;
    timestamp: string;
    text: string;
    attachments?: Array<{
      id: string;
      kind: "audio" | "image" | "file";
      mimeType: string;
      url: string;
      filename?: string;
      sizeBytes?: number;
    }>;
    tapback?: {
      type: TapbackType;
      targetMessageId?: string;
      raw?: string;
    };
  }>;
}

const TAPBACK_TO_LINQ: Record<TapbackType, { emoji: string; type: string }> = {
  seen: { emoji: "👀", type: "eyes" },
  approve: { emoji: "👍", type: "like" },
  reject: { emoji: "👎", type: "dislike" },
  thanks: { emoji: "❤️", type: "love" },
};

export interface LinqTransportDeps {
  fetchFn?: typeof fetch;
  apiBase?: string;
  workerToken?: string;
  linqApiKey?: string;
}

export class LinqTransport implements RelayTransportAdapter {
  readonly kind = "linq" as const;
  private readonly config: WorkerConfig;
  private readonly fetchFn: typeof fetch;
  private readonly apiBase: string;
  private readonly workerTokenOverride?: string;
  private readonly linqApiKeyOverride?: string;

  constructor(config: WorkerConfig, deps?: LinqTransportDeps) {
    this.config = config;
    this.fetchFn = deps?.fetchFn ?? fetch;
    this.apiBase = (deps?.apiBase ?? process.env.LINQ_API_BASE ?? DEFAULT_LINQ_API_BASE).replace(
      /\/+$/,
      "",
    );
    this.workerTokenOverride = deps?.workerToken;
    this.linqApiKeyOverride = deps?.linqApiKey;
  }

  private getWorkerToken(): string {
    return (
      this.workerTokenOverride ??
      readSecretFile(this.config.tokenFile, "Cloudflare Worker Bearer token")
    );
  }

  private getLinqApiKey(): string | null {
    if (this.linqApiKeyOverride) return this.linqApiKeyOverride;
    if (!this.config.linqApiKeyFile) return null;
    return readSecretFile(this.config.linqApiKeyFile, "Linq API key");
  }

  async poll(): Promise<IncomingMessage[]> {
    const token = this.getWorkerToken();
    const res = await this.fetchFn(`${this.config.url}/poll?ack=true&limit=25`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Worker poll failed (${res.status}): ${body}`);
    }

    const payload = (await res.json()) as WorkerPollResponse;
    const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];

    return rawMessages.map((msg) => ({
      id: msg.id,
      transport: "linq",
      externalId: msg.externalId,
      senderId: msg.senderId,
      chatId: msg.senderId,
      threadId: msg.threadId || `linq:${msg.senderId}`,
      timestamp: msg.timestamp || new Date().toISOString(),
      text: msg.text || "",
      attachments: (msg.attachments || []).map((a) => ({
        id: a.id,
        kind: a.kind,
        mimeType: a.mimeType,
        url: a.url,
        filename: a.filename,
        sizeBytes: a.sizeBytes,
      })),
      tapback: msg.tapback,
    }));
  }

  async sendMessage(
    chatId: string,
    text: string,
    _options?: SendMessageOptions,
  ): Promise<SentMessageReceipt> {
    const chunks = splitForMessaging(text, LINQ_MAX_CHUNK_CHARS);
    if (chunks.length === 0) {
      return { messageId: "", chunksSent: 0 };
    }

    const apiKey = this.getLinqApiKey();
    let lastId = `linq-${Date.now()}`;

    if (!apiKey) {
      throw new Error(
        "worker.linqApiKeyFile is required to send outbound messages via Linq API.",
      );
    }

    for (const chunk of chunks) {
      const res = await this.fetchFn(`${this.apiBase}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.config.linqFromNumber,
          to: chatId,
          text: chunk,
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Linq sendMessage failed (${res.status}): ${body}`);
      }
      const data = (await res.json().catch(() => ({}))) as { id?: string; message_id?: string };
      lastId = String(data.id ?? data.message_id ?? lastId);
    }

    return { messageId: lastId, chunksSent: chunks.length };
  }

  async sendTapback(
    chatId: string,
    messageId: string,
    tapback: TapbackType,
  ): Promise<void> {
    const apiKey = this.getLinqApiKey();
    if (!apiKey || !messageId) return;
    const mapped = TAPBACK_TO_LINQ[tapback];

    const res = await this.fetchFn(`${this.apiBase}/messages/${encodeURIComponent(messageId)}/reactions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: chatId,
        type: mapped.type,
        emoji: mapped.emoji,
      }),
    });

    if (!res.ok) {
      // Tapbacks are best-effort; never crash the session loop if unsupported
      return;
    }
  }

  async sendTyping(chatId: string): Promise<void> {
    const apiKey = this.getLinqApiKey();
    if (!apiKey) return;
    await this.fetchFn(`${this.apiBase}/typing`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.config.linqFromNumber,
        to: chatId,
        typing: true,
      }),
    }).catch(() => {});
  }

  async downloadAttachment(attachment: Attachment, cacheDir: string): Promise<string> {
    if (!attachment.url) {
      throw new Error(`Linq attachment ${attachment.id} has no download URL.`);
    }
    const downloadsDir = join(cacheDir, "downloads");
    mkdirSync(downloadsDir, { recursive: true });

    const headers: Record<string, string> = {};
    const apiKey = this.getLinqApiKey();
    if (apiKey && attachment.url.startsWith(this.apiBase)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const res = await this.fetchFn(attachment.url, { headers });
    if (!res.ok) {
      throw new Error(`Failed to download attachment ${attachment.id} (${res.status})`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    const ext =
      (attachment.filename && extname(attachment.filename)) ||
      guessExtension(attachment.mimeType);
    const localPath = join(
      downloadsDir,
      `linq-${attachment.id.replace(/[^A-Za-z0-9_-]/g, "")}${ext}`,
    );
    writeFileSync(localPath, bytes);
    return localPath;
  }
}

function guessExtension(mimeType: string): string {
  const mime = mimeType.toLowerCase();
  if (mime.includes("ogg") || mime.includes("opus")) return ".ogg";
  if (mime.includes("mp4") || mime.includes("m4a")) return ".m4a";
  if (mime.includes("caf")) return ".caf";
  if (mime.includes("mpeg") || mime.includes("mp3")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("png")) return ".png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";
  if (mime.includes("webp")) return ".webp";
  return ".bin";
}
