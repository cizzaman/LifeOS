#!/usr/bin/env bun
/**
 * Main daemon & CLI for LifeOS Tex / Relay.
 *
 * Usage:
 *   bun RELAY/bridge/relay.ts [--config <path>]
 *   bun RELAY/bridge/relay.ts --once [--config <path>]
 *   bun RELAY/bridge/relay.ts --check [--config <path>]
 *   bun RELAY/bridge/relay.ts --status [--config <path>]
 */

import { existsSync, mkdirSync } from "node:fs";
import {
  isSenderAllowed,
  loadConfig,
  readSecretFile,
  type RelayConfig,
} from "../config";
import { detectWhisperBackend, probeCapabilities } from "../transcribe/transcribe";
import { ApprovalStore } from "./approvals";
import { SessionRunner, type SessionRunnerDeps } from "./session-runner";
import { ThreadMemoryStore } from "./thread-memory";
import { LinqTransport } from "./transports/linq";
import { TelegramTransport } from "./transports/telegram";
import type { IncomingMessage, RelayTransportAdapter } from "./types";

export interface RelayCliFlags {
  configPath?: string;
  once: boolean;
  check: boolean;
  status: boolean;
}

export function parseRelayFlags(argv: string[]): RelayCliFlags {
  const flags: RelayCliFlags = {
    once: false,
    check: false,
    status: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") flags.once = true;
    else if (arg === "--check") flags.check = true;
    else if (arg === "--status") flags.status = true;
    else if (arg === "--config" && argv[i + 1]) {
      flags.configPath = argv[++i];
    }
  }
  return flags;
}

export class RelayDaemon {
  readonly config: RelayConfig;
  readonly approvals: ApprovalStore;
  readonly threads: ThreadMemoryStore;
  readonly runner: SessionRunner;
  private readonly transports: RelayTransportAdapter[];
  private readonly log: Pick<Console, "info" | "warn" | "error">;
  private running = false;

  constructor(
    config: RelayConfig,
    options?: {
      transports?: RelayTransportAdapter[];
      runnerDeps?: SessionRunnerDeps;
      logger?: Pick<Console, "info" | "warn" | "error">;
    },
  ) {
    this.config = config;
    mkdirSync(config.stateDir, { recursive: true });
    mkdirSync(config.cacheDir, { recursive: true });

    this.approvals = new ApprovalStore(config.stateDir);
    this.threads = new ThreadMemoryStore(config.stateDir);
    this.log = options?.logger ?? console;
    this.runner = new SessionRunner(config, this.approvals, this.threads, {
      ...options?.runnerDeps,
      logger: this.log,
    });
    this.transports = options?.transports ?? this.buildTransports();
  }

  private buildTransports(): RelayTransportAdapter[] {
    const adapters: RelayTransportAdapter[] = [];
    if (
      (this.config.transport === "linq" || this.config.transport === "both") &&
      this.config.worker
    ) {
      adapters.push(new LinqTransport(this.config.worker));
    }
    if (
      (this.config.transport === "telegram" || this.config.transport === "both") &&
      this.config.telegram
    ) {
      adapters.push(
        new TelegramTransport(this.config.telegram, {
          stateDir: this.config.stateDir,
        }),
      );
    }
    return adapters;
  }

  /**
   * Filters incoming messages strictly against allowedSenders before dispatching.
   * Defense-in-depth alongside worker and Telegram chat allowlists.
   */
  async dispatchMessage(
    msg: IncomingMessage,
    transport: RelayTransportAdapter,
  ): Promise<boolean> {
    if (!isSenderAllowed(this.config, msg.senderId)) {
      this.log.warn(
        `[relay] Rejected message ${msg.id} from unauthorized sender: ${msg.senderId}`,
      );
      return false;
    }
    await this.runner.handleIncoming(msg, transport);
    return true;
  }

