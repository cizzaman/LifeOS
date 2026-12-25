import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RelayConfig } from "../config";
import { transcribeAudio, type TranscriptionResult } from "../transcribe/transcribe";
import { ApprovalStore } from "./approvals";
import {
  cleanClaudeOutput,
  isStopCommand,
  isThanksMessage,
  parseApprovalReply,
  summarizeForVoice,
} from "./formatter";
import { ThreadMemoryStore } from "./thread-memory";
import type {
  ActiveTask,
  IncomingMessage,
  PendingApproval,
  RelayTransportAdapter,
} from "./types";

export interface ClaudeRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  killed: boolean;
}

export interface ClaudeExecutionHandle {
  promise: Promise<ClaudeRunResult>;
  kill: () => void;
}

export type ClaudeSpawner = (params: {
  binary: string;
  prompt: string;
  maxTurns: number;
  timeoutMs: number;
  cwd?: string;
  env: Record<string, string | undefined>;
}) => ClaudeExecutionHandle;

export interface SessionRunnerDeps {
  spawner?: ClaudeSpawner;
  transcribeFn?: (
    audioPath: string,
    whisperCfg: RelayConfig["whisper"],
    opts?: { cacheDir?: string },
  ) => Promise<TranscriptionResult>;
  nowFn?: () => number;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export function defaultClaudeSpawner(params: {
  binary: string;
  prompt: string;
  maxTurns: number;
  timeoutMs: number;
  cwd?: string;
  env: Record<string, string | undefined>;
}): ClaudeExecutionHandle {
  const args = [
    params.binary,
    "-p",
    params.prompt,
    "--max-turns",
    String(params.maxTurns),
    "--output-format",
    "text",
  ];

  const proc = Bun.spawn(args, {
    cwd: params.cwd,
    env: params.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let killed = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const kill = () => {
    if (killed) return;
    killed = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    forceKillTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, 3000);
  };

  const timeoutTimer = setTimeout(() => {
    kill();
  }, params.timeoutMs);

  const promise = (async (): Promise<ClaudeRunResult> => {
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode, killed };
    } finally {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    }
  })();

  return { promise, kill };
}

export class SessionRunner {
  private readonly config: RelayConfig;
  private readonly approvals: ApprovalStore;
  private readonly threads: ThreadMemoryStore;
  private readonly spawner: ClaudeSpawner;
  private readonly transcribeFn: NonNullable<SessionRunnerDeps["transcribeFn"]>;
  private readonly nowFn: () => number;
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private readonly activeTasks = new Map<string, ActiveTask>();

  constructor(
    config: RelayConfig,
    approvals: ApprovalStore,
    threads: ThreadMemoryStore,
    deps?: SessionRunnerDeps,
  ) {
    this.config = config;
    this.approvals = approvals;
    this.threads = threads;
    this.spawner = deps?.spawner ?? defaultClaudeSpawner;
    this.transcribeFn = deps?.transcribeFn ?? transcribeAudio;
    this.nowFn = deps?.nowFn ?? (() => Date.now());
    this.log = deps?.logger ?? console;
  }

  getActiveTasks(): ActiveTask[] {
    return Array.from(this.activeTasks.values());
  }

  cancelAll(): void {
    for (const task of this.activeTasks.values()) {
      task.status = "cancelled";
      task.kill();
    }
    this.activeTasks.clear();
  }

