#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * notification-governor — rate-limiter, dedup & quiet-hours router for proactive notifications.
 *
 * Instead of silently dropping nighttime or rate-limited events, this governor routes:
 *   - Quiet-hours (default 21:00–06:00 Europe/Oslo) voice/ntfy events -> in-app Bell
 *   - Quiet-hours email events -> encrypted `held_mails` queue (06:00 delivery) + in-app Bell
 *   - Daily voice-cap overflow (> 3/day) -> in-app Bell
 *   - Direct `bell` channel -> in-app Bell
 *
 * Dedup (24h content fingerprint) and per-source auto-suppression (2 false alerts in 7d)
 * remain hard suppressions to prevent alert fatigue.
 *
 * Usage:
 *   bun notification-governor.ts --channel voice --source healthcheck \
 *     --message "Service recovered" --priority event
 *
 *   bun notification-governor.ts --status
 *   bun notification-governor.ts --report-false-alert <source>
 *   bun notification-governor.ts --clear-source <source>
 *
 * Exit codes:
 *   0 — dispatched (or routed to bell/quiet queue)
 *   1 — error
 *   2 — suppressed (dedup or source blocked)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { PULSE_BASE } from "../endpoint";
import {
  isQuietNow,
  resolveQuietHoursConfig,
  type QuietHoursConfig,
} from "../lib/quiet-hours";
import { sendOrHoldMail, type MailerOptions } from "../lib/mailer";
import { emitNotification } from "../modules/notifications";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = process.env.LIFEOS_DIR || join(HOME, ".claude", "LIFEOS");
const STATE_FILE = join(LIFEOS_DIR, "PULSE", "state", "notification-governor.json");
const LOG_FILE = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY", "notification-governor.jsonl");
const NOTIFY_URL = `${PULSE_BASE}/notify`;

export type Priority = "critical" | "event" | "light";
export type Channel = "voice" | "ntfy" | "email" | "bell";

export type GovernorState = {
  dispatched: Array<{
    ts: string;
    channel: Channel;
    source: string;
    fingerprint: string;
    priority: Priority;
  }>;
  sourceSuppressions: Record<
    string,
    { until: string; reason: string; falseAlertTimestamps: string[] }
  >;
  sourceFalseAlertHistory: Record<string, string[]>;
};

export interface GovernorDecision {
  allow: boolean;
  routeTo?: "bell" | "quiet_queue";
  reason?: string;
}

function loadState(stateFile = STATE_FILE): GovernorState {
  if (!existsSync(stateFile)) {
    const fresh: GovernorState = {
      dispatched: [],
      sourceSuppressions: {},
      sourceFalseAlertHistory: {},
    };
    const dir = dirname(stateFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify(fresh, null, 2));
    return fresh;
  }
  return JSON.parse(readFileSync(stateFile, "utf-8")) as GovernorState;
}

