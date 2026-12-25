import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { readSecretFile, type TelegramConfig } from "../../config";
import { splitForMessaging } from "../formatter";
import type {
  Attachment,
  IncomingMessage,
  RelayTransportAdapter,
  SendMessageOptions,
  SentMessageReceipt,
  TapbackType,
} from "../types";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_MAX_CHUNK_CHARS = 4000;

const TAPBACK_TO_EMOJI: Record<TapbackType, string> = {
  seen: "👀",
  approve: "👍",
  reject: "👎",
  thanks: "❤️",
};

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  message_reaction?: {
    chat: { id: number };
    message_id: number;
    user?: { id: number };
    date: number;
    new_reaction?: Array<{ type: string; emoji?: string }>;
  };
  callback_query?: {
    id: string;
    from: { id: number };
    message?: TelegramMessage;
    data?: string;
  };
}

interface TelegramMessage {
  message_id: number;
  from?: { id: number; is_bot?: boolean };
  chat: { id: number };
  date: number;
  text?: string;
  caption?: string;
  voice?: {
    file_id: string;
    mime_type?: string;
    file_size?: number;
  };
  audio?: {
    file_id: string;
    mime_type?: string;
    file_name?: string;
    file_size?: number;
  };
  photo?: Array<{
    file_id: string;
    file_size?: number;
    width: number;
    height: number;
  }>;
  document?: {
    file_id: string;
    mime_type?: string;
    file_name?: string;
    file_size?: number;
  };
}

export interface TelegramTransportDeps {
  fetchFn?: typeof fetch;
  apiBase?: string;
  botToken?: string;
  stateDir: string;
}

export class TelegramTransport implements RelayTransportAdapter {
  readonly kind = "telegram" as const;
  private readonly config: TelegramConfig;
  private readonly fetchFn: typeof fetch;
  private readonly apiBase: string;
  private readonly botTokenOverride?: string;
  private readonly offsetFile: string;
  private offset: number;

  constructor(config: TelegramConfig, deps: TelegramTransportDeps) {
    this.config = config;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.apiBase = (deps.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, "");
    this.botTokenOverride = deps.botToken;
    this.offsetFile = join(deps.stateDir, "telegram-offset.json");
    this.offset = this.loadOffset();
  }

  private getBotToken(): string {
    return (
      this.botTokenOverride ??
      readSecretFile(this.config.botTokenFile, "Telegram bot token")
    );
  }

  private loadOffset(): number {
    if (!existsSync(this.offsetFile)) return 0;
    try {
      const parsed = JSON.parse(readFileSync(this.offsetFile, "utf-8")) as { offset?: number };
      return typeof parsed.offset === "number" ? parsed.offset : 0;
    } catch {
      return 0;
    }
  }