  async handleIncoming(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
  ): Promise<void> {
    // 1. Handle inline callback approval button (Telegram)
    if (msg.callbackData) {
      await this.handleCallbackApproval(msg, transport);
      return;
    }

    // 2. Check active task for this thread (Stop / Steering)
    const active = this.activeTasks.get(msg.threadId);
    if (active && active.status === "running") {
      if (isStopCommand(msg.text)) {
        active.status = "cancelled";
        active.kill();
        this.activeTasks.delete(msg.threadId);
        await transport.sendMessage(msg.chatId, "Oppgaven er stoppet.");
        return;
      }

      const steeringText = await this.materializeMessageText(msg, transport);
      if (steeringText) {
        active.steeringQueue.push(steeringText);
        this.writeSteeringFile(msg.threadId, active.steeringQueue);
        await transport.sendTapback(msg.chatId, msg.externalId, "seen");
      }
      return;
    }

    // 3. Stop command when nothing is running
    if (isStopCommand(msg.text) && msg.attachments.length === 0) {
      await transport.sendMessage(msg.chatId, "Ingen aktiv jobb å stoppe akkurat nå.");
      return;
    }

    // 4. Pending approval check (text "ja"/"nei" or 👍/👎 tapback)
    const pending = this.approvals.getActivePending(msg.threadId, this.nowFn());
    if (pending) {
      const decision = parseApprovalReply(msg.text, msg.tapback);
      if (decision) {
        await this.processApprovalDecision(msg, transport, pending, decision);
        return;
      }
    }

    // 5. Pure thanks message -> ❤️ reaction instead of starting a new session
    if (
      msg.attachments.length === 0 &&
      !msg.tapback &&
      isThanksMessage(msg.text)
    ) {
      await transport.sendTapback(msg.chatId, msg.externalId, "thanks");
      return;
    }

    // Ignore bare tapbacks that are not answering an active approval
    if (!msg.text.trim() && msg.attachments.length === 0 && msg.tapback) {
      return;
    }

    // 6. Seen reaction + typing indicator immediately
    await Promise.all([
      transport.sendTapback(msg.chatId, msg.externalId, "seen"),
      transport.sendTyping(msg.chatId),
    ]);

    // 7. Download attachments & locally transcribe voice notes before starting Claude
    const { combinedText, attachmentsNote } = await this.prepareIncomingContent(
      msg,
      transport,
    );
    if (!combinedText && !attachmentsNote) {
      return;
    }

    this.threads.appendMessage({
      threadId: msg.threadId,
      senderId: msg.senderId,
      transport: msg.transport,
      role: "user",
      text: combinedText || "[Vedlegg]",
      timestamp: msg.timestamp,
      messageId: msg.externalId,
    });

    await this.runTask({
      threadId: msg.threadId,
      senderId: msg.senderId,
      chatId: msg.chatId,
      transport,
      userMessage: combinedText || "Se vedlagt fil.",
      attachmentsNote,
      replyToMessageId: msg.externalId,
    });
  }

  private async handleCallbackApproval(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
  ): Promise<void> {
    const match = /^(approve|reject):(.+)$/.exec(msg.callbackData || "");
    if (!match) return;
    const decision = match[1] as "approve" | "reject";
    const approvalId = match[2];

    const pending = this.approvals.getActivePending(msg.threadId, this.nowFn());
    if (!pending || pending.id !== approvalId) {
      if (msg.callbackQueryId && transport.answerCallbackQuery) {
        await transport.answerCallbackQuery(
          msg.callbackQueryId,
          "Denne godkjenningen er utløpt eller erstattet.",
        );
      }
      return;
    }

    if (msg.callbackQueryId && transport.answerCallbackQuery) {
      await transport.answerCallbackQuery(
        msg.callbackQueryId,
        decision === "approve" ? "Godkjent" : "Avvist",
      );
    }

    await this.processApprovalDecision(msg, transport, pending, decision);
  }

  private async processApprovalDecision(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
    pending: PendingApproval,
    decision: "approve" | "reject",
  ): Promise<void> {
    const resolved = this.approvals.resolve(msg.threadId, decision, {
      approvalId: pending.id,
      nowMs: this.nowFn(),
    });
    if (!resolved) {
      await transport.sendMessage(
        msg.chatId,
        "Godkjenningen var ikke lenger gyldig (utløpt eller erstattet av nyere melding).",
      );
      return;
    }

    if (decision === "reject") {
      await transport.sendTapback(msg.chatId, msg.externalId, "seen");
      const sent = await transport.sendMessage(
        msg.chatId,
        "Den er grei, handlingen er avbrutt.",
      );
      this.approvals.recordAssistantReply(msg.threadId, sent.messageId, undefined, this.nowFn());
      this.threads.appendMessage({
        threadId: msg.threadId,
        senderId: msg.senderId,
        transport: msg.transport,
        role: "assistant",
        text: "Handlingen ble avvist av eieren og avbrutt.",
        messageId: sent.messageId,
      });
      return;
    }

    // Approved: resume the original task once so TextingGuard can consume the one-time token
    await Promise.all([
      transport.sendTapback(msg.chatId, msg.externalId, "seen"),
      transport.sendTyping(msg.chatId),
    ]);

    const resumePrompt = pending.originalPrompt
      ? `Eieren godkjente handlingen (${pending.summary}). Fullfør forespørselen nå: ${pending.originalPrompt}`
      : `Eieren godkjente handlingen (${pending.summary}). Gjennomfør den nå og gi en kort bekreftelse.`;

    await this.runTask({
      threadId: msg.threadId,
      senderId: msg.senderId,
      chatId: msg.chatId,
      transport,
      userMessage: resumePrompt,
      replyToMessageId: msg.externalId,
    });
  }

