/**
 * Streaming AI runtime for LifeOS Pulse Ask panel (F-079, F-084).
 *
 * Design invariants:
 *   - CRITICAL BILLING GUARD: Every subprocess environment strips both
 *     ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN (and ANTHROPIC_BASE_URL /
 *     CLAUDECODE), and NEVER passes `--bare` to `claude`, guaranteeing OAuth
 *     subscription usage rather than API-key billing.
 *   - Injectable AskProvider interface with ClaudeCliAskProvider (production)
 *     and MockAskProvider (100% deterministic for tests and offline runs).
 *   - Per-turn time budgets: fast = 45s, deep = 120s.
 *   - Single-flight lock per actor/conversation returning 409 with stoppable=true.
 *   - SSE framing with 5s ping heartbeat so reverse proxies never drop idle streams.
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  modelForEffort,
  UNIFORM_HARNESS_EFFORT,
  type EffortLevel,
} from "../../TOOLS/models";

export type AskMode = "fast" | "deep";

export type AskStreamEventType =
  | "run"
  | "step"
  | "links"
  | "text"
  | "actionCard"
  | "done"
  | "failed"
  | "ping";

export interface AskStreamEvent {
  type: AskStreamEventType;
  data: Record<string, unknown>;
}

export interface AskLinkEntry {
  id: string;
  title: string;
  href: string;
  sourcePath?: string;
  excerpt?: string;
}

export interface AskSourceRef {
  refId: number;
  title: string;
  sourcePath?: string;
  href?: string;
  excerpt: string;
  numbers?: number[];
}

export interface AskProviderInput {
  runId: string;
  conversationId: string;
  actor: string;
  mode: AskMode;
  question: string;
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  contextBlock?: string;
  sources?: AskSourceRef[];
  links?: AskLinkEntry[];
  timeoutMs: number;
  quotaNotice?: string | null;
}

export interface AskProvider {
  name: string;
  isAvailable(): boolean;
  stream(input: AskProviderInput, signal: AbortSignal): AsyncIterable<AskStreamEvent>;
}

export interface AskModeConfig {
  mode: AskMode;
  label: string;
  effort: EffortLevel;
  model: string;
  timeoutMs: number;
}

export const DEFAULT_SSE_PING_MS = 5_000;
const SIGKILL_GRACE_MS = 1_500;
const SYSTEM_PROMPT_ARGV_MAX_BYTES = 100_000;

export function getAskModeConfig(mode: AskMode): AskModeConfig {
  if (mode === "deep") {
    return {
      mode: "deep",
      label: "Grundig",
      effort: "high",
      model: modelForEffort("high"),
      timeoutMs: 120_000,
    };
  }
  return {
    mode: "fast",
    label: "Rask",
    effort: "medium",
    model: modelForEffort("medium"),
    timeoutMs: 45_000,
  };
}

export function resolveAskMode(raw: unknown): AskMode {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "deep" || normalized === "grundig" || normalized === "high") {
      return "deep";
    }
  }
  return "fast";
}

// ── Billing Guard ────────────────────────────────────────────────────────────

/**
 * Construct a clean environment for spawning the local `claude` CLI.
 * Strips ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, and
 * CLAUDECODE so subscription OAuth is always used and nested sessions are allowed.
 */
export function buildSafeSubprocessEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }

  // CRITICAL BILLING GUARD: never leak API-key credentials to claude CLI
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDECODE;

  if (!env.HOME) {
    env.HOME = homedir();
  }
  env.LIFEOS_NOTIFICATION_CHANNEL = env.LIFEOS_NOTIFICATION_CHANNEL || "headless";
  return env;
}

export interface ClaudeCliArgsResult {
  args: string[];
  tempSystemPromptFile: string | null;
}

/**
 * Build CLI flags for `claude --print`. Never includes `--bare`.
 */
export function buildClaudeCliArgs(opts: {
  model: string;
  systemPrompt: string;
  cacheDir?: string;
}): ClaudeCliArgsResult {
  let tempSystemPromptFile: string | null = null;
  let systemPromptArgs: string[];

  if (Buffer.byteLength(opts.systemPrompt, "utf8") > SYSTEM_PROMPT_ARGV_MAX_BYTES) {
    const baseDir = opts.cacheDir ?? join(homedir(), ".cache", "lifeos-ask");
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    tempSystemPromptFile = join(baseDir, `sysprompt-${randomUUID()}.md`);
    writeFileSync(tempSystemPromptFile, opts.systemPrompt, { mode: 0o600 });
    systemPromptArgs = ["--system-prompt-file", tempSystemPromptFile];
  } else {
    systemPromptArgs = ["--system-prompt", opts.systemPrompt];
  }

  const args = [
    "--print",
    "--model",
    opts.model,
    "--effort",
    UNIFORM_HARNESS_EFFORT,
    "--tools",
    "",
    "--output-format",
    "text",
    "--setting-sources",
    "",
    ...systemPromptArgs,
  ];

  // Belt-and-suspenders assertion: `--bare` forces API-key auth and is forbidden
  if (args.includes("--bare")) {
    throw new Error("Billing Guard violation: --bare flag is forbidden");
  }

  return { args, tempSystemPromptFile };
}