  private saveOffset(nextOffset: number): void {
    this.offset = nextOffset;
    mkdirSync(dirname(this.offsetFile), { recursive: true });
    const tmp = `${this.offsetFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ offset: nextOffset }, null, 2) + "\n", {
      mode: 0o600,
    });
    renameSync(tmp, this.offsetFile);
  }

  private async apiCall<T>(method: string, body?: Record<string, unknown>): Promise<T> {
    const token = this.getBotToken();
    const res = await this.fetchFn(`${this.apiBase}/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });

    const data = (await res.json().catch(() => ({ ok: false }))) as TelegramApiResponse<T>;
    if (!res.ok || !data.ok) {
      throw new Error(
        `Telegram API ${method} failed (${res.status}): ${data.description || "unknown error"}`,
      );
    }
    return data.result as T;
  }

  private isChatAllowed(chatId: string): boolean {
    return this.config.allowedChatIds.includes(chatId);
  }

  async poll(timeoutOverride?: number): Promise<IncomingMessage[]> {
    const timeout = timeoutOverride ?? this.config.pollTimeoutSeconds ?? 25;
    const updates = await this.apiCall<TelegramUpdate[]>("getUpdates", {
      offset: this.offset || undefined,
      timeout,
      allowed_updates: ["message", "message_reaction", "callback_query"],
    });

    if (!Array.isArray(updates) || updates.length === 0) {
      return [];
    }

    let maxUpdateId = this.offset - 1;
    const messages: IncomingMessage[] = [];

    for (const update of updates) {
      if (update.update_id > maxUpdateId) {
        maxUpdateId = update.update_id;
      }

      if (update.message) {
        const msg = update.message;
        if (msg.from?.is_bot) continue;
        const chatId = String(msg.chat.id);
        const senderId = String(msg.from?.id ?? msg.chat.id);
        if (!this.isChatAllowed(chatId)) continue;

        const attachments: Attachment[] = [];
        if (msg.voice) {
          attachments.push({
            id: `tg-voice-${msg.message_id}`,
            kind: "audio",
            mimeType: msg.voice.mime_type || "audio/ogg",
            fileId: msg.voice.file_id,
            filename: `voice-${msg.message_id}.ogg`,
            sizeBytes: msg.voice.file_size,
          });
        }
        if (msg.audio) {
          attachments.push({
            id: `tg-audio-${msg.message_id}`,
            kind: "audio",
            mimeType: msg.audio.mime_type || "audio/mpeg",
            fileId: msg.audio.file_id,
            filename: msg.audio.file_name || `audio-${msg.message_id}.mp3`,
            sizeBytes: msg.audio.file_size,
          });
        }
        if (msg.photo && msg.photo.length > 0) {
          const largest = msg.photo[msg.photo.length - 1];
          attachments.push({
            id: `tg-photo-${msg.message_id}`,
            kind: "image",
            mimeType: "image/jpeg",
            fileId: largest.file_id,
            filename: `photo-${msg.message_id}.jpg`,
            sizeBytes: largest.file_size,
          });
        }
        if (msg.document) {
          const mime = msg.document.mime_type || "application/octet-stream";
          attachments.push({
            id: `tg-doc-${msg.message_id}`,
            kind: mime.startsWith("audio/")
              ? "audio"
              : mime.startsWith("image/")
                ? "image"
                : "file",
            mimeType: mime,
            fileId: msg.document.file_id,
            filename: msg.document.file_name,
            sizeBytes: msg.document.file_size,
          });
        }

        const text = (msg.text || msg.caption || "").trim();
        if (!text && attachments.length === 0) continue;

        messages.push({
          id: `tg-${update.update_id}`,
          transport: "telegram",
          externalId: String(msg.message_id),
          senderId,
          chatId,
          threadId: `telegram:${chatId}`,
          timestamp: new Date(msg.date * 1000).toISOString(),
          text,
          attachments,
        });
      } else if (update.message_reaction) {
        const react = update.message_reaction;
        const chatId = String(react.chat.id);
        const senderId = String(react.user?.id ?? react.chat.id);
        if (!this.isChatAllowed(chatId)) continue;

        const emoji = react.new_reaction?.find((r) => r.emoji)?.emoji;
        const mapped = mapTelegramEmoji(emoji);
        if (!mapped) continue;

        messages.push({
          id: `tg-${update.update_id}`,
          transport: "telegram",
          externalId: String(react.message_id),
          senderId,
          chatId,
          threadId: `telegram:${chatId}`,
          timestamp: new Date(react.date * 1000).toISOString(),
          text: "",
          attachments: [],
          tapback: {
            type: mapped,
            targetMessageId: String(react.message_id),
            raw: emoji,
          },
        });
      } else if (update.callback_query) {
        const cb = update.callback_query;
        const chatId = String(cb.message?.chat.id ?? cb.from.id);
        const senderId = String(cb.from.id);
        if (!this.isChatAllowed(chatId)) continue;

        messages.push({
          id: `tg-${update.update_id}`,
          transport: "telegram",
          externalId: String(cb.message?.message_id ?? cb.id),
          senderId,
          chatId,
          threadId: `telegram:${chatId}`,
          timestamp: new Date().toISOString(),
          text: "",
          attachments: [],
          callbackData: cb.data,
          callbackQueryId: cb.id,
        });
      }
    }

    if (maxUpdateId >= this.offset) {
      this.saveOffset(maxUpdateId + 1);
    }

    return messages;
  }

  async sendMessage(
    chatId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<SentMessageReceipt> {
    const chunks = splitForMessaging(text, TELEGRAM_MAX_CHUNK_CHARS);
    if (chunks.length === 0) {
      return { messageId: "", chunksSent: 0 };
    }

    let lastMessageId = "";
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const body: Record<string, unknown> = {
        chat_id: chatId,
        text: chunks[i],
        disable_web_page_preview: true,
      };
      if (i === 0 && options?.replyToMessageId && /^\d+$/.test(options.replyToMessageId)) {
        body.reply_to_message_id = Number(options.replyToMessageId);
      }
      if (isLast && options?.inlineApprovalButtons && options.approvalId) {
        body.reply_markup = {
          inline_keyboard: [
            [
              { text: "👍 Ja, godkjenn", callback_data: `approve:${options.approvalId}` },
              { text: "👎 Nei, avbryt", callback_data: `reject:${options.approvalId}` },
            ],
          ],
        };
      }

      const sent = await this.apiCall<{ message_id: number }>("sendMessage", body);
      lastMessageId = String(sent.message_id);
    }

    return { messageId: lastMessageId, chunksSent: chunks.length };
  }

  async sendTapback(
    chatId: string,
    messageId: string,
    tapback: TapbackType,
  ): Promise<void> {
    if (!messageId || !/^\d+$/.test(messageId)) return;
    try {
      await this.apiCall("setMessageReaction", {
        chat_id: chatId,
        message_id: Number(messageId),
        reaction: [{ type: "emoji", emoji: TAPBACK_TO_EMOJI[tapback] }],
      });
    } catch {
      // Reactions are best-effort
    }
  }

  async sendTyping(chatId: string): Promise<void> {
    try {
      await this.apiCall("sendChatAction", {
        chat_id: chatId,
        action: "typing",
      });
    } catch {
      // Best-effort
    }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    try {
      await this.apiCall("answerCallbackQuery", {
        callback_query_id: callbackQueryId,
        text,
      });
    } catch {
      // Best-effort
    }
  }

  async downloadAttachment(attachment: Attachment, cacheDir: string): Promise<string> {
    if (!attachment.fileId) {
      throw new Error(`Telegram attachment ${attachment.id} has no fileId.`);
    }
    const fileInfo = await this.apiCall<{ file_path?: string }>("getFile", {
      file_id: attachment.fileId,
    });
    if (!fileInfo.file_path) {
      throw new Error(`Telegram getFile returned no file_path for ${attachment.id}`);
    }

    const token = this.getBotToken();
    const res = await this.fetchFn(
      `${this.apiBase}/file/bot${token}/${fileInfo.file_path}`,
    );
    if (!res.ok) {
      throw new Error(`Failed to download Telegram file (${res.status})`);
    }

    const downloadsDir = join(cacheDir, "downloads");
    mkdirSync(downloadsDir, { recursive: true });

    const ext =
      (attachment.filename && extname(attachment.filename)) ||
      extname(fileInfo.file_path) ||
      (attachment.kind === "audio" ? ".ogg" : ".bin");
    const localPath = join(
      downloadsDir,
      `tg-${attachment.id.replace(/[^A-Za-z0-9_-]/g, "")}${ext}`,
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    writeFileSync(localPath, bytes);
    return localPath;
  }
}

function mapTelegramEmoji(emoji: string | undefined): TapbackType | undefined {
  if (!emoji) return undefined;
  if (emoji === "👍") return "approve";
  if (emoji === "👎") return "reject";
  if (emoji === "❤️" || emoji === "❤") return "thanks";
  if (emoji === "👀") return "seen";
  return undefined;
}