  async pollOnce(): Promise<number> {
    let handled = 0;
    for (const transport of this.transports) {
      let messages: IncomingMessage[];
      try {
        messages = await transport.poll();
      } catch (err) {
        this.log.error(
          `[relay] Poll error on ${transport.kind}:`,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }

      for (const msg of messages) {
        try {
          const accepted = await this.dispatchMessage(msg, transport);
          if (accepted) handled += 1;
        } catch (err) {
          this.log.error(
            `[relay] Error handling message ${msg.id}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
    return handled;
  }

  async start(): Promise<void> {
    this.running = true;
    const pollIntervalMs = this.config.worker?.pollIntervalMs ?? 2000;
    this.log.info(
      `[relay] Started LifeOS Tex / Relay (transport=${this.config.transport}, guardScope=${this.config.guardScope})`,
    );

    const onSignal = (signal: string) => {
      this.log.info(`[relay] Received ${signal}, shutting down gracefully...`);
      this.stop();
    };
    process.on("SIGINT", () => onSignal("SIGINT"));
    process.on("SIGTERM", () => onSignal("SIGTERM"));

    while (this.running) {
      await this.pollOnce();
      if (!this.running) break;
      // Telegram already long-polls; sleep briefly between cycles
      const delay = this.config.transport === "telegram" ? 500 : pollIntervalMs;
      await Bun.sleep(delay);
    }
  }

  stop(): void {
    this.running = false;
    this.runner.cancelAll();
  }
}

export function runHealthCheck(configPath?: string): {
  ok: boolean;
  lines: string[];
} {
  const lines: string[] = [];
  let ok = true;

  let config: RelayConfig;
  let resolvedPath: string;
  try {
    const loaded = loadConfig(configPath);
    config = loaded.config;
    resolvedPath = loaded.configPath;
    lines.push(`[OK] Config loaded: ${resolvedPath}`);
  } catch (err) {
    lines.push(`[FAIL] Config: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, lines };
  }

  lines.push(
    `[OK] Transport: ${config.transport} | guardScope: ${config.guardScope} | allowedSenders: ${config.allowedSenders.length}`,
  );

  if (config.transport === "telegram" || config.transport === "both") {
    try {
      readSecretFile(config.telegram!.botTokenFile, "Telegram bot token");
      lines.push(`[OK] Telegram bot token file readable: ${config.telegram!.botTokenFile}`);
    } catch (err) {
      ok = false;
      lines.push(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (config.transport === "linq" || config.transport === "both") {
    try {
      readSecretFile(config.worker!.tokenFile, "Worker Bearer token");
      lines.push(`[OK] Worker token file readable: ${config.worker!.tokenFile}`);
    } catch (err) {
      ok = false;
      lines.push(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
    }
    if (config.worker?.linqApiKeyFile) {
      try {
        readSecretFile(config.worker.linqApiKeyFile, "Linq API key");
        lines.push(`[OK] Linq API key file readable: ${config.worker.linqApiKeyFile}`);
      } catch (err) {
        ok = false;
        lines.push(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const claudeBin = Bun.spawnSync(["which", config.claude.binary]);
  if (claudeBin.exitCode === 0) {
    lines.push(`[OK] Claude binary found: ${config.claude.binary}`);
  } else {
    ok = false;
    lines.push(`[FAIL] Claude binary not found in PATH: ${config.claude.binary}`);
  }

  const caps = probeCapabilities(config.cacheDir);
  const chosenBackend = detectWhisperBackend(config.whisper.backend, caps);
  lines.push(
    `[OK] Whisper backend: ${chosenBackend} (model=${config.whisper.model}, language=${config.whisper.language}, ffmpeg=${caps.hasFfmpeg ? "yes" : "no"})`,
  );

  const hookCandidate = existsSync(`${process.env.HOME || ""}/.claude/hooks/TextingGuard.hook.ts`);
  lines.push(
    hookCandidate
      ? "[OK] TextingGuard.hook.ts installed in ~/.claude/hooks/"
      : "[WARN] TextingGuard.hook.ts not yet deployed to ~/.claude/hooks/",
  );

  return { ok, lines };
}

function printStatus(configPath?: string): void {
  const { config, configPath: resolvedPath } = loadConfig(configPath);
  const approvals = new ApprovalStore(config.stateDir);
  const threads = new ThreadMemoryStore(config.stateDir);
  const pending = approvals.listPending();
  const threadList = threads.listThreads();

  console.log("LifeOS Tex / Relay Status");
  console.log(`Config:           ${resolvedPath}`);
  console.log(`Transport:        ${config.transport}`);
  console.log(`Guard scope:      ${config.guardScope}`);
  console.log(`Allowed senders:  ${config.allowedSenders.join(", ")}`);
  console.log(`State dir:        ${config.stateDir}`);
  console.log(`Cache dir:        ${config.cacheDir}`);
  console.log(`Threads tracked:  ${threadList.length}`);
  console.log(`Pending approvals: ${pending.length}`);
  for (const item of pending) {
    console.log(`  - [${item.id}] (${item.category}) ${item.prompt}`);
  }
}

if (import.meta.main) {
  const flags = parseRelayFlags(process.argv.slice(2));
  try {
    if (flags.check) {
      const report = runHealthCheck(flags.configPath);
      console.log(report.lines.join("\n"));
      process.exit(report.ok ? 0 : 1);
    } else if (flags.status) {
      printStatus(flags.configPath);
      process.exit(0);
    } else {
      const { config } = loadConfig(flags.configPath);
      const daemon = new RelayDaemon(config);
      if (flags.once) {
        const count = await daemon.pollOnce();
        console.log(`Processed ${count} message(s).`);
        process.exit(0);
      } else {
        await daemon.start();
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
