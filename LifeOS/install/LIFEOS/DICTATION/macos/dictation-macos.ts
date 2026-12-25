/**
 * macos/dictation-macos.ts
 *
 * macOS execution driver for LifeOS Dictation.
 * Coordinates Wispr Flow (or mlx-whisper), DictationPreroll, SQLite history DB
 * paste-completion polling, and automatic Return keystroke for hold mode.
 */

import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import type { DictationAction, DictationConfig } from "../state-machine";
import { PrerollClient } from "../preroll";
import { createWisprFlowProfile, type DictationAppConfig, type HistoryDbConfig } from "./App.template";

const SAFE_SQL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface MacosExecutionResult {
  ok: boolean;
  actionsRun: DictationAction[];
  transcript?: string;
  pastedViaHistoryDb?: boolean;
  sentEnter?: boolean;
  errors: string[];
}

function runAppleScript(script: string): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("osascript", ["-e", script], { encoding: "utf-8" });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function sendReturnKey(): boolean {
  return runAppleScript('tell application "System Events" to key code 36').ok;
}

function sendEscapeKey(): boolean {
  return runAppleScript('tell application "System Events" to key code 53').ok;
}

function triggerAppHotkey(appConfig: DictationAppConfig): boolean {
  const { keyCode, modifiers } = appConfig.appHotkey;
  const modClause =
    modifiers.length > 0
      ? ` using {${modifiers.map((m) => `${m} down`).join(", ")}}`
      : "";
  return runAppleScript(`tell application "System Events" to key code ${keyCode}${modClause}`).ok;
}

function pasteTextViaClipboard(text: string): boolean {
  const copy = spawnSync("pbcopy", [], { input: text, encoding: "utf-8" });
  if (copy.status !== 0) return false;
  return runAppleScript('tell application "System Events" to keystroke "v" using command down').ok;
}

/**
 * Polls the dictation app's SQLite history DB (read-only) until an entry newer
 * than `sinceMs` appears, confirming transcription and paste have settled before
 * sending Enter in hold mode.
 */
export async function waitForHistoryEntry(
  history: HistoryDbConfig,
  sinceMs: number,
): Promise<{ landed: boolean; text?: string }> {
  if (!existsSync(history.dbPath)) {
    return { landed: false };
  }
  if (
    !SAFE_SQL_IDENT.test(history.table) ||
    !SAFE_SQL_IDENT.test(history.timestampColumn) ||
    !SAFE_SQL_IDENT.test(history.textColumn)
  ) {
    return { landed: false };
  }

  // Lazy import bun:sqlite so non-Bun static tools can still inspect this file.
  const { Database } = await import("bun:sqlite");
  const deadline = Date.now() + history.timeoutMs;
  const querySql = `SELECT "${history.textColumn}" AS txt, "${history.timestampColumn}" AS ts FROM "${history.table}" ORDER BY rowid DESC LIMIT 1`;

  while (Date.now() < deadline) {
    let db: InstanceType<typeof Database> | null = null;
    try {
      db = new Database(history.dbPath, { readonly: true });
      const row = db.query(querySql).get() as { txt?: unknown; ts?: unknown } | null;
      if (row && row.ts !== undefined && row.ts !== null) {
        const tsNum = Number(row.ts);
        // Handle both Unix seconds and Unix milliseconds timestamps.
        const tsMs = tsNum > 1e12 ? tsNum : tsNum > 1e9 ? tsNum * 1000 : Date.parse(String(row.ts));
        if (Number.isFinite(tsMs) && tsMs >= sinceMs - 1500) {
          return {
            landed: true,
            text: typeof row.txt === "string" ? row.txt : undefined,
          };
        }
      }
    } catch {
      // DB may be momentarily locked while Wispr Flow commits its row.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
    await new Promise((r) => setTimeout(r, history.pollIntervalMs));
  }

  return { landed: false };
}

function launchNewSession(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const child = spawn("/bin/sh", ["-lc", trimmed], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return Boolean(child.pid);
}

export async function executeMacosActions(
  actions: DictationAction[],
  config: DictationConfig,
  appConfig: DictationAppConfig = createWisprFlowProfile(),
  options: { dryRun?: boolean } = {},
): Promise<MacosExecutionResult> {
  const result: MacosExecutionResult = {
    ok: true,
    actionsRun: [],
    errors: [],
  };

  if (options.dryRun) {
    result.actionsRun = [...actions];
    return result;
  }

  const preroll = new PrerollClient({ cacheDir: config.cacheDir });

  for (const action of actions) {
    result.actionsRun.push(action);

    if (action === "noop") {
      continue;
    }

    if (action === "start-preroll") {
      if (appConfig.micSetting.prerollEnabled) {
        const started = await preroll.start(config.prerollMs);
        if (!started.ok && started.error) {
          result.errors.push(`preroll start failed: ${started.error}`);
        }
      }
      continue;
    }

    if (action === "open-new-session") {
      if (!launchNewSession(appConfig.newSessionCommand || config.newSessionCommand)) {
        result.ok = false;
        result.errors.push("failed to launch new session command");
      }
      continue;
    }

    if (action === "start-recording") {
      if (appConfig.engine === "mlx-whisper") {
        const started = await preroll.start(config.prerollMs);
        if (!started.ok) {
          result.ok = false;
          result.errors.push(started.error ?? "failed to start local audio capture");
        }
      } else {
        if (appConfig.micSetting.prerollEnabled) {
          await preroll.start(config.prerollMs);
        }
        if (!triggerAppHotkey(appConfig)) {
          result.ok = false;
          result.errors.push(`failed to trigger ${appConfig.label} start hotkey`);
        }
      }
      continue;
    }

    if (action === "stop-and-paste" || action === "stop-paste-and-enter") {
      const sendEnter = action === "stop-paste-and-enter";
      const stopTriggeredAt = Date.now();

      if (appConfig.engine === "mlx-whisper") {
        const stopped = await preroll.stop();
        if (!stopped.ok || !stopped.output) {
          result.ok = false;
          result.errors.push(stopped.error ?? "failed to stop local audio capture");
          continue;
        }
        const transcribe = spawnSync(
          "mlx_whisper",
          [stopped.output, "--output-format", "txt"],
          { encoding: "utf-8" },
        );
        const text = (transcribe.stdout ?? "").trim();
        if (text) {
          result.transcript = text;
          pasteTextViaClipboard(text);
        }
      } else {
        await preroll.cancel();
        if (!triggerAppHotkey(appConfig)) {
          result.ok = false;
          result.errors.push(`failed to trigger ${appConfig.label} stop hotkey`);
          continue;
        }
        const settled = await waitForHistoryEntry(appConfig.history, stopTriggeredAt);
        result.pastedViaHistoryDb = settled.landed;
        result.transcript = settled.text;
        if (!settled.landed) {
          await new Promise((r) => setTimeout(r, Math.min(config.pasteSettleTimeoutMs, 600)));
        }
      }

      if (sendEnter) {
        if (config.postPasteEnterDelayMs > 0) {
          await new Promise((r) => setTimeout(r, config.postPasteEnterDelayMs));
        }
        result.sentEnter = sendReturnKey();
      } else {
        result.sentEnter = false;
      }
      continue;
    }

    if (action === "cancel-recording") {
      await preroll.cancel();
      if (appConfig.engine !== "mlx-whisper") {
        sendEscapeKey();
      }
    }
  }

  return result;
}