function saveState(state: GovernorState, stateFile = STATE_FILE): void {
  const dir = dirname(stateFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

function logDecision(entry: Record<string, unknown>, logFile = LOG_FILE): void {
  const dir = dirname(logFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

export function fingerprint(message: string, source: string): string {
  return createHash("sha256").update(`${source}|${message}`).digest("hex").slice(0, 16);
}

function hoursSince(iso: string, nowMs = Date.now()): number {
  return (nowMs - new Date(iso).getTime()) / (1000 * 60 * 60);
}

function daysSince(iso: string, nowMs = Date.now()): number {
  return hoursSince(iso, nowMs) / 24;
}

export function evaluateGovernorDecision(
  state: GovernorState,
  channel: Channel,
  source: string,
  message: string,
  priority: Priority,
  opts?: { now?: Date; quietHours?: Partial<QuietHoursConfig> },
): GovernorDecision {
  const now = opts?.now ?? new Date();
  const nowMs = now.getTime();
  const fp = fingerprint(message, source);

  // Source-level suppression (kill switch)
  const sup = state.sourceSuppressions[source];
  if (sup && new Date(sup.until).getTime() > nowMs) {
    return { allow: false, reason: `source-suppressed until ${sup.until}: ${sup.reason}` };
  }

  // Dedup: same fingerprint within 24h
  const recentDup = state.dispatched.find(
    (d) => d.fingerprint === fp && hoursSince(d.ts, nowMs) < 24,
  );
  if (recentDup) {
    return { allow: false, reason: "duplicate within 24h" };
  }

  // Direct bell channel always delivers immediately
  if (channel === "bell") {
    return { allow: true, routeTo: "bell" };
  }

  // Critical bypasses rate limits and quiet hours — still respects dedup and source-suppress
  if (priority === "critical") return { allow: true };

  // Quiet hours (configurable, default 21:00–06:00 Europe/Oslo) — route instead of dropping
  const quietCfg = resolveQuietHoursConfig(opts?.quietHours);
  if (isQuietNow(now, quietCfg)) {
    if (channel === "email") {
      return {
        allow: false,
        routeTo: "quiet_queue",
        reason: `quiet-hours (${quietCfg.quietFrom}-${quietCfg.quietUntil} ${quietCfg.timezone})`,
      };
    }
    return {
      allow: false,
      routeTo: "bell",
      reason: `quiet-hours (${quietCfg.quietFrom}-${quietCfg.quietUntil} ${quietCfg.timezone})`,
    };
  }

  // Daily voice cap: reroute overflow to in-app bell instead of dropping silently
  if (channel === "voice") {
    const today = now.toISOString().slice(0, 10);
    const voiceToday = state.dispatched.filter(
      (d) => d.channel === "voice" && d.ts.startsWith(today) && d.priority !== "critical",
    ).length;
    if (voiceToday >= 3) {
      return { allow: false, routeTo: "bell", reason: "voice daily cap (3) reached" };
    }
  }

  return { allow: true };
}

export async function routeDeferredNotification(params: {
  channel: Channel;
  source: string;
  message: string;
  priority: Priority;
  routeTo: "bell" | "quiet_queue";
  recipient?: string;
  now?: Date;
  stateDir?: string;
  mailerOpts?: MailerOptions;
}): Promise<{ bellId: number | null; mailOutcome?: string }> {
  const severity =
    params.priority === "critical" ? "error" : params.priority === "event" ? "warn" : "info";

  const bellRecord = emitNotification(
    {
      category: "system_notice",
      title: `Deferred alert from ${params.source}`,
      href: "/jobs",
      severity,
      source: params.source,
    },
    { stateDir: params.stateDir, now: params.now },
  );

  let mailOutcome: string | undefined;
  if (params.routeTo === "quiet_queue") {
    const to = (params.recipient ?? process.env.GMAIL_USER ?? "").trim();
    if (to) {
      const res = await sendOrHoldMail(
        {
          to,
          template: "system_notice",
          subject: `LifeOS Pulse: ${params.source}`,
          text: params.message.slice(0, 10_000),
        },
        {
          now: params.now,
          stateDir: params.stateDir,
          ...params.mailerOpts,
        },
      );
      mailOutcome = res.outcome;
    }
  }

  return {
    bellId: bellRecord?.id ?? null,
    mailOutcome,
  };
}

async function dispatchChannel(
  channel: Channel,
  source: string,
  message: string,
  priority: Priority,
  stateDir?: string,
): Promise<boolean> {
  if (channel === "bell") {
    const severity = priority === "critical" ? "error" : priority === "event" ? "warn" : "info";
    const rec = emitNotification(
      {
        category: "system_notice",
        title: `Notice from ${source}`,
        href: "/jobs",
        severity,
        source,
      },
      { stateDir },
    );
    return rec !== null;
  }

  if (channel === "voice") {
    try {
      const res = await fetch(NOTIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, voice_enabled: true }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  if (channel === "email") {
    const recipient = (process.env.GMAIL_USER ?? "").trim();
    if (!recipient) return true;
    const res = await sendOrHoldMail(
      {
        to: recipient,
        template: "system_notice",
        subject: `LifeOS Pulse: ${source}`,
        text: message.slice(0, 10_000),
        bypassQuietHours: priority === "critical",
      },
      { stateDir },
    );
    return res.outcome !== "failed";
  }

  // Other channels: governor rate-limits; actual dispatch owned by caller/pulse.ts.
  return true;
}

function pruneOld(state: GovernorState): void {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  state.dispatched = state.dispatched.filter((d) => new Date(d.ts).getTime() > cutoff);
  for (const source of Object.keys(state.sourceFalseAlertHistory)) {
    state.sourceFalseAlertHistory[source] = state.sourceFalseAlertHistory[source].filter(
      (ts) => daysSince(ts) < 14,
    );
  }
  for (const source of Object.keys(state.sourceSuppressions)) {
    if (new Date(state.sourceSuppressions[source].until).getTime() < Date.now()) {
      delete state.sourceSuppressions[source];
    }
  }
}

// ─── Commands ───

async function cmdNotify(args: string[]): Promise<number> {
  const channelIdx = args.indexOf("--channel");
  const sourceIdx = args.indexOf("--source");
  const msgIdx = args.indexOf("--message");
  const prioIdx = args.indexOf("--priority");

  const channel = ((channelIdx >= 0 ? args[channelIdx + 1] : undefined) as Channel) || "voice";
  const source = (sourceIdx >= 0 ? args[sourceIdx + 1] : undefined) || "unknown";
  const message = (msgIdx >= 0 ? args[msgIdx + 1] : undefined) || "";
  const priority = ((prioIdx >= 0 ? args[prioIdx + 1] : undefined) as Priority) || "light";

  if (!message) {
    console.error("--message required");
    return 1;
  }

  const state = loadState();
  pruneOld(state);

  const decision = evaluateGovernorDecision(state, channel, source, message, priority);
  if (!decision.allow) {
    if (decision.routeTo) {
      const routed = await routeDeferredNotification({
        channel,
        source,
        message,
        priority,
        routeTo: decision.routeTo,
      });
      state.dispatched.push({
        ts: new Date().toISOString(),
        channel: "bell",
        source,
        fingerprint: fingerprint(message, source),
        priority,
      });
      saveState(state);
      logDecision({
        action: "reroute",
        channel,
        routeTo: decision.routeTo,
        source,
        priority,
        reason: decision.reason,
        bellId: routed.bellId,
        mailOutcome: routed.mailOutcome ?? null,
      });
      console.log(`Routed to ${decision.routeTo}: ${decision.reason}`);
      return 0;
    }

    logDecision({ action: "suppress", channel, source, priority, reason: decision.reason });
    console.log(`SUPPRESS: ${decision.reason}`);
    return 2;
  }

  const ok = await dispatchChannel(channel, source, message, priority);
  if (!ok) {
    console.error(`dispatch failed for ${channel}`);
    return 1;
  }

  state.dispatched.push({
    ts: new Date().toISOString(),
    channel,
    source,
    fingerprint: fingerprint(message, source),
    priority,
  });
  saveState(state);
  logDecision({ action: "dispatch", channel, source, priority });
  console.log(`Dispatched via ${channel}`);
  return 0;
}

function cmdStatus(): void {
  const state = loadState();
  pruneOld(state);
  const today = new Date().toISOString().slice(0, 10);
  const voiceToday = state.dispatched.filter(
    (d) => d.channel === "voice" && d.ts.startsWith(today),
  ).length;
  const quietCfg = resolveQuietHoursConfig();
  console.log("=== Notification Governor ===");
  console.log(`Voice today:     ${voiceToday}/3`);
  console.log(
    `Quiet hours:     ${isQuietNow(new Date(), quietCfg) ? "YES" : "no"} (${quietCfg.quietFrom}-${quietCfg.quietUntil} ${quietCfg.timezone})`,
  );
  const sups = Object.entries(state.sourceSuppressions);
  if (sups.length) {
    console.log("\nActive source suppressions:");
    for (const [src, info] of sups) {
      console.log(`  ${src}  until ${info.until}  — ${info.reason}`);
    }
  }
}

function cmdReportFalseAlert(source: string): void {
  if (!source) {
    console.error("--source required");
    process.exit(1);
  }
  const state = loadState();
  state.sourceFalseAlertHistory[source] ||= [];
  state.sourceFalseAlertHistory[source].push(new Date().toISOString());
  const recent = state.sourceFalseAlertHistory[source].filter((ts) => daysSince(ts) < 7);
  if (recent.length >= 2) {
    const until = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    state.sourceSuppressions[source] = {
      until,
      reason: "2 false alerts in 7 days",
      falseAlertTimestamps: recent,
    };
    console.log(`Source ${source} auto-suppressed until ${until}`);
  } else {
    console.log(`False alert logged for ${source} (${recent.length}/2 in 7d)`);
  }
  saveState(state);
}

function cmdClearSource(source: string): void {
  const state = loadState();
  delete state.sourceSuppressions[source];
  state.sourceFalseAlertHistory[source] = [];
  saveState(state);
  console.log(`Cleared suppression for ${source}`);
}

// ─── Main ───

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--status")) {
    cmdStatus();
    return;
  }
  if (args.includes("--report-false-alert")) {
    cmdReportFalseAlert(args[args.indexOf("--report-false-alert") + 1] ?? "");
    return;
  }
  if (args.includes("--clear-source")) {
    cmdClearSource(args[args.indexOf("--clear-source") + 1] ?? "");
    return;
  }
  if (args.includes("--message") || args.includes("--channel")) {
    process.exit(await cmdNotify(args));
  }
  console.log("Usage:");
  console.log(
    "  bun notification-governor.ts --channel voice --source X --message 'text' --priority light",
  );
  console.log("  bun notification-governor.ts --status");
  console.log("  bun notification-governor.ts --report-false-alert <source>");
  console.log("  bun notification-governor.ts --clear-source <source>");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
