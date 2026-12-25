import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { check as textingGuardCheck } from "../../../hooks/TextingGuard.hook";
import {
  isSenderAllowed,
  normalizeSenderId,
  RelayConfigError,
  validateConfig,
  type RelayConfig,
} from "../config";
import { detectWhisperBackend, resolveMlxModel } from "../transcribe/transcribe";
import {
  computeHmacSha256Hex,
  createWorkerHandler,
  type KVNamespace,
  type WorkerEnv,
} from "../worker/src/index";
import {
  ApprovalStore,
  DEFAULT_APPROVAL_TTL_MS,
  formatPlainApprovalQuestion,
} from "./approvals";
import {
  cleanClaudeOutput,
  isStopCommand,
  isThanksMessage,
  parseApprovalReply,
  splitForMessaging,
  stripAnsi,
  summarizeForVoice,
} from "./formatter";
import { renderLaunchdPlist, renderSystemdUnit } from "./Install";
import { RelayDaemon } from "./relay";
import type { ClaudeSpawner } from "./session-runner";
import { ThreadMemoryStore } from "./thread-memory";
import type {
  Attachment,
  IncomingMessage,
  RelayTransportAdapter,
  SendMessageOptions,
  SentMessageReceipt,
  TapbackType,
} from "./types";

let testRoot: string;

