/**
 * linux/dictation-linux.ts
 *
 * Local GPU-accelerated dictation driver for Linux / Omarchy (Wayland + X11).
 * Uses DictationPreroll (PipeWire / ffmpeg) + local faster-whisper
 * (NbAiLab/nb-whisper-medium via uv) + wl-copy/wtype or xclip/xdotool,
 * sending Return only in hold mode.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { DictationAction, DictationConfig } from "../state-machine";
import { PrerollClient } from "../preroll";

export type DisplayBackend = "wayland" | "x11" | "headless";

export interface LinuxDictationConfig {
  /** HuggingFace / CTranslate2 model identifier. */
  whisperModel: string;
  /** Language code ("no", "en", or "auto"). */
  language: string;
  /** Inference device ("auto", "cuda", or "cpu"). */
  device: "auto" | "cuda" | "cpu";
  /** Compute precision ("auto", "float16", "int8"). */
  computeType: string;
  /** Optional explicit Python binary that already has faster-whisper installed. */
  pythonWithWhisper?: string;
  /** Foot pedal HID keys mapped in Hyprland/Omarchy. */
  pedalKeys: {
    dictate: string;
    newSession: string;
    cancel: string;
  };
  /** Command launched when the New Session pedal is pressed. */
  newSessionCommand: string;
}

export interface LinuxExecutionResult {
  ok: boolean;
  actionsRun: DictationAction[];
  displayBackend: DisplayBackend;
  audioPath?: string;
  transcript?: string;
  sentEnter?: boolean;
  errors: string[];
}

export function createDefaultLinuxConfig(): LinuxDictationConfig {
  return {
    whisperModel: "NbAiLab/nb-whisper-medium",
    language: "no",
    device: "auto",
    computeType: "auto",
    pedalKeys: {
      dictate: "F13",
      newSession: "F14",
      cancel: "F15",
    },
    newSessionCommand: "herdr new",
  };
}

export function detectDisplayBackend(env: NodeJS.ProcessEnv = process.env): DisplayBackend {
  if (env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.trim().length > 0) {
    return "wayland";
  }
  if (env.DISPLAY && env.DISPLAY.trim().length > 0) {
    return "x11";
  }
  return "headless";
}

export function commandAvailable(name: string): boolean {
  const res = spawnSync("which", [name], { encoding: "utf-8" });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export function copyToClipboard(text: string, backend: DisplayBackend): boolean {
  if (backend === "wayland" && commandAvailable("wl-copy")) {
    const res = spawnSync("wl-copy", [], { input: text, encoding: "utf-8" });
    return res.status === 0;
  }
  if (backend === "x11") {
    if (commandAvailable("xclip")) {
      const res = spawnSync("xclip", ["-selection", "clipboard"], {
        input: text,
        encoding: "utf-8",
      });
      return res.status === 0;
    }
    if (commandAvailable("xsel")) {
      const res = spawnSync("xsel", ["--clipboard", "--input"], {
        input: text,
        encoding: "utf-8",
      });
      return res.status === 0;
    }
  }
  return false;
}

export function pasteAndMaybeEnter(
  text: string,
  sendEnter: boolean,
  backend: DisplayBackend,
  postPasteEnterDelayMs = 120,
): { pasted: boolean; sentEnter: boolean; error?: string } {
  if (!text) {
    return { pasted: false, sentEnter: false };
  }

  copyToClipboard(text, backend);

  if (backend === "wayland") {
    if (commandAvailable("wtype")) {
      // Type directly via Wayland virtual keyboard so both terminals and GUI apps receive text reliably.
      const typed = spawnSync("wtype", ["--", text], { encoding: "utf-8" });
      if (typed.status !== 0) {
        return {
          pasted: false,
          sentEnter: false,
          error: (typed.stderr ?? "").trim() || "wtype failed",
        };
      }
      if (sendEnter) {
        if (postPasteEnterDelayMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, postPasteEnterDelayMs);
        }
        const ret = spawnSync("wtype", ["-k", "Return"], { encoding: "utf-8" });
        return { pasted: true, sentEnter: ret.status === 0 };
      }
      return { pasted: true, sentEnter: false };
    }

    if (commandAvailable("ydotool")) {
      const typed = spawnSync("ydotool", ["type", "--", text], { encoding: "utf-8" });
      if (typed.status !== 0) {
        return {
          pasted: false,
          sentEnter: false,
          error: (typed.stderr ?? "").trim() || "ydotool failed",
        };
      }
      if (sendEnter) {
        if (postPasteEnterDelayMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, postPasteEnterDelayMs);
        }
        const ret = spawnSync("ydotool", ["key", "28:1", "28:0"], { encoding: "utf-8" });
        return { pasted: true, sentEnter: ret.status === 0 };
      }
      return { pasted: true, sentEnter: false };
    }

    return {
      pasted: false,
      sentEnter: false,
      error: "Text copied to clipboard; install wtype or ydotool for automatic Wayland paste",
    };
  }

  if (backend === "x11") {
    if (commandAvailable("xdotool")) {
      const typed = spawnSync("xdotool", ["type", "--clearmodifiers", "--", text], {
        encoding: "utf-8",
      });
      if (typed.status !== 0) {
        return {
          pasted: false,
          sentEnter: false,
          error: (typed.stderr ?? "").trim() || "xdotool type failed",
        };
      }
      if (sendEnter) {
        if (postPasteEnterDelayMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, postPasteEnterDelayMs);
        }
        const ret = spawnSync("xdotool", ["key", "Return"], { encoding: "utf-8" });
        return { pasted: true, sentEnter: ret.status === 0 };
      }
      return { pasted: true, sentEnter: false };
    }
    return {
      pasted: false,
      sentEnter: false,
      error: "Text copied to clipboard; install xdotool for automatic X11 paste",
    };
  }

  return {
    pasted: false,
    sentEnter: false,
    error: "No Wayland or X11 display detected; transcription returned without paste",
  };
}

