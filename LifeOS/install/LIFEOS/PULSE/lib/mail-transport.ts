/**
 * Pluggable MailTransport abstraction for LifeOS Pulse.
 *
 * Transports:
 *   - "disabled" (default when unconfigured — never throws or sends)
 *   - "memory"   (deterministic in-process mock for unit tests)
 *   - "gws"      (Google Workspace CLI `gws gmail +send` with timeout)
 *   - "webhook"  (optional configured HTTPS/loopback mail relay)
 *
 * Safety rules:
 *   - External calls are never auto-selected when NODE_ENV === "test".
 *   - Network/process timeouts after dispatch throw `MailOutcomeUnknown` so
 *     callers settle the message as `unknown` and NEVER auto-retry.
 */

import { existsSync } from "node:fs";

export type MailTransportName = "disabled" | "memory" | "gws" | "webhook";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  template?: string;
  replyTo?: string;
  headers?: Record<string, string>;
}

export interface MailSendResult {
  accepted: boolean;
  transport: MailTransportName;
  messageId?: string;
  skipped?: boolean;
}

export interface MailTransport {
  readonly name: MailTransportName;
  isConfigured(): boolean;
  send(message: MailMessage): Promise<MailSendResult>;
}

/**
 * Thrown when the transport dispatched (or may have dispatched) a message
 * without receiving a clear confirmation or rejection. Callers must NEVER
 * automatically re-send when catching this error.
 */
export class MailOutcomeUnknown extends Error {
  readonly code = "mail_outcome_unknown";

  constructor(message = "Mail delivery outcome is unknown; refusing to retry") {
    super(message);
    this.name = "MailOutcomeUnknown";
  }
}

export class DisabledMailTransport implements MailTransport {
  readonly name: MailTransportName = "disabled";

  isConfigured(): boolean {
    return false;
  }

  async send(_message: MailMessage): Promise<MailSendResult> {
    return {
      accepted: false,
      transport: this.name,
      skipped: true,
    };
  }
}

export type MemoryMailOutcome = "accept" | "fail" | "unknown" | Error;

export class MemoryMailTransport implements MailTransport {
  readonly name: MailTransportName = "memory";
  readonly sent: MailMessage[] = [];
  private configured: boolean;
  private defaultOutcome: MemoryMailOutcome = "accept";
  private queuedOutcomes: MemoryMailOutcome[] = [];
  private counter = 0;

  constructor(opts?: { configured?: boolean; defaultOutcome?: MemoryMailOutcome }) {
    this.configured = opts?.configured ?? true;
    this.defaultOutcome = opts?.defaultOutcome ?? "accept";
  }

  isConfigured(): boolean {
    return this.configured;
  }

  setConfigured(value: boolean): void {
    this.configured = value;
  }

  setDefaultOutcome(outcome: MemoryMailOutcome): void {
    this.defaultOutcome = outcome;
  }

  queueOutcome(...outcomes: MemoryMailOutcome[]): void {
    this.queuedOutcomes.push(...outcomes);
  }

  clear(): void {
    this.sent.length = 0;
    this.queuedOutcomes.length = 0;
    this.counter = 0;
  }

  async send(message: MailMessage): Promise<MailSendResult> {
    if (!this.configured) {
      return { accepted: false, transport: this.name, skipped: true };
    }

    const next = this.queuedOutcomes.length > 0
      ? this.queuedOutcomes.shift()!
      : this.defaultOutcome;

    if (next instanceof Error) {
      throw next;
    }
    if (next === "unknown") {
      throw new MailOutcomeUnknown("Simulated transport timeout after dispatch");
    }
    if (next === "fail") {
      throw new Error("Simulated transport rejection");
    }

    this.counter += 1;
    this.sent.push({ ...message });
    return {
      accepted: true,
      transport: this.name,
      messageId: `mem-${this.counter}`,
    };
  }
}

export interface GwsMailTransportOptions {
  gwsPath?: string;
  timeoutMs?: number;
}

export class GwsMailTransport implements MailTransport {
  readonly name: MailTransportName = "gws";
  private readonly gwsPath: string;
  private readonly timeoutMs: number;

  constructor(opts?: GwsMailTransportOptions) {
    this.gwsPath = opts?.gwsPath ?? Bun.which("gws") ?? "/opt/homebrew/bin/gws";
    this.timeoutMs = Math.max(1_000, opts?.timeoutMs ?? 30_000);
  }

