import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ApprovalCategory, PendingApproval } from "./types";

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface ApprovalStoreFile {
  version: 1;
  latestAssistantTurnByThread: Record<
    string,
    {
      turnId: string;
      approvalId?: string;
      timestamp: string;
    }
  >;
  approvals: PendingApproval[];
}

function emptyStore(): ApprovalStoreFile {
  return {
    version: 1,
    latestAssistantTurnByThread: {},
    approvals: [],
  };
}

/**
 * Strips raw file paths, backticks, shell flags, and command-like fragments so
 * approval prompts stay clean, one-line, plain language for SMS/iMessage/Telegram.
 */
export function sanitizePlainSummary(raw: string): string {
  const cleaned = raw
    .replace(/`[^`]*`/g, "")
    .replace(/(?:~|\/[A-Za-z0-9._-]+)(?:\/[A-Za-z0-9._@+-]+)+/g, "den aktuelle filen")
    .replace(/\s--?[A-Za-z0-9-]+(?:=\S+)?/g, "")
    .replace(/[|;&<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

const CATEGORY_FALLBACK_QUESTIONS: Record<ApprovalCategory, string> = {
  delete: "Kan jeg slette disse dataene eller filene?",
  deploy_service: "Kan jeg rulle ut endringen eller styre tjenesten?",
  publish_outbound: "Kan jeg publisere eller sende dette ut?",
  money: "Kan jeg gjennomføre denne betalingen eller bestillingen?",
  write_sensitive: "Kan jeg oppdatere en sensitiv konfigurasjonsfil?",
  compound_risk: "Kan jeg kjøre denne sammensatte handlingen som endrer eller sletter data?",
};

/**
 * Builds a single-line plain-language approval question with no raw shell commands
 * or file paths.
 */
export function formatPlainApprovalQuestion(
  category: ApprovalCategory,
  summary?: string,
): string {
  const base = summary ? sanitizePlainSummary(summary) : "";
  let sentence = base || CATEGORY_FALLBACK_QUESTIONS[category];
  sentence = sentence.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  if (!sentence.endsWith("?")) {
    sentence = sentence.replace(/[.!]+$/, "") + "?";
  }
  return `${sentence} Svar ja eller 👍 for å godkjenne, eller nei/👎 for å avbryte.`;
}

export class ApprovalStore {
  readonly filePath: string;
  private readonly ttlMs: number;

  constructor(stateDir: string, ttlMs = DEFAULT_APPROVAL_TTL_MS) {
    this.filePath = join(stateDir, "approvals.json");
    this.ttlMs = ttlMs;
  }

  private read(): ApprovalStoreFile {
    if (!existsSync(this.filePath)) {
      return emptyStore();
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<ApprovalStoreFile>;
      return {
        version: 1,
        latestAssistantTurnByThread: parsed.latestAssistantTurnByThread ?? {},
        approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
      };
    } catch {
      return emptyStore();
    }
  }

  private write(data: ApprovalStoreFile): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    // Keep file compact by retaining the last 200 entries
    const trimmed: ApprovalStoreFile = {
      ...data,
      approvals: data.approvals.slice(-200),
    };
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  private expireStale(data: ApprovalStoreFile, nowMs: number): void {
    for (const item of data.approvals) {
      if (item.status === "pending" && Date.parse(item.expiresAt) <= nowMs) {
        item.status = "expired";
        item.resolvedAt = new Date(nowMs).toISOString();
      }
    }
  }

  /**
   * Creates a new pending approval for a thread and supersedes any older pending
   * approvals in the same thread so only the latest question can be approved.
   */
  createPending(input: {
    threadId: string;
    senderId: string;
    actionKey: string;
    category: ApprovalCategory;
    summary: string;
    originalPrompt?: string;
    nowMs?: number;
  }): PendingApproval {
    const nowMs = input.nowMs ?? Date.now();
    const data = this.read();
    this.expireStale(data, nowMs);

    for (const existing of data.approvals) {
      if (existing.threadId === input.threadId && existing.status === "pending") {
        existing.status = "superseded";
        existing.resolvedAt = new Date(nowMs).toISOString();
      }
    }

    const id = `apr_${nowMs.toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    const prompt = formatPlainApprovalQuestion(input.category, input.summary);
    const record: PendingApproval = {
      id,
      threadId: input.threadId,
      senderId: input.senderId,
      actionKey: input.actionKey,
      category: input.category,
      summary: sanitizePlainSummary(input.summary) || CATEGORY_FALLBACK_QUESTIONS[input.category],
      prompt,
      status: "pending",
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
      consumed: false,
      originalPrompt: input.originalPrompt,
    };

    data.approvals.push(record);
    data.latestAssistantTurnByThread[input.threadId] = {
      turnId: id,
      approvalId: id,
      timestamp: record.createdAt,
    };
    this.write(data);
    return record;
  }

  /**
   * Records that the DA sent a message in a thread.
   * If the message is NOT the approval prompt (approvalId omitted or different),
   * any older pending approval in that thread is superseded because it is no
   * longer the latest question from the DA.
   */
  recordAssistantReply(
    threadId: string,
    turnId: string,
    approvalId?: string,
    nowMs = Date.now(),
  ): void {
    const data = this.read();
    this.expireStale(data, nowMs);

    if (!approvalId) {
      for (const item of data.approvals) {
        if (item.threadId === threadId && item.status === "pending") {
          item.status = "superseded";
          item.resolvedAt = new Date(nowMs).toISOString();
        }
      }
    } else {
      const target = data.approvals.find((a) => a.id === approvalId);
      if (target) {
        target.assistantMessageId = turnId;
      }
    }

    data.latestAssistantTurnByThread[threadId] = {
      turnId,
      approvalId,
      timestamp: new Date(nowMs).toISOString(),
    };
    this.write(data);
  }

  /**
   * Returns the active pending approval for a thread ONLY if it is unexpired
   * AND is still the latest question sent by the DA in that thread.
   */
  getActivePending(threadId: string, nowMs = Date.now()): PendingApproval | null {
    const data = this.read();
    this.expireStale(data, nowMs);
    const latest = data.latestAssistantTurnByThread[threadId];
    if (!latest?.approvalId) {
      return null;
    }
    const found = data.approvals.find(
      (a) =>
        a.id === latest.approvalId &&
        a.threadId === threadId &&
        a.status === "pending" &&
        Date.parse(a.expiresAt) > nowMs,
    );
    return found ?? null;
  }

  /**
   * Resolves the active pending approval in a thread (or a specific approvalId
   * from an inline button) with "approve" or "reject".
   */
  resolve(
    threadId: string,
    decision: "approve" | "reject",
    options?: { approvalId?: string; nowMs?: number },
  ): PendingApproval | null {
    const nowMs = options?.nowMs ?? Date.now();
    const data = this.read();
    this.expireStale(data, nowMs);

    const latest = data.latestAssistantTurnByThread[threadId];
    const targetId = options?.approvalId ?? latest?.approvalId;
    if (!targetId) {
      this.write(data);
      return null;
    }

    // Must still be the latest question from the DA in this thread
    if (latest?.approvalId !== targetId) {
      this.write(data);
      return null;
    }

    const item = data.approvals.find(
      (a) => a.id === targetId && a.threadId === threadId && a.status === "pending",
    );
    if (!item || Date.parse(item.expiresAt) <= nowMs) {
      this.write(data);
      return null;
    }

    item.status = decision === "approve" ? "approved" : "rejected";
    item.resolvedAt = new Date(nowMs).toISOString();
    if (decision === "approve") {
      item.consumed = false;
    }
    this.write(data);
    return item;
  }

  /**
   * Checks whether an approved, unexpired, unconsumed one-time approval exists
   * for the given actionKey (optionally scoped to threadId), and consumes it atomically.
   */
  consumeApprovedAction(
    actionKey: string,
    options?: { threadId?: string; nowMs?: number },
  ): PendingApproval | null {
    const nowMs = options?.nowMs ?? Date.now();
    const data = this.read();
    this.expireStale(data, nowMs);

    const match = [...data.approvals]
      .reverse()
      .find(
        (a) =>
          a.actionKey === actionKey &&
          a.status === "approved" &&
          a.consumed !== true &&
          Date.parse(a.expiresAt) > nowMs &&
          (!options?.threadId || a.threadId === options.threadId),
      );

    if (!match) {
      return null;
    }

    match.consumed = true;
    match.consumedAt = new Date(nowMs).toISOString();
    this.write(data);
    return match;
  }

  listPending(nowMs = Date.now()): PendingApproval[] {
    const data = this.read();
    this.expireStale(data, nowMs);
    return data.approvals.filter(
      (a) => a.status === "pending" && Date.parse(a.expiresAt) > nowMs,
    );
  }
}