  private async materializeMessageText(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
  ): Promise<string> {
    const { combinedText } = await this.prepareIncomingContent(msg, transport);
    return combinedText;
  }

  private async prepareIncomingContent(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
  ): Promise<{ combinedText: string; attachmentsNote?: string }> {
    const parts: string[] = [];
    if (msg.text.trim()) {
      parts.push(msg.text.trim());
    }

    const attachmentNotes: string[] = [];
    for (const att of msg.attachments) {
      try {
        const localPath =
          att.localPath ||
          (await transport.downloadAttachment(att, this.config.cacheDir));
        att.localPath = localPath;

        if (att.kind === "audio") {
          const tx = await this.transcribeFn(localPath, this.config.whisper, {
            cacheDir: this.config.cacheDir,
          });
          if (tx.text) {
            parts.push(`[Talemelding (${tx.language})]: ${tx.text}`);
          } else {
            parts.push("[Talemelding uten gjenkjennbar tale]");
          }
        } else {
          attachmentNotes.push(
            `- ${att.kind} (${att.mimeType}): ${localPath}`,
          );
        }
      } catch (err) {
        this.log.warn(
          `[relay] Failed to process attachment ${att.id}:`,
          err instanceof Error ? err.message : String(err),
        );
        attachmentNotes.push(`- ${att.kind}: kunne ikke lastes ned eller transkriberes`);
      }
    }

    return {
      combinedText: parts.join("\n").trim(),
      attachmentsNote: attachmentNotes.length > 0 ? attachmentNotes.join("\n") : undefined,
    };
  }

  private steeringFilePath(threadId: string): string {
    const safe = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
    return join(this.config.stateDir, `steering-${safe}.txt`);
  }

  private writeSteeringFile(threadId: string, queue: string[]): void {
    mkdirSync(this.config.stateDir, { recursive: true });
    writeFileSync(this.steeringFilePath(threadId), queue.join("\n---\n") + "\n", {
      mode: 0o600,
    });
  }

  private clearSteeringFile(threadId: string): void {
    try {
      unlinkSync(this.steeringFilePath(threadId));
    } catch {
      // ignore if absent
    }
  }