beforeEach(() => {
  const base = join(homedir(), ".cache", "lifeos-relay-tests");
  mkdirSync(base, { recursive: true });
  testRoot = join(base, `relay-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  mkdirSync(testRoot, { recursive: true });
});

afterEach(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

function makeConfig(overrides?: Partial<RelayConfig>): RelayConfig {
  return {
    transport: "telegram",
    allowedSenders: ["123456789", "+4790000000"],
    guardScope: "strict",
    whisper: {
      backend: "auto",
      model: "NbAiLab/nb-whisper-medium",
      language: "auto",
      device: "auto",
    },
    claude: {
      binary: "claude",
      timeoutMs: 60_000,
      maxTurns: 10,
      progressFirstMs: 120_000,
      progressIntervalMs: 600_000,
      maxProgressUpdates: 3,
    },
    telegram: {
      botTokenFile: join(testRoot, "bot-token"),
      allowedChatIds: ["123456789"],
    },
    voiceReply: {
      enabled: false,
      maxSentences: 2,
    },
    stateDir: join(testRoot, "state"),
    cacheDir: join(testRoot, "cache"),
    ...overrides,
  };
}

class MockTransport implements RelayTransportAdapter {
  readonly kind = "telegram" as const;
  queue: IncomingMessage[] = [];
  sentMessages: Array<{ chatId: string; text: string; options?: SendMessageOptions; id: string }> = [];
  tapbacks: Array<{ chatId: string; messageId: string; tapback: TapbackType }> = [];
  typingCalls: string[] = [];
  private seq = 100;

  async poll(): Promise<IncomingMessage[]> {
    const out = [...this.queue];
    this.queue = [];
    return out;
  }

  async sendMessage(
    chatId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<SentMessageReceipt> {
    const id = String(++this.seq);
    this.sentMessages.push({ chatId, text, options, id });
    return { messageId: id, chunksSent: 1 };
  }

  async sendTapback(chatId: string, messageId: string, tapback: TapbackType): Promise<void> {
    this.tapbacks.push({ chatId, messageId, tapback });
  }

  async sendTyping(chatId: string): Promise<void> {
    this.typingCalls.push(chatId);
  }

  async downloadAttachment(attachment: Attachment, cacheDir: string): Promise<string> {
    return join(cacheDir, `${attachment.id}.ogg`);
  }
}

class MemoryKV implements KVNamespace {
  private map = new Map<string, string>();

  async get(key: string, type?: "text" | "json"): Promise<any> {
    const val = this.map.get(key);
    if (val === undefined) return null;
    return type === "json" ? JSON.parse(val) : val;
  }

  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  async list(options?: { prefix?: string; limit?: number }) {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 100;
    const keys = [...this.map.keys()]
      .filter((k) => k.startsWith(prefix))
      .sort()
      .slice(0, limit)
      .map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

describe("RELAY config validation", () => {
  test("accepts valid telegram config and normalizes E.164 numbers", () => {
    const cfg = validateConfig({
      transport: "telegram",
      allowedSenders: ["+47 900 11 222", "123456789"],
      telegram: {
        botTokenFile: "~/.claude/LIFEOS/USER/RELAY/secrets/telegram-bot-token",
        allowedChatIds: ["123456789"],
      },
    });
    expect(cfg.guardScope).toBe("strict");
    expect(cfg.allowedSenders).toEqual(["+4790011222", "123456789"]);
    expect(isSenderAllowed(cfg, "+47 900-11-222")).toBe(true);
    expect(isSenderAllowed(cfg, "+4799999999")).toBe(false);
    expect(normalizeSenderId("+47 (900) 11-222")).toBe("+4790011222");
  });

  test("rejects inline secrets, empty allowlist, and missing transport blocks", () => {
    expect(() =>
      validateConfig({
        transport: "telegram",
        allowedSenders: ["123456789"],
        telegram: {
          botToken: "123:SECRET_NEVER_INLINE",
          botTokenFile: "~/.claude/token",
          allowedChatIds: ["123456789"],
        },
      }),
    ).toThrow(RelayConfigError);

    expect(() =>
      validateConfig({
        transport: "telegram",
        allowedSenders: [],
        telegram: { botTokenFile: "~/.claude/token", allowedChatIds: ["123"] },
      }),
    ).toThrow(RelayConfigError);

    expect(() =>
      validateConfig({
        transport: "linq",
        allowedSenders: ["+4790000000"],
      }),
    ).toThrow(RelayConfigError);
  });
});

describe("Formatter", () => {
  test("strips ANSI escapes and decorative banners cleanly", () => {
    const raw = [
      "═══════════════════════════════════════",
      "\x1b[32mFerdig!\x1b[0m Alle \x1b[1m12\x1b[0m tester passerte.",
      "───────────────────────────────────────",
      "",
      "",
      "Neste steg er klart.",
    ].join("\n");

    expect(stripAnsi("\x1b[31mFeil\x1b[0m")).toBe("Feil");
    expect(cleanClaudeOutput(raw)).toBe("Ferdig! Alle 12 tester passerte.\n\nNeste steg er klart.");
  });

  test("splits long responses without breaking words", () => {
    const text = Array.from({ length: 12 }, (_, i) => `Avsnitt ${i + 1}: litt tekst her.`).join("\n\n");
    const chunks = splitForMessaging(text, 90);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(90);
    }
    expect(chunks.join("\n\n")).toContain("Avsnitt 12:");
  });

  test("recognizes thanks messages without swallowing real instructions", () => {
    for (const phrase of ["takk", "Tusen takk!", "thanks", "ok cool", "perfekt!", "supert"]) {
      expect(isThanksMessage(phrase)).toBe(true);
    }
    expect(isThanksMessage("takk, kan du også sjekke loggen?")).toBe(false);
    expect(isThanksMessage("thanks and check the server")).toBe(false);
  });

  test("recognizes stop commands and approval replies", () => {
    for (const stop of ["stop", "stopp", "cancel", "avbryt", "stopp jobben nå"]) {
      expect(isStopCommand(stop)).toBe(true);
    }
    expect(isStopCommand("ikke stopp enda")).toBe(false);

    expect(parseApprovalReply("ja")).toBe("approve");
    expect(parseApprovalReply("Yes!")).toBe("approve");
    expect(parseApprovalReply("", { type: "approve" })).toBe("approve");
    expect(parseApprovalReply("nei")).toBe("reject");
    expect(parseApprovalReply("no")).toBe("reject");
    expect(parseApprovalReply("", { type: "reject" })).toBe("reject");
    expect(parseApprovalReply("vent litt")).toBeNull();
  });

  test("summarizes cleanly for short voice replies", () => {
    const out = summarizeForVoice(
      "Bygget passerte uten feil. `npm test` kjørte 14 tester. Tredje setning utelates.",
      2,
    );
    expect(out).toBe("Bygget passerte uten feil. npm test kjørte 14 tester.");
  });
});

describe("ApprovalStore lifecycle", () => {
  test("expires after 24 hours and invalidates when DA sends a newer non-approval message", () => {
    const store = new ApprovalStore(join(testRoot, "state"));
    const t0 = 1_700_000_000_000;

    const first = store.createPending({
      threadId: "t1",
      senderId: "123456789",
      actionKey: "delete:abc",
      category: "delete",
      summary: "Kan jeg slette /home/user/old.log med --force?",
      nowMs: t0,
    });

    // Plain question strips paths & flags
    expect(first.prompt).not.toContain("/home/user/old.log");
    expect(first.prompt).not.toContain("--force");
    expect(first.prompt).not.toContain("\n");

    // Still active within 24h
    expect(store.getActivePending("t1", t0 + DEFAULT_APPROVAL_TTL_MS - 1000)?.id).toBe(first.id);

    // Expired after 24h
    expect(store.getActivePending("t1", t0 + DEFAULT_APPROVAL_TTL_MS + 1000)).toBeNull();

    // New pending approval gets superseded if DA replies with another regular message
    const second = store.createPending({
      threadId: "t1",
      senderId: "123456789",
      actionKey: "deploy:xyz",
      category: "deploy_service",
      summary: "Kan jeg starte tjenesten på nytt?",
      nowMs: t0 + 10_000,
    });
    expect(store.getActivePending("t1", t0 + 11_000)?.id).toBe(second.id);

    store.recordAssistantReply("t1", "msg-later", undefined, t0 + 12_000);
    expect(store.getActivePending("t1", t0 + 13_000)).toBeNull();
    expect(store.resolve("t1", "approve", { nowMs: t0 + 14_000 })).toBeNull();
  });

  test("formatPlainApprovalQuestion removes raw shell syntax", () => {
    const q = formatPlainApprovalQuestion(
      "delete",
      "Slette `/home/user/data.db` --force && echo ok",
    );
    expect(q).not.toContain("/home/user");
    expect(q).not.toContain("--force");
    expect(q).not.toContain("&&");
    expect(q).toContain("👍");
  });
});

describe("ThreadMemoryStore", () => {
  test("rolls older messages into a compact summary and builds prompt with LifeOS memory pointer", () => {
    const store = new ThreadMemoryStore(join(testRoot, "state"), 3);
    for (let i = 1; i <= 6; i++) {
      store.appendMessage({
        threadId: "telegram:123",
        senderId: "123",
        transport: "telegram",
        role: i % 2 === 1 ? "user" : "assistant",
        text: `Melding nummer ${i}`,
      });
    }

    const thread = store.getThread("telegram:123")!;
    expect(thread.messages.length).toBe(3);
    expect(thread.summary).toContain("Melding nummer 1");
    expect(thread.summary).toContain("Melding nummer 3");

    const prompt = store.buildPrompt({
      threadId: "telegram:123",
      userMessage: "Hva er status?",
    });
    expect(prompt).toContain("~/.claude/LIFEOS/MEMORY/");
    expect(prompt).toContain("Melding nummer 6");
    expect(prompt).toContain("Hva er status?");
  });
});

describe("Cloudflare Worker webhook + queue", () => {
  test("verifies HMAC signature, enforces allowedSenders, and supports atomic Bearer poll", async () => {
    const kv = new MemoryKV();
    const env: WorkerEnv = {
      RELAY_QUEUE: kv,
      RELAY_API_TOKEN: "secret-bridge-token",
      LINQ_WEBHOOK_SECRET: "linq-hmac-secret",
      ALLOWED_SENDERS: "+4790000000",
    };
    const worker = createWorkerHandler();

    // Health check
    const healthRes = await worker.fetch(new Request("https://worker.test/health"), env);
    expect(healthRes.status).toBe(200);

    // Invalid signature -> 401
    const badSig = await worker.fetch(
      new Request("https://worker.test/webhook/linq", {
        method: "POST",
        headers: { "x-linq-signature": "deadbeef" },
        body: JSON.stringify({ from: "+4790000000", text: "hei" }),
      }),
      env,
    );
    expect(badSig.status).toBe(401);

    // Unauthorized sender -> accepted: false
    const intruderBody = JSON.stringify({ from: "+4799999999", text: "hack" });
    const intruderSig = await computeHmacSha256Hex(env.LINQ_WEBHOOK_SECRET, intruderBody);
    const intruderRes = await worker.fetch(
      new Request("https://worker.test/webhook/linq", {
        method: "POST",
        headers: { "x-linq-signature": `sha256=${intruderSig}` },
        body: intruderBody,
      }),
      env,
    );
    expect((await intruderRes.json()) as any).toMatchObject({ accepted: false, reason: "sender_not_allowed" });

    // Authorized sender with text + audio attachment -> queued
    const ownerBody = JSON.stringify({
      id: "linq-msg-1",
      from: "+47 900 00 000",
      text: "Sjekk status",
      attachments: [
        { id: "att1", mime_type: "audio/x-caf", url: "https://media.test/voice.caf" },
      ],
    });
    const ownerSig = await computeHmacSha256Hex(env.LINQ_WEBHOOK_SECRET, ownerBody);
    const ownerRes = await worker.fetch(
      new Request("https://worker.test/webhook/linq", {
        method: "POST",
        headers: { "x-linq-signature": ownerSig },
        body: ownerBody,
      }),
      env,
    );
    expect((await ownerRes.json()) as any).toMatchObject({ ok: true, accepted: true });

    // Poll without token -> 401
    const noAuthPoll = await worker.fetch(new Request("https://worker.test/poll"), env);
    expect(noAuthPoll.status).toBe(401);

    // Poll with Bearer token -> returns message and acks atomically
    const poll1 = await worker.fetch(
      new Request("https://worker.test/poll?ack=true", {
        headers: { Authorization: "Bearer secret-bridge-token" },
      }),
      env,
    );
    const data1 = (await poll1.json()) as any;
    expect(data1.count).toBe(1);
    expect(data1.messages[0].senderId).toBe("+4790000000");
    expect(data1.messages[0].attachments[0].kind).toBe("audio");

    // Second poll is empty because first poll acked atomically
    const poll2 = await worker.fetch(
      new Request("https://worker.test/poll?ack=true", {
        headers: { Authorization: "Bearer secret-bridge-token" },
      }),
      env,
    );
    expect(((await poll2.json()) as any).count).toBe(0);
  });
});

describe("RelayDaemon & SessionRunner integration", () => {
  test("rejects unauthorized senders, reacts ❤️ to thanks, and handles voice notes + approvals + stop", async () => {
    const cfg = makeConfig();
    const transport = new MockTransport();
    const spawnedPrompts: string[] = [];

    const spawner: ClaudeSpawner = ({ prompt, env }) => {
      spawnedPrompts.push(prompt);
      // Simulate TextingGuard blocking a delete command on first run
      if (prompt.includes("Slett cache")) {
        const guard = textingGuardCheck(
          { tool_name: "Bash", tool_input: { command: "rm -rf ./cache" } },
          { env },
        );
        if (guard?.block) {
          return {
            promise: Promise.resolve({
              stdout: "",
              stderr: guard.message,
              exitCode: 0,
              killed: false,
            }),
            kill: () => {},
          };
        }
        return {
          promise: Promise.resolve({
            stdout: "Cachen er slettet.",
            stderr: "",
            exitCode: 0,
            killed: false,
          }),
          kill: () => {},
        };
      }

      return {
        promise: Promise.resolve({
          stdout: "\x1b[32mAlt ser bra ut.\x1b[0m",
          stderr: "",
          exitCode: 0,
          killed: false,
        }),
        kill: () => {},
      };
    };

    const daemon = new RelayDaemon(cfg, {
      transports: [transport],
      runnerDeps: {
        spawner,
        transcribeFn: async () => ({
          text: "Sjekk dagens økt",
          language: "no",
          model: "NbAiLab/nb-whisper-medium",
          device: "cuda",
          backend: "faster-whisper",
        }),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // 1. Unauthorized sender rejected
    transport.queue.push({
      id: "m0",
      transport: "telegram",
      externalId: "1",
      senderId: "999999999",
      chatId: "999999999",
      threadId: "telegram:999999999",
      timestamp: new Date().toISOString(),
      text: "Hei",
      attachments: [],
    });
    expect(await daemon.pollOnce()).toBe(0);
    expect(spawnedPrompts.length).toBe(0);

    // 2. Thanks message -> ❤️ reaction only, no Claude session started
    transport.queue.push({
      id: "m1",
      transport: "telegram",
      externalId: "2",
      senderId: "123456789",
      chatId: "123456789",
      threadId: "telegram:123456789",
      timestamp: new Date().toISOString(),
      text: "Takk!",
      attachments: [],
    });
    expect(await daemon.pollOnce()).toBe(1);
    expect(spawnedPrompts.length).toBe(0);
    expect(transport.tapbacks).toContainEqual({
      chatId: "123456789",
      messageId: "2",
      tapback: "thanks",
    });

    // 3. Voice note -> transcribed locally, 👀 + typing sent, ANSI stripped from reply
    transport.queue.push({
      id: "m2",
      transport: "telegram",
      externalId: "3",
      senderId: "123456789",
      chatId: "123456789",
      threadId: "telegram:123456789",
      timestamp: new Date().toISOString(),
      text: "",
      attachments: [
        { id: "v1", kind: "audio", mimeType: "audio/ogg", fileId: "file123" },
      ],
    });
    await daemon.pollOnce();
    expect(spawnedPrompts[0]).toContain("[Talemelding (no)]: Sjekk dagens økt");
    expect(transport.tapbacks).toContainEqual({
      chatId: "123456789",
      messageId: "3",
      tapback: "seen",
    });
    expect(transport.sentMessages.at(-1)?.text).toBe("Alt ser bra ut.");

    // 4. Risky task -> TextingGuard blocks & sends plain approval prompt -> owner sends 👍 -> completes!
    transport.queue.push({
      id: "m3",
      transport: "telegram",
      externalId: "4",
      senderId: "123456789",
      chatId: "123456789",
      threadId: "telegram:123456789",
      timestamp: new Date().toISOString(),
      text: "Slett cache nå",
      attachments: [],
    });
    await daemon.pollOnce();
    const approvalMsg = transport.sentMessages.at(-1)!;
    expect(approvalMsg.options?.inlineApprovalButtons).toBe(true);
    expect(approvalMsg.text).toContain("👍");

    // Owner approves via 👍 tapback
    transport.queue.push({
      id: "m4",
      transport: "telegram",
      externalId: "5",
      senderId: "123456789",
      chatId: "123456789",
      threadId: "telegram:123456789",
      timestamp: new Date().toISOString(),
      text: "",
      attachments: [],
      tapback: { type: "approve", targetMessageId: approvalMsg.id },
    });
    await daemon.pollOnce();
    expect(transport.sentMessages.at(-1)?.text).toBe("Cachen er slettet.");
  });

  test("stops a running session immediately on 'stopp' and queues steering without duplicate runs", async () => {
    const cfg = makeConfig();
    const transport = new MockTransport();
    let killed = false;
    let resolveRun!: (res: any) => void;

    const spawner: ClaudeSpawner = () => ({
      promise: new Promise((resolve) => {
        resolveRun = resolve;
      }),
      kill: () => {
        killed = true;
        resolveRun({ stdout: "", stderr: "", exitCode: null, killed: true });
      },
    });

    const daemon = new RelayDaemon(cfg, {
      transports: [transport],
      runnerDeps: { spawner, logger: { info: () => {}, warn: () => {}, error: () => {} } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const longRun = daemon.dispatchMessage(
      {
        id: "long1",
        transport: "telegram",
        externalId: "10",
        senderId: "123456789",
        chatId: "123456789",
        threadId: "telegram:123456789",
        timestamp: new Date().toISOString(),
        text: "Gjør en lang analyse",
        attachments: [],
      },
      transport,
    );

    // Give the async handler a tick to register the active task
    await Bun.sleep(10);
    expect(daemon.runner.getActiveTasks().length).toBe(1);

    // Send steering message while running -> must NOT start a duplicate session
    await daemon.dispatchMessage(
      {
        id: "steer1",
        transport: "telegram",
        externalId: "11",
        senderId: "123456789",
        chatId: "123456789",
        threadId: "telegram:123456789",
        timestamp: new Date().toISOString(),
        text: "Fokuser bare på siste uke",
        attachments: [],
      },
      transport,
    );
    expect(daemon.runner.getActiveTasks().length).toBe(1);
    expect(daemon.runner.getActiveTasks()[0].steeringQueue).toEqual([
      "Fokuser bare på siste uke",
    ]);

    // Send stop command -> kills immediately
    await daemon.dispatchMessage(
      {
        id: "stop1",
        transport: "telegram",
        externalId: "12",
        senderId: "123456789",
        chatId: "123456789",
        threadId: "telegram:123456789",
        timestamp: new Date().toISOString(),
        text: "stopp",
        attachments: [],
      },
      transport,
    );

    await longRun;
    expect(killed).toBe(true);
    expect(transport.sentMessages.at(-1)?.text).toBe("Oppgaven er stoppet.");
  });
});

describe("Whisper backend auto-detection and Install templates", () => {
  test("selects mlx on Apple Silicon macOS and faster-whisper on Linux", () => {
    expect(
      detectWhisperBackend("auto", {
        platform: "darwin",
        arch: "arm64",
        hasMlxWhisper: true,
        hasUv: true,
        hasPython: true,
        hasVenvPython: false,
        hasWhisperCli: false,
        hasFfmpeg: true,
      }),
    ).toBe("mlx");

    expect(
      detectWhisperBackend("auto", {
        platform: "linux",
        arch: "x64",
        hasMlxWhisper: false,
        hasUv: true,
        hasPython: true,
        hasVenvPython: false,
        hasWhisperCli: false,
        hasFfmpeg: true,
      }),
    ).toBe("faster-whisper");

    expect(resolveMlxModel("NbAiLab/nb-whisper-medium")).toBe(
      "mlx-community/nb-whisper-medium-mlx",
    );
  });

  test("renders valid systemd user unit and macOS launchd plist", () => {
    const unit = renderSystemdUnit({
      bunBin: "/home/user/.local/bin/bun",
      relayScript: "/home/user/.claude/LIFEOS/RELAY/bridge/relay.ts",
      configPath: "/home/user/.claude/LIFEOS/USER/RELAY/config.json",
      homeDir: "/home/user",
      cacheDir: "/home/user/.cache/lifeos-relay",
    });
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("ExecStart=/home/user/.local/bin/bun run");

    const plist = renderLaunchdPlist({
      bunBin: "/opt/homebrew/bin/bun",
      relayScript: "/Users/user/.claude/LIFEOS/RELAY/bridge/relay.ts",
      configPath: "/Users/user/.claude/LIFEOS/USER/RELAY/config.json",
      homeDir: "/Users/user",
      cacheDir: "/Users/user/.cache/lifeos-relay",
    });
    expect(plist).toContain("<string>com.lifeos.relay</string>");
    expect(plist).toContain("<key>KeepAlive</key>");
  });
});