export function transcribeAudioLocal(
  audioPath: string,
  linuxConfig: LinuxDictationConfig = createDefaultLinuxConfig(),
): { ok: boolean; text: string; error?: string } {
  const scriptPath = resolve(dirname(import.meta.path), "transcribe_whisper.py");
  if (!existsSync(scriptPath)) {
    return { ok: false, text: "", error: `Missing helper script: ${scriptPath}` };
  }

  const commonArgs = [
    scriptPath,
    "--audio",
    audioPath,
    "--model",
    linuxConfig.whisperModel,
    "--language",
    linuxConfig.language,
    "--device",
    linuxConfig.device,
    "--compute-type",
    linuxConfig.computeType,
  ];

  const sharedVenvPython = join(
    homedir(),
    ".local",
    "share",
    "lifeos-voice-inbox",
    ".venv",
    "bin",
    "python3",
  );

  let res;
  if (linuxConfig.pythonWithWhisper && existsSync(linuxConfig.pythonWithWhisper)) {
    res = spawnSync(linuxConfig.pythonWithWhisper, commonArgs, { encoding: "utf-8" });
  } else if (existsSync(sharedVenvPython)) {
    res = spawnSync(sharedVenvPython, commonArgs, { encoding: "utf-8" });
  } else if (commandAvailable("uv")) {
    res = spawnSync(
      "uv",
      ["run", "--quiet", "--with", "faster-whisper", "--with", "av<16", "python3", ...commonArgs],
      { encoding: "utf-8" },
    );
  } else {
    res = spawnSync("python3", commonArgs, { encoding: "utf-8" });
  }

  const rawOut = (res.stdout ?? "").trim();
  if (!rawOut) {
    return {
      ok: false,
      text: "",
      error: (res.stderr ?? "").trim() || `transcription exited with code ${res.status}`,
    };
  }

  try {
    const parsed = JSON.parse(rawOut.split("\n").pop() ?? "{}") as {
      ok?: boolean;
      text?: string;
      error?: string;
    };
    if (!parsed.ok) {
      return { ok: false, text: "", error: parsed.error ?? "transcription failed" };
    }
    return { ok: true, text: (parsed.text ?? "").trim() };
  } catch (err) {
    return { ok: false, text: "", error: `Invalid transcription JSON: ${String(err)}` };
  }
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

export async function executeLinuxActions(
  actions: DictationAction[],
  config: DictationConfig,
  linuxConfig: LinuxDictationConfig = createDefaultLinuxConfig(),
  options: { dryRun?: boolean } = {},
): Promise<LinuxExecutionResult> {
  const displayBackend = detectDisplayBackend();
  const result: LinuxExecutionResult = {
    ok: true,
    actionsRun: [],
    displayBackend,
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

    if (action === "start-preroll" || action === "start-recording") {
      const started = await preroll.start(config.prerollMs);
      if (!started.ok) {
        result.ok = false;
        result.errors.push(started.error ?? "failed to start audio capture");
      } else if (started.output) {
        result.audioPath = started.output;
      }
      continue;
    }

    if (action === "open-new-session") {
      if (!launchNewSession(linuxConfig.newSessionCommand || config.newSessionCommand)) {
        result.ok = false;
        result.errors.push("failed to launch new session command");
      }
      continue;
    }

    if (action === "stop-and-paste" || action === "stop-paste-and-enter") {
      const sendEnter = action === "stop-paste-and-enter";
      const stopped = await preroll.stop();
      if (!stopped.ok || !stopped.output) {
        result.ok = false;
        result.errors.push(stopped.error ?? "failed to stop audio capture");
        continue;
      }
      result.audioPath = stopped.output;

      const transcribed = transcribeAudioLocal(stopped.output, linuxConfig);
      if (!transcribed.ok) {
        result.ok = false;
        result.errors.push(transcribed.error ?? "local transcription failed");
        continue;
      }
      result.transcript = transcribed.text;

      if (transcribed.text.length > 0) {
        const pasted = pasteAndMaybeEnter(
          transcribed.text,
          sendEnter,
          displayBackend,
          config.postPasteEnterDelayMs,
        );
        result.sentEnter = pasted.sentEnter;
        if (pasted.error) {
          result.errors.push(pasted.error);
        }
      } else {
        result.sentEnter = false;
      }
      continue;
    }

    if (action === "cancel-recording") {
      await preroll.cancel();
    }
  }

  return result;
}

export interface HyprlandSnippetOptions {
  bunPath?: string;
  dictationCliPath?: string;
  pedalDictateKey?: string;
  pedalNewSessionKey?: string;
  pedalCancelKey?: string;
}

/**
 * Generates ready-to-paste Hyprland / Omarchy keybindings supporting both
 * key-down (bind) and key-up (bindr) for Right Ctrl+J and HID foot pedals.
 */
export function generateHyprlandConfig(options: HyprlandSnippetOptions = {}): string {
  const home = process.env.HOME ?? homedir();
  const bunPath = options.bunPath ?? join(home, ".local", "bin", "bun");
  const cliPath =
    options.dictationCliPath ?? join(home, ".claude", "LIFEOS", "DICTATION", "Dictation.ts");
  const dictateKey = options.pedalDictateKey ?? "F13";
  const newSessionKey = options.pedalNewSessionKey ?? "F14";
  const cancelKey = options.pedalCancelKey ?? "F15";

  return `# LifeOS Desktop Dictation bindings for Hyprland / Omarchy
# Include this file from ~/.config/hypr/bindings.conf:
#   source = ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/hyprland-dictation.conf

# Primary keyboard trigger: Right Ctrl + J (tap < 400ms = monologue, hold >= 400ms = paste + Enter)
bind  = CONTROL_R, J, exec, ${bunPath} ${cliPath} trigger down
bindr = CONTROL_R, J, exec, ${bunPath} ${cliPath} trigger up

# New Claude Code / Herdr session with instant DictationPreroll: Right Ctrl + Shift + J
bind  = CONTROL_R SHIFT, J, exec, ${bunPath} ${cliPath} trigger new-session

# Cancel active dictation cleanly: Right Ctrl + Escape
bind  = CONTROL_R, Escape, exec, ${bunPath} ${cliPath} trigger cancel

# Foot pedal HID bindings (configure pedal firmware/Stream Deck HID to emit ${dictateKey}/${newSessionKey}/${cancelKey})
bind  = , ${dictateKey}, exec, ${bunPath} ${cliPath} trigger down
bindr = , ${dictateKey}, exec, ${bunPath} ${cliPath} trigger up
bind  = , ${newSessionKey}, exec, ${bunPath} ${cliPath} trigger new-session
bind  = , ${cancelKey}, exec, ${bunPath} ${cliPath} trigger cancel
`;
}

export interface SystemdUnitOptions {
  pythonPath?: string;
  prerollScriptPath?: string;
  cacheDir?: string;
  ringSeconds?: number;
}

export function generateSystemdUserUnit(options: SystemdUnitOptions = {}): string {
  const home = process.env.HOME ?? homedir();
  const pythonPath = options.pythonPath ?? "/usr/bin/python3";
  const prerollScriptPath =
    options.prerollScriptPath ?? join(home, ".claude", "LIFEOS", "DICTATION", "preroll_audio.py");
  const cacheDir = options.cacheDir ?? join(home, ".cache", "lifeos-dictation");
  const ringSeconds = options.ringSeconds ?? 2;

  return `[Unit]
Description=LifeOS DictationPreroll Rolling Audio Ring-Buffer Daemon
After=pipewire.service pipewire-pulse.service
Wants=pipewire.service

[Service]
Type=simple
ExecStart=${pythonPath} ${prerollScriptPath} --cache-dir ${cacheDir} serve --ring-seconds ${ringSeconds}
Restart=on-failure
RestartSec=2
Environment=PYTHONUNBUFFERED=1
Nice=-5

[Install]
WantedBy=default.target
`;
}