export function verifyBillingGuard(
  env: Record<string, string | undefined> = buildSafeSubprocessEnv(),
  args: readonly string[] = buildClaudeCliArgs({ model: modelForEffort("medium"), systemPrompt: "" }).args,
): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  if (env.ANTHROPIC_API_KEY !== undefined && env.ANTHROPIC_API_KEY !== "") {
    issues.push("ANTHROPIC_API_KEY present in subprocess env");
  }
  if (env.ANTHROPIC_AUTH_TOKEN !== undefined && env.ANTHROPIC_AUTH_TOKEN !== "") {
    issues.push("ANTHROPIC_AUTH_TOKEN present in subprocess env");
  }
  if (args.includes("--bare")) {
    issues.push("--bare flag present in claude CLI args");
  }
  return { ok: issues.length === 0, issues };
}

export function resolveClaudeBinary(): string {
  const fromPath = typeof Bun !== "undefined" ? Bun.which("claude") : null;
  if (fromPath) return fromPath;
  const fallback = join(homedir(), ".local", "bin", "claude");
  return existsSync(fallback) ? fallback : "claude";
}

function formatPromptPayload(input: AskProviderInput): string {
  const parts: string[] = [];

  if (input.contextBlock && input.contextBlock.trim()) {
    parts.push(input.contextBlock.trim());
  }

  if (input.sources && input.sources.length > 0) {
    const srcLines = input.sources.map((s) => {
      const linkTag = s.href ? ` [[L${s.refId}]]` : "";
      return `[${s.refId}] ${s.title}${linkTag}: ${s.excerpt}`;
    });
    parts.push(`## Lokale kilder (bruk [n] og [[Ln]] kun fra denne listen)\n${srcLines.join("\n")}`);
  }

  if (input.history.length > 0) {
    const histLines = input.history.map((m) => `${m.role === "user" ? "Bruker" : "Assistent"}: ${m.content}`);
    parts.push(`## Samtalehistorikk\n${histLines.join("\n")}`);
  }

  parts.push(`## Spørsmål\n${input.question}`);

  const combined = parts.join("\n\n");
  // Guard against leading-slash CLI command interpretation
  return /^\s*\//.test(combined) ? `User message: ${combined}` : combined;
}

// ── ClaudeCliAskProvider ─────────────────────────────────────────────────────

