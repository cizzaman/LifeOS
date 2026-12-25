#!/usr/bin/env bun
/**
 * macos/streamdeck/plugin.ts
 *
 * Elgato Stream Deck SDK v2 WebSocket plugin for the three LifeOS foot pedal actions:
 *   - com.lifeos.dictation.pedal       -> trigger down / trigger up
 *   - com.lifeos.dictation.new-session -> trigger new-session
 *   - com.lifeos.dictation.cancel      -> trigger cancel
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

export const ACTION_PEDAL = "com.lifeos.dictation.pedal";
export const ACTION_NEW_SESSION = "com.lifeos.dictation.new-session";
export const ACTION_CANCEL = "com.lifeos.dictation.cancel";

export interface StreamDeckEvent {
  event: string;
  action?: string;
  context?: string;
  device?: string;
}

export interface StreamDeckArgs {
  port: string;
  pluginUUID: string;
  registerEvent: string;
  info?: string;
}

export function parseStreamDeckArgs(argv: string[]): StreamDeckArgs | null {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length - 1; i += 1) {
    const key = argv[i]!;
    if (key.startsWith("-")) {
      map.set(key.slice(1), argv[i + 1]!);
      i += 1;
    }
  }
  const port = map.get("port");
  const pluginUUID = map.get("pluginUUID");
  const registerEvent = map.get("registerEvent");
  if (!port || !pluginUUID || !registerEvent) return null;
  return {
    port,
    pluginUUID,
    registerEvent,
    info: map.get("info"),
  };
}

export function mapStreamDeckEventToTrigger(
  msg: StreamDeckEvent,
): "down" | "up" | "new-session" | "cancel" | null {
  if (msg.action === ACTION_PEDAL) {
    if (msg.event === "keyDown") return "down";
    if (msg.event === "keyUp") return "up";
    return null;
  }
  if (msg.action === ACTION_NEW_SESSION && msg.event === "keyDown") {
    return "new-session";
  }
  if (msg.action === ACTION_CANCEL && msg.event === "keyDown") {
    return "cancel";
  }
  return null;
}

function resolveDictationCli(): string {
  const home = process.env.HOME ?? homedir();
  const candidates = [
    process.env.LIFEOS_DICTATION_CLI,
    resolve(dirname(import.meta.path), "..", "..", "Dictation.ts"),
    join(home, ".claude", "LIFEOS", "DICTATION", "Dictation.ts"),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return join(home, ".claude", "LIFEOS", "DICTATION", "Dictation.ts");
}

function resolveBunBinary(): string {
  const home = process.env.HOME ?? homedir();
  const candidates = [
    process.env.LIFEOS_BUN_PATH,
    process.execPath,
    "/opt/homebrew/bin/bun",
    join(home, ".local", "bin", "bun"),
    "/usr/local/bin/bun",
  ].filter((p): p is string => typeof p === "string" && p.length > 0);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "bun";
}

function dispatchTrigger(
  trigger: "down" | "up" | "new-session" | "cancel",
  onExit: (code: number) => void,
): void {
  const bun = resolveBunBinary();
  const cli = resolveDictationCli();
  const child = spawn(bun, [cli, "trigger", trigger], { stdio: "ignore" });
  child.on("close", (code) => onExit(code ?? 1));
  child.on("error", () => onExit(1));
}

function runPlugin(args: StreamDeckArgs): void {
  const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);

  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        event: args.registerEvent,
        uuid: args.pluginUUID,
      }),
    );
  });

  ws.addEventListener("message", (evt) => {
    let msg: StreamDeckEvent;
    try {
      msg = JSON.parse(String(evt.data)) as StreamDeckEvent;
    } catch {
      return;
    }

    const trigger = mapStreamDeckEventToTrigger(msg);
    if (!trigger) return;

    dispatchTrigger(trigger, (code) => {
      if (!msg.context || ws.readyState !== WebSocket.OPEN) return;
      if (code !== 0) {
        ws.send(JSON.stringify({ event: "showAlert", context: msg.context }));
        return;
      }
      if (msg.action === ACTION_PEDAL) {
        ws.send(
          JSON.stringify({
            event: "setState",
            context: msg.context,
            payload: { state: trigger === "down" ? 1 : 0 },
          }),
        );
      } else {
        ws.send(JSON.stringify({ event: "showOk", context: msg.context }));
      }
    });
  });
}

if (import.meta.main) {
  const parsed = parseStreamDeckArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(
      "Usage: plugin.ts -port <port> -pluginUUID <uuid> -registerEvent <event> [-info <json>]",
    );
    process.exit(2);
  }
  runPlugin(parsed);
}
