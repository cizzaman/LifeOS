import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ThreadMessage, ThreadState, TransportKind } from "./types";

interface ThreadStoreFile {
  version: 1;
  threads: Record<string, ThreadState>;
}

const DEFAULT_MAX_RECENT_MESSAGES = 12;
const MAX_SUMMARY_CHARS = 1600;
const MAX_MESSAGE_SNIPPET_CHARS = 400;

function emptyStore(): ThreadStoreFile {
  return { version: 1, threads: {} };
}

function truncate(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
}

function foldIntoSummary(existingSummary: string, evicted: ThreadMessage[]): string {
  const lines: string[] = [];
  if (existingSummary.trim()) {
    lines.push(existingSummary.trim());
  }
  for (const msg of evicted) {
    const who = msg.role === "user" ? "Bruker" : msg.role === "assistant" ? "DA" : "System";
    lines.push(`${who}: ${truncate(msg.text, 140)}`);
  }
  const combined = lines.join(" | ");
  if (combined.length <= MAX_SUMMARY_CHARS) {
    return combined;
  }
  return "…" + combined.slice(combined.length - (MAX_SUMMARY_CHARS - 1));
}

export class ThreadMemoryStore {
  readonly filePath: string;
  private readonly maxRecentMessages: number;

  constructor(stateDir: string, maxRecentMessages = DEFAULT_MAX_RECENT_MESSAGES) {
    this.filePath = join(stateDir, "threads.json");
    this.maxRecentMessages = Math.max(2, maxRecentMessages);
  }

  private read(): ThreadStoreFile {
    if (!existsSync(this.filePath)) {
      return emptyStore();
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<ThreadStoreFile>;
      return {
        version: 1,
        threads: parsed.threads && typeof parsed.threads === "object" ? parsed.threads : {},
      };
    } catch {
      return emptyStore();
    }
  }

  private write(data: ThreadStoreFile): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  getThread(threadId: string): ThreadState | null {
    const data = this.read();
    return data.threads[threadId] ?? null;
  }

  listThreads(): ThreadState[] {
    const data = this.read();
    return Object.values(data.threads).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  appendMessage(input: {
    threadId: string;
    senderId: string;
    transport: TransportKind;
    role: "user" | "assistant" | "system";
    text: string;
    timestamp?: string;
    messageId?: string;
    approvalId?: string;
  }): ThreadState {
    const data = this.read();
    const now = input.timestamp ?? new Date().toISOString();
    const existing: ThreadState = data.threads[input.threadId] ?? {
      threadId: input.threadId,
      senderId: input.senderId,
      transport: input.transport,
      summary: "",
      messages: [],
      updatedAt: now,
    };

    const entry: ThreadMessage = {
      role: input.role,
      text: truncate(input.text, MAX_MESSAGE_SNIPPET_CHARS),
      timestamp: now,
      messageId: input.messageId,
      approvalId: input.approvalId,
    };

    existing.messages.push(entry);
    existing.updatedAt = now;
    if (input.role === "assistant") {
      existing.lastAssistantMessageId = input.messageId;
      existing.lastAssistantApprovalId = input.approvalId;
    }

    if (existing.messages.length > this.maxRecentMessages) {
      const overflow = existing.messages.length - this.maxRecentMessages;
      const evicted = existing.messages.splice(0, overflow);
      existing.summary = foldIntoSummary(existing.summary, evicted);
    }

    data.threads[input.threadId] = existing;
    this.write(data);
    return existing;
  }

  /**
   * Builds a compact prompt with rolling summary, recent thread turns,
   * LifeOS memory pointer, and texting formatting rules.
   */
  buildPrompt(input: {
    threadId: string;
    userMessage: string;
    attachmentsNote?: string;
    voiceReplyMaxSentences?: number;
  }): string {
    const thread = this.getThread(input.threadId);
    const sections: string[] = [
      "[LifeOS Tex / Relay Context]",
      "Du svarer eieren via mobilmelding (Telegram/iMessage). Svar kort, klart og rett på sak uten ANSI-farger eller ASCII-bannere.",
      "Bruk LifeOS-minnet i ~/.claude/LIFEOS/MEMORY/ når det er relevant. Hvis TextingGuard blokkerer en sensitiv handling, still nøyaktig ett kort spørsmål i klartekst uten rå kommandoer eller filstier, og vent på ja eller 👍.",
    ];

    if (input.voiceReplyMaxSentences) {
      sections.push(
        `Hold oppsummeringen egnet for kort tale (maks ${input.voiceReplyMaxSentences} setninger hvis mulig).`,
      );
    }

    if (thread?.summary) {
      sections.push(`\n[Tidligere trådsammendrag]\n${thread.summary}`);
    }

    if (thread && thread.messages.length > 0) {
      const historyLines = thread.messages.map((m) => {
        const label = m.role === "user" ? "Eier" : m.role === "assistant" ? "DA" : "System";
        return `- ${label}: ${m.text}`;
      });
      sections.push(`\n[Siste meldinger i tråden]\n${historyLines.join("\n")}`);
    }

    if (input.attachmentsNote) {
      sections.push(`\n[Vedlegg]\n${input.attachmentsNote}`);
    }

    sections.push(`\n[Ny melding fra eier]\n${input.userMessage.trim()}`);
    return sections.join("\n");
  }
}