export interface ClaudeCliProviderOptions {
  claudeBin?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export class ClaudeCliAskProvider implements AskProvider {
  readonly name = "claude-cli";
  private readonly claudeBinOverride?: string;
  private readonly baseEnv?: NodeJS.ProcessEnv;

  constructor(opts?: ClaudeCliProviderOptions) {
    this.claudeBinOverride = opts?.claudeBin;
    this.baseEnv = opts?.baseEnv;
  }

  isAvailable(): boolean {
    const bin = this.claudeBinOverride ?? resolveClaudeBinary();
    if (bin.includes("/")) return existsSync(bin);
    return Boolean(typeof Bun !== "undefined" && Bun.which(bin));
  }

  async *stream(
    input: AskProviderInput,
    signal: AbortSignal,
  ): AsyncIterable<AskStreamEvent> {
    if (signal.aborted) {
      throw new Error("Run aborted before start");
    }

    const modeCfg = getAskModeConfig(input.mode);
    const bin = this.claudeBinOverride ?? resolveClaudeBinary();
    const env = buildSafeSubprocessEnv(this.baseEnv ?? process.env);
    const { args, tempSystemPromptFile } = buildClaudeCliArgs({
      model: modeCfg.model,
      systemPrompt: input.systemPrompt,
    });

    const guard = verifyBillingGuard(env, args);
    if (!guard.ok) {
      if (tempSystemPromptFile) {
        try { unlinkSync(tempSystemPromptFile); } catch { /* ignore */ }
      }
      throw new Error(`Billing Guard blocked subprocess: ${guard.issues.join("; ")}`);
    }

    const stdinPayload = formatPromptPayload(input);
    const timeoutMs = Math.max(1_000, input.timeoutMs || modeCfg.timeoutMs);

    yield {
      type: "step",
      data: {
        label: `Kjører ${modeCfg.label.toLowerCase()} AI-svar (${modeCfg.model})`,
        status: "running",
        mode: input.mode,
      },
    };

    const proc = Bun.spawn([bin, ...args], {
      stdin: new Blob([stdinPayload]),
      stdout: "pipe",
      stderr: "pipe",
      env,
    });

    let timedOut = false;
    let aborted = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateProc = () => {
      try { proc.kill("SIGTERM"); } catch { /* already gone */ }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch { /* already gone */ }
        }, SIGKILL_GRACE_MS);
      }
    };

    const onAbort = () => {
      aborted = true;
      terminateProc();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateProc();
    }, timeoutMs);

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const stderrPromise = new Response(proc.stderr).text().catch(() => "");

    try {
      while (true) {
        if (signal.aborted) {
          aborted = true;
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = decoder.decode(value, { stream: true });
        if (chunk) {
          yield { type: "text", data: { delta: chunk } };
        }
      }

      const trailing = decoder.decode();
      if (trailing && !aborted && !timedOut) {
        yield { type: "text", data: { delta: trailing } };
      }

      const [exitCode, stderr] = await Promise.all([proc.exited, stderrPromise]);

      if (aborted || signal.aborted) {
        throw new Error("Run aborted by user");
      }
      if (timedOut) {
        throw new Error(`AI-svaret overskred tidsbudsjettet (${Math.round(timeoutMs / 1000)}s)`);
      }
      if (exitCode !== 0) {
        const snippet = stderr.trim().slice(0, 200);
        throw new Error(`AI-prosessen avsluttet med kode ${exitCode}${snippet ? `: ${snippet}` : ""}`);
      }
    } finally {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      signal.removeEventListener("abort", onAbort);
      try { reader.releaseLock(); } catch { /* ignore */ }
      if (tempSystemPromptFile) {
        try { unlinkSync(tempSystemPromptFile); } catch { /* ignore */ }
      }
    }
  }
}

// ── MockAskProvider ──────────────────────────────────────────────────────────

export interface MockAskProviderOptions {
  available?: boolean;
  chunks?: string[];
  responseText?: string;
  chunkDelayMs?: number;
  links?: AskLinkEntry[];
  actionCard?: Record<string, unknown>;
  failWith?: string;
  responder?: (
    input: AskProviderInput,
    signal: AbortSignal,
  ) => AsyncIterable<AskStreamEvent> | Promise<string> | string;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class MockAskProvider implements AskProvider {
  readonly name = "mock";
  readonly calls: AskProviderInput[] = [];
  private readonly opts: MockAskProviderOptions;

  constructor(opts: MockAskProviderOptions = {}) {
    this.opts = opts;
  }

  isAvailable(): boolean {
    return this.opts.available !== false;
  }

  async *stream(
    input: AskProviderInput,
    signal: AbortSignal,
  ): AsyncIterable<AskStreamEvent> {
    this.calls.push(input);

    if (signal.aborted) {
      throw new Error("Run aborted");
    }

    if (this.opts.responder) {
      const result = this.opts.responder(input, signal);
      if (result && typeof (result as AsyncIterable<AskStreamEvent>)[Symbol.asyncIterator] === "function") {
        for await (const ev of result as AsyncIterable<AskStreamEvent>) {
          if (signal.aborted) throw new Error("Run aborted");
          yield ev;
        }
        return;
      }
      const text = await result;
      yield { type: "step", data: { label: "Analyserer kontekst", status: "done" } };
      yield { type: "text", data: { delta: String(text) } };
      return;
    }

    yield {
      type: "step",
      data: { label: "Analyserer lokale kilder", status: "running", mode: input.mode },
    };

    if (this.opts.links && this.opts.links.length > 0) {
      yield { type: "links", data: { links: this.opts.links } };
    }

    if (this.opts.failWith) {
      if (this.opts.chunkDelayMs) {
        await abortableDelay(this.opts.chunkDelayMs, signal);
      }
      throw new Error(this.opts.failWith);
    }

    const chunks =
      this.opts.chunks ??
      (this.opts.responseText !== undefined
        ? [this.opts.responseText]
        : [
            `Svar (${input.mode}): `,
            input.sources && input.sources.length > 0
              ? `Basert på ${input.sources[0]!.title} [1] [[L1]].`
              : "Ingen ekstra lokale tall funnet i kildegrunnlaget.",
          ]);

    const delayMs = this.opts.chunkDelayMs ?? 0;
    for (const chunk of chunks) {
      if (delayMs > 0) {
        await abortableDelay(delayMs, signal);
      }
      if (signal.aborted) throw new Error("Run aborted");
      yield { type: "text", data: { delta: chunk } };
    }

    if (this.opts.actionCard) {
      yield { type: "actionCard", data: this.opts.actionCard };
    }
  }
}

// ── Single-flight Run Lock Manager ───────────────────────────────────────────

export interface ActiveRunEntry {
  runId: string;
  actor: string;
  conversationId: string;
  startedAt: string;
  controller: AbortController;
}

export type AcquireLockResult =
  | { ok: true; controller: AbortController; release: () => void }
  | { ok: false; activeRunId: string; activeConversationId: string };

export class AskRunLockManager {
  private readonly byActor = new Map<string, ActiveRunEntry>();
  private readonly byConversation = new Map<string, ActiveRunEntry>();