  private async runTask(params: {
    threadId: string;
    senderId: string;
    chatId: string;
    transport: RelayTransportAdapter;
    userMessage: string;
    attachmentsNote?: string;
    replyToMessageId?: string;
  }): Promise<void> {
    const { threadId, senderId, chatId, transport, userMessage, attachmentsNote } = params;

    const prompt = this.threads.buildPrompt({
      threadId,
      userMessage,
      attachmentsNote,
      voiceReplyMaxSentences: this.config.voiceReply.enabled
        ? this.config.voiceReply.maxSentences
        : undefined,
    });

    const steeringFile = this.steeringFilePath(threadId);
    this.clearSteeringFile(threadId);

    const pendingBefore = this.approvals.getActivePending(threadId, this.nowFn())?.id;

    const handle = this.spawner({
      binary: this.config.claude.binary,
      prompt,
      maxTurns: this.config.claude.maxTurns,
      timeoutMs: this.config.claude.timeoutMs,
      cwd: this.config.claude.workingDirectory,
      env: {
        ...process.env,
        LIFEOS_TEXTING_SESSION: "1",
        LIFEOS_TEXTING_GUARD_SCOPE: this.config.guardScope,
        LIFEOS_RELAY_STATE_DIR: this.config.stateDir,
        LIFEOS_RELAY_CACHE_DIR: this.config.cacheDir,
        LIFEOS_RELAY_THREAD_ID: threadId,
        LIFEOS_RELAY_SENDER_ID: senderId,
        LIFEOS_RELAY_ORIGINAL_PROMPT: userMessage.slice(0, 600),
        LIFEOS_RELAY_STEERING_FILE: steeringFile,
      },
    });

    const task: ActiveTask = {
      id: `task_${this.nowFn().toString(36)}`,
      threadId,
      senderId,
      transport: transport.kind,
      chatId,
      startedAt: this.nowFn(),
      prompt: userMessage,
      status: "running",
      progressCount: 0,
      steeringQueue: [],
      kill: handle.kill,
    };
    this.activeTasks.set(threadId, task);

    // Progress updates: first after ~2 min, then every ~10 min, max 3
    let firstTimer: ReturnType<typeof setTimeout> | undefined;
    let intervalTimer: ReturnType<typeof setInterval> | undefined;

    const emitProgress = async () => {
      if (task.status !== "running") return;
      if (task.progressCount >= this.config.claude.maxProgressUpdates) return;
      task.progressCount += 1;
      const mins = Math.max(1, Math.round((this.nowFn() - task.startedAt) / 60_000));
      await transport.sendTyping(chatId);
      await transport.sendMessage(
        chatId,
        `Jobber fortsatt med oppgaven (${mins} min). Svar "stopp" hvis jeg skal avbryte.`,
      );
    };

    if (this.config.claude.maxProgressUpdates > 0) {
      firstTimer = setTimeout(() => {
        void emitProgress();
        if (this.config.claude.maxProgressUpdates > 1) {
          intervalTimer = setInterval(() => {
            if (task.progressCount >= this.config.claude.maxProgressUpdates) {
              if (intervalTimer) clearInterval(intervalTimer);
              return;
            }
            void emitProgress();
          }, this.config.claude.progressIntervalMs);
        }
      }, this.config.claude.progressFirstMs);
    }

    let result: ClaudeRunResult;
    try {
      result = await handle.promise;
    } finally {
      if (firstTimer) clearTimeout(firstTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      this.activeTasks.delete(threadId);
      this.clearSteeringFile(threadId);
    }

    if (task.status === "cancelled") {
      return;
    }

    // Did TextingGuard create a fresh pending approval during this run?
    const pendingAfter = this.approvals.getActivePending(threadId, this.nowFn());
    if (pendingAfter && pendingAfter.id !== pendingBefore) {
      const receipt = await transport.sendMessage(chatId, pendingAfter.prompt, {
        replyToMessageId: params.replyToMessageId,
        approvalId: pendingAfter.id,
        inlineApprovalButtons: transport.kind === "telegram",
      });
      this.approvals.recordAssistantReply(
        threadId,
        receipt.messageId,
        pendingAfter.id,
        this.nowFn(),
      );
      this.threads.appendMessage({
        threadId,
        senderId,
        transport: transport.kind,
        role: "assistant",
        text: pendingAfter.prompt,
        messageId: receipt.messageId,
        approvalId: pendingAfter.id,
      });
      return;
    }

    const cleanedOut = cleanClaudeOutput(result.stdout);
    let replyText = cleanedOut;
    if (!replyText) {
      if (result.killed) {
        replyText = "Økten ble tidsavbrutt før den rakk å bli ferdig.";
      } else if (result.exitCode !== 0) {
        const errSnippet = cleanClaudeOutput(result.stderr).slice(0, 300);
        replyText = errSnippet
          ? `Noe gikk galt under kjøringen: ${errSnippet}`
          : "Noe gikk galt under kjøringen. Prøv igjen eller send mer kontekst.";
      } else {
        replyText = "Ferdig.";
      }
    }

    if (this.config.voiceReply.enabled) {
      const shortVoice = summarizeForVoice(replyText, this.config.voiceReply.maxSentences);
      if (shortVoice && shortVoice.length < replyText.length) {
        replyText = `${replyText}\n\n[Kort]: ${shortVoice}`;
      }
    }

    const sent = await transport.sendMessage(chatId, replyText, {
      replyToMessageId: params.replyToMessageId,
    });
    this.approvals.recordAssistantReply(threadId, sent.messageId, undefined, this.nowFn());
    this.threads.appendMessage({
      threadId,
      senderId,
      transport: transport.kind,
      role: "assistant",
      text: replyText,
      messageId: sent.messageId,
    });

    // If steering messages arrived while running, process them in one follow-up pass
    if (task.steeringQueue.length > 0) {
      const steeringCombined = task.steeringQueue.join("\n");
      this.threads.appendMessage({
        threadId,
        senderId,
        transport: transport.kind,
        role: "user",
        text: `[Styring]: ${steeringCombined}`,
      });
      await this.runTask({
        threadId,
        senderId,
        chatId,
        transport,
        userMessage: `Oppfølging fra eieren mens forrige steg kjørte: ${steeringCombined}`,
      });
    }
  }
}