  isConfigured(): boolean {
    return existsSync(this.gwsPath);
  }

  async send(message: MailMessage): Promise<MailSendResult> {
    if (!this.isConfigured()) {
      throw new Error("gws CLI is not installed");
    }

    const proc = Bun.spawn(
      [
        this.gwsPath,
        "gmail",
        "+send",
        "--to",
        message.to,
        "--subject",
        message.subject.slice(0, 500),
        "--body",
        message.text.slice(0, 50_000),
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      },
    );

    let timedOut = false;
    const termTimer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // already exited
      }
    }, this.timeoutMs);

    const killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, this.timeoutMs + 5_000);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      if (timedOut) {
        throw new MailOutcomeUnknown(
          `gws send timed out after ${this.timeoutMs}ms; delivery state unknown`,
        );
      }

      if (exitCode !== 0) {
        // Timeout or connection reset reported by CLI after request submission
        if (/timeout|timed out|deadline|econnreset|socket hang up/i.test(stderr)) {
          throw new MailOutcomeUnknown("gws send lost connection; delivery state unknown");
        }
        throw new Error(`gws exited with code ${exitCode}`);
      }

      const idMatch = stdout.match(/\bid["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{6,64})/);
      return {
        accepted: true,
        transport: this.name,
        messageId: idMatch?.[1],
      };
    } finally {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
    }
  }
}

export interface WebhookMailTransportOptions {
  url?: string;
  token?: string;
  from?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

function isAllowedWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class WebhookMailTransport implements MailTransport {
  readonly name: MailTransportName = "webhook";
  private readonly url: string;
  private readonly token: string;
  private readonly from: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(opts?: WebhookMailTransportOptions) {
    this.url = (opts?.url ?? process.env.LIFEOS_MAIL_WEBHOOK_URL ?? "").trim();
    this.token = (opts?.token ?? process.env.LIFEOS_MAIL_WEBHOOK_TOKEN ?? "").trim();
    this.from = (opts?.from ?? process.env.LIFEOS_MAIL_FROM ?? "").trim();
    this.timeoutMs = Math.max(1_000, opts?.timeoutMs ?? 15_000);
    this.fetchFn = opts?.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return this.url.length > 0 && isAllowedWebhookUrl(this.url);
  }

  async send(message: MailMessage): Promise<MailSendResult> {
    if (!this.isConfigured()) {
      throw new Error("Webhook mail transport is not configured with an allowed URL");
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: this.from || undefined,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          template: message.template,
          replyTo: message.replyTo,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Request may already have left the host before timeout / socket drop.
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError" || name === "TimeoutError" || /timeout|abort|network|reset|fetch/i.test(String(err))) {
        throw new MailOutcomeUnknown("Webhook mail request timed out or dropped; delivery unknown");
      }
      throw new Error("Webhook mail request failed before transmission");
    }

    if (res.ok) {
      let messageId: string | undefined;
      try {
        const body = (await res.json()) as { id?: string; messageId?: string };
        messageId = body?.messageId ?? body?.id;
      } catch {
        // Optional response body
      }
      return {
        accepted: true,
        transport: this.name,
        messageId,
      };
    }

    if (res.status >= 500) {
      // Upstream gateway timeout / 5xx may still have queued or sent the mail.
      throw new MailOutcomeUnknown(`Webhook mail relay returned HTTP ${res.status}; delivery unknown`);
    }

    throw new Error(`Webhook mail relay rejected message with HTTP ${res.status}`);
  }
}

export function resolveMailTransport(
  override?: MailTransport | MailTransportName,
): MailTransport {
  if (override && typeof override === "object") {
    return override;
  }

  const requested = (
    override ??
    process.env.LIFEOS_MAIL_TRANSPORT ??
    "disabled"
  )
    .trim()
    .toLowerCase();

  // Safety guard: never implicitly invoke real external transports during tests.
  if (process.env.NODE_ENV === "test" && !override) {
    if (requested === "memory") return new MemoryMailTransport();
    return new DisabledMailTransport();
  }

  switch (requested) {
    case "memory":
      return new MemoryMailTransport();
    case "gws":
      return new GwsMailTransport();
    case "webhook":
      return new WebhookMailTransport();
    case "disabled":
    case "":
    default:
      return new DisabledMailTransport();
  }
}