  acquire(actor: string, conversationId: string, runId: string): AcquireLockResult {
    const existingByActor = this.byActor.get(actor);
    if (existingByActor) {
      return {
        ok: false,
        activeRunId: existingByActor.runId,
        activeConversationId: existingByActor.conversationId,
      };
    }

    const existingByConv = this.byConversation.get(conversationId);
    if (existingByConv) {
      return {
        ok: false,
        activeRunId: existingByConv.runId,
        activeConversationId: existingByConv.conversationId,
      };
    }

    const controller = new AbortController();
    const entry: ActiveRunEntry = {
      runId,
      actor,
      conversationId,
      startedAt: new Date().toISOString(),
      controller,
    };

    this.byActor.set(actor, entry);
    this.byConversation.set(conversationId, entry);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.byActor.get(actor)?.runId === runId) {
        this.byActor.delete(actor);
      }
      if (this.byConversation.get(conversationId)?.runId === runId) {
        this.byConversation.delete(conversationId);
      }
    };

    return { ok: true, controller, release };
  }

  stop(params: {
    actor: string;
    runId?: string | null;
    conversationId?: string | null;
  }): { stopped: boolean; runId: string | null } {
    const candidate =
      this.byActor.get(params.actor) ??
      (params.conversationId ? this.byConversation.get(params.conversationId) : undefined);

    if (!candidate) {
      return { stopped: false, runId: null };
    }

    // Enforce actor isolation: an actor can only stop their own run
    if (candidate.actor !== params.actor) {
      return { stopped: false, runId: null };
    }

    if (params.runId && candidate.runId !== params.runId) {
      return { stopped: false, runId: null };
    }

    if (!candidate.controller.signal.aborted) {
      candidate.controller.abort(new Error("stopped_by_user"));
    }
    return { stopped: true, runId: candidate.runId };
  }

  getActiveForActor(actor: string): ActiveRunEntry | null {
    return this.byActor.get(actor) ?? null;
  }

  reset(): void {
    for (const entry of this.byActor.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error("reset"));
      }
    }
    this.byActor.clear();
    this.byConversation.clear();
  }
}

// ── SSE Framing & Stream Helper ──────────────────────────────────────────────

export function formatSseEvent(event: AskStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export function createSseStream(
  events: AsyncIterable<AskStreamEvent>,
  opts?: {
    pingIntervalMs?: number;
    onCleanup?: () => void;
    signal?: AbortSignal;
  },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const pingMs = opts?.pingIntervalMs ?? DEFAULT_SSE_PING_MS;
  let closed = false;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let iterator: AsyncIterator<AskStreamEvent> | null = null;

  const cleanup = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
    opts?.onCleanup?.();
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueueEvent = (ev: AskStreamEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(formatSseEvent(ev)));
        } catch {
          closed = true;
        }
      };

      if (pingMs > 0) {
        pingTimer = setInterval(() => {
          enqueueEvent({ type: "ping", data: { ts: new Date().toISOString() } });
        }, pingMs);
      }

      try {
        iterator = events[Symbol.asyncIterator]();
        while (!closed) {
          const next = await iterator.next();
          if (next.done) break;
          enqueueEvent(next.value);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Stream error";
        enqueueEvent({
          type: "failed",
          data: { code: opts?.signal?.aborted ? "aborted" : "stream_error", message },
        });
      } finally {
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
    async cancel() {
      closed = true;
      cleanup();
      if (iterator?.return) {
        try {
          await iterator.return();
        } catch {
          /* ignore */
        }
      }
    },
  });
}

export const SSE_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=UTF-8",
  "Cache-Control": "no-cache, no-store, private",
  "X-Content-Type-Options": "nosniff",
  "X-Accel-Buffering": "no",
};
