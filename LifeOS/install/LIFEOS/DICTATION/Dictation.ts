#!/usr/bin/env bun
/**
 * Dictation.ts
 *
 * Main CLI entrypoint for LifeOS Desktop Dictation (macOS + Linux/Omarchy).
 *
 * Usage:
 *   bun LIFEOS/DICTATION/Dictation.ts check [--json]
 *   bun LIFEOS/DICTATION/Dictation.ts setup [--dry-run]
 *   bun LIFEOS/DICTATION/Dictation.ts trigger <down|up|tap|new-session|cancel> [--dry-run] [--now <ms>]
 *   bun LIFEOS/DICTATION/Dictation.ts status
 *   bun LIFEOS/DICTATION/Dictation.ts hyprland-snippet
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  createDefaultConfig,
  createFileLogger,
  detectPlatform,
  DictationStateMachine,
  loadSnapshot,
  saveSnapshot,
  validateConfig,
  type DictationConfig,
  type DictationEvent,
  type DictationPlatform,
  type TransitionResult,
} from "./state-machine";
import { PrerollClient } from "./preroll";
import {
  createWisprFlowProfile,
  renderUserAppTemplate,
} from "./macos/App.template";
import { executeMacosActions } from "./macos/dictation-macos";
import {
  installStreamDeckPlugin,
  defaultStreamDeckPluginsDir,
} from "./macos/streamdeck/install-plugin";
import {
  commandAvailable,
  createDefaultLinuxConfig,
  detectDisplayBackend,
  executeLinuxActions,
  generateHyprlandConfig,
  generateSystemdUserUnit,
  type LinuxDictationConfig,
} from "./linux/dictation-linux";

export type CheckSeverity = "ok" | "info" | "warn" | "fail";

export interface CheckRow {
  component: string;
  status: CheckSeverity;
  detail: string;
}

export interface CheckReport {
  platform: DictationPlatform;
  rows: CheckRow[];
  hasFailures: boolean;
}

export interface SetupAction {
  path: string;
  action: "created" | "skipped-existing" | "would-create" | "blocked";
  detail: string;
}

export interface SetupReport {
  platform: DictationPlatform;
  dryRun: boolean;
  actions: SetupAction[];
  nextSteps: string[];
}

export interface UserDictationFile {
  config?: Partial<DictationConfig>;
  linux?: Partial<LinuxDictationConfig>;
}

const VALID_TRIGGER_EVENTS: DictationEvent[] = [
  "down",
  "up",
  "tap",
  "new-session",
  "cancel",
];

export function getUserCustomizationDir(home: string = process.env.HOME ?? homedir()): string {
  return join(home, ".claude", "LIFEOS", "USER", "CUSTOMIZATIONS", "DICTATION");
}

export function loadUserConfig(
  options: { home?: string; platform?: DictationPlatform } = {},
): {
  config: DictationConfig;
  linuxConfig: LinuxDictationConfig;
  userConfigPath: string;
  userConfigExists: boolean;
} {
  const home = options.home ?? (process.env.HOME ?? homedir());
  const platform = options.platform ?? detectPlatform();
  const userDir = getUserCustomizationDir(home);
  const userConfigPath = join(userDir, "config.json");

  let parsed: UserDictationFile = {};
  let userConfigExists = false;
  if (existsSync(userConfigPath)) {
    userConfigExists = true;
    try {
      parsed = JSON.parse(readFileSync(userConfigPath, "utf-8")) as UserDictationFile;
    } catch {
      parsed = {};
    }
  }

  const config = createDefaultConfig(
    {
      platform,
      ...(parsed.config ?? {}),
    },
    home,
  );

  const defaultLinux = createDefaultLinuxConfig();
  const linuxConfig: LinuxDictationConfig = {
    ...defaultLinux,
    ...(parsed.linux ?? {}),
    pedalKeys: {
      ...defaultLinux.pedalKeys,
      ...(parsed.linux?.pedalKeys ?? {}),
    },
  };

  return { config, linuxConfig, userConfigPath, userConfigExists };
}

function resolveSelfDir(): string {
  return dirname(import.meta.path);
}

function resolveBunPath(home: string): string {
  const candidates = [
    process.env.LIFEOS_BUN_PATH,
    process.execPath,
    "/opt/homebrew/bin/bun",
    join(home, ".local", "bin", "bun"),
    "/usr/local/bin/bun",
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "bun";
}

function tryWriteFileSafely(
  targetPath: string,
  content: string,
  dryRun: boolean,
  description: string,
): SetupAction {
  if (existsSync(targetPath)) {
    return {
      path: targetPath,
      action: "skipped-existing",
      detail: `${description} already exists (preserved)`,
    };
  }
  if (dryRun) {
    return {
      path: targetPath,
      action: "would-create",
      detail: `would create ${description}`,
    };
  }
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf-8");
    return {
      path: targetPath,
      action: "created",
      detail: `created ${description}`,
    };
  } catch (err) {
    return {
      path: targetPath,
      action: "blocked",
      detail: `could not write ${description}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runCheck(
  options: { home?: string; platform?: DictationPlatform } = {},
): Promise<CheckReport> {
  const home = options.home ?? (process.env.HOME ?? homedir());
  const platform = options.platform ?? detectPlatform();
  const selfDir = resolveSelfDir();
  const rows: CheckRow[] = [];

  const { config, linuxConfig, userConfigPath, userConfigExists } = loadUserConfig({
    home,
    platform,
  });

  // 1. Core runtime and files
  rows.push({
    component: "runtime",
    status: "ok",
    detail: `Bun ${Bun.version} on ${platform} (${process.arch})`,
  });

  const prerollScript = join(selfDir, "preroll_audio.py");
  rows.push({
    component: "preroll-script",
    status: existsSync(prerollScript) ? "ok" : "fail",
    detail: existsSync(prerollScript) ? prerollScript : `missing ${prerollScript}`,
  });

  // 2. Config validation
  const validation = validateConfig(config);
  rows.push({
    component: "config",
    status: validation.valid ? (userConfigExists ? "ok" : "info") : "fail",
    detail: validation.valid
      ? userConfigExists
        ? `valid (${userConfigPath}, tapThreshold=${config.tapThresholdMs}ms, preroll=${config.prerollMs}ms)`
        : `defaults valid (run 'Dictation.ts setup' to create ${userConfigPath})`
      : validation.errors.join("; "),
  });

  // 3. Cache directory
  const cacheExists = existsSync(config.cacheDir);
  rows.push({
    component: "cache-dir",
    status: cacheExists ? "ok" : "info",
    detail: cacheExists
      ? `${config.cacheDir} ready`
      : `${config.cacheDir} not created yet (created automatically on setup or trigger)`,
  });

  // 4. Preroll daemon status
  try {
    const preroll = new PrerollClient({ cacheDir: config.cacheDir });
    const status = await preroll.status();
    rows.push({
      component: "preroll-daemon",
      status: status.daemonRunning ? "ok" : "info",
      detail: status.daemonRunning
        ? `running (${status.source}, buffered=${status.bufferedMs}ms)`
        : "not running (fallback direct mic capture will be used; start preroll_audio.py serve for 0ms lead-in)",
    });
  } catch (err) {
    rows.push({
      component: "preroll-daemon",
      status: "warn",
      detail: `could not probe preroll socket: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 5. Platform-specific checks
  if (platform === "linux") {
    const hasPwRecord = commandAvailable("pw-record");
    const hasFfmpeg = commandAvailable("ffmpeg");
    rows.push({
      component: "audio-capture",
      status: hasPwRecord || hasFfmpeg ? "ok" : "warn",
      detail: hasPwRecord
        ? "pw-record (PipeWire) available"
        : hasFfmpeg
          ? "ffmpeg available (install pipewire-utils for pw-record)"
          : "neither pw-record nor ffmpeg found in PATH",
    });

    const backend = detectDisplayBackend();
    if (backend === "wayland") {
      const hasWlCopy = commandAvailable("wl-copy");
      const hasWtype = commandAvailable("wtype");
      const hasYdotool = commandAvailable("ydotool");
      rows.push({
        component: "clipboard-paste",
        status: hasWlCopy && (hasWtype || hasYdotool) ? "ok" : "warn",
        detail: `wayland: wl-copy=${hasWlCopy ? "yes" : "no"}, wtype=${hasWtype ? "yes" : "no"}, ydotool=${hasYdotool ? "yes" : "no"}`,
      });
    } else if (backend === "x11") {
      const hasXclip = commandAvailable("xclip") || commandAvailable("xsel");
      const hasXdotool = commandAvailable("xdotool");
      rows.push({
        component: "clipboard-paste",
        status: hasXclip && hasXdotool ? "ok" : "warn",
        detail: `x11: clipboard=${hasXclip ? "yes" : "no"}, xdotool=${hasXdotool ? "yes" : "no"}`,
      });
    } else {
      rows.push({
        component: "clipboard-paste",
        status: "info",
        detail: "headless session (no WAYLAND_DISPLAY/DISPLAY set; paste tools checked when GUI is active)",
      });
    }

    const hasUv = commandAvailable("uv");
    const hasPython = commandAvailable("python3");
    const whisperHelper = join(selfDir, "linux", "transcribe_whisper.py");
    rows.push({
      component: "whisper-runner",
      status: existsSync(whisperHelper) && (hasUv || hasPython) ? "ok" : "warn",
      detail: `model=${linuxConfig.whisperModel}, uv=${hasUv ? "yes" : "no"}, python3=${hasPython ? "yes" : "no"}`,
    });

    const nvidiaCheck = spawnSync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], {
      encoding: "utf-8",
    });
    if (nvidiaCheck.status === 0 && nvidiaCheck.stdout.trim()) {
      rows.push({
        component: "gpu",
        status: "ok",
        detail: nvidiaCheck.stdout.trim().split("\n")[0]!,
      });
    } else {
      rows.push({
        component: "gpu",
        status: "info",
        detail: "no NVIDIA GPU detected via nvidia-smi (faster-whisper will use CPU int8 fallback)",
      });
    }

    const hyprSnippetPath = join(getUserCustomizationDir(home), "hyprland-dictation.conf");
    rows.push({
      component: "hyprland-binds",
      status: existsSync(hyprSnippetPath) ? "ok" : "info",
      detail: existsSync(hyprSnippetPath)
        ? `ready at ${hyprSnippetPath}`
        : "not generated yet (run 'Dictation.ts setup')",
    });
  } else {
    // macOS checks
    const wisprProfile = createWisprFlowProfile(home);
    const hasWispr = existsSync(wisprProfile.appPath);
    rows.push({
      component: "dictation-app",
      status: hasWispr ? "ok" : "info",
      detail: hasWispr
        ? `${wisprProfile.label} installed (${wisprProfile.appPath})`
        : `${wisprProfile.label} not found at ${wisprProfile.appPath} (install with: brew install --cask ${wisprProfile.cask})`,
    });

    const hasHistoryDb = existsSync(wisprProfile.history.dbPath);
    rows.push({
      component: "history-db",
      status: hasHistoryDb ? "ok" : "info",
      detail: hasHistoryDb
        ? `found ${wisprProfile.history.dbPath}`
        : `not created yet (${wisprProfile.history.dbPath})`,
    });

    const hammerspoonModule = join(selfDir, "macos", "hammerspoon", "dictation_keys.lua");
    const hasHammerspoonApp = existsSync("/Applications/Hammerspoon.app");
    rows.push({
      component: "hammerspoon",
      status: existsSync(hammerspoonModule) ? (hasHammerspoonApp ? "ok" : "info") : "fail",
      detail: hasHammerspoonApp
        ? `Hammerspoon installed; module at ${hammerspoonModule}`
        : `module ready at ${hammerspoonModule} (install Hammerspoon for Right Ctrl+J)`,
    });

    const sdPluginDir = join(defaultStreamDeckPluginsDir(home), "com.lifeos.dictation.sdPlugin");
    rows.push({
      component: "streamdeck-pedal",
      status: existsSync(sdPluginDir) ? "ok" : "info",
      detail: existsSync(sdPluginDir)
        ? `plugin installed at ${sdPluginDir}`
        : "Stream Deck plugin not installed yet (optional foot pedal; run 'Dictation.ts setup')",
    });
  }

  const hasFailures = rows.some((r) => r.status === "fail");
  return { platform, rows, hasFailures };
}

export function runSetup(
  options: { dryRun?: boolean; home?: string; platform?: DictationPlatform } = {},
): SetupReport {
  const dryRun = Boolean(options.dryRun);
  const home = options.home ?? (process.env.HOME ?? homedir());
  const platform = options.platform ?? detectPlatform();
  const selfDir = resolveSelfDir();
  const userDir = getUserCustomizationDir(home);
  const bunPath = resolveBunPath(home);
  const cliPath = resolve(selfDir, "Dictation.ts");

  const config = createDefaultConfig({ platform }, home);
  const linuxConfig = createDefaultLinuxConfig();
  const actions: SetupAction[] = [];
  const nextSteps: string[] = [];

  // Create cache and state directories (deduplicated)
  const requiredDirs = Array.from(
    new Set([config.cacheDir, dirname(config.statePath), dirname(config.logPath)]),
  );
  for (const dir of requiredDirs) {
    if (existsSync(dir)) {
      actions.push({ path: dir, action: "skipped-existing", detail: "directory exists" });
    } else if (dryRun) {
      actions.push({ path: dir, action: "would-create", detail: "would create directory" });
    } else {
      try {
        mkdirSync(dir, { recursive: true });
        actions.push({ path: dir, action: "created", detail: "created directory" });
      } catch (err) {
        actions.push({
          path: dir,
          action: "blocked",
          detail: `could not create directory: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Write user config.json if not present
  const userConfigContent =
    JSON.stringify(
      {
        config: {
          platform,
          tapThresholdMs: config.tapThresholdMs,
          prerollMs: config.prerollMs,
          ringBufferSeconds: config.ringBufferSeconds,
          newSessionCommand: config.newSessionCommand,
        },
        ...(platform === "linux" ? { linux: linuxConfig } : {}),
      },
      null,
      2,
    ) + "\n";

  actions.push(
    tryWriteFileSafely(
      join(userDir, "config.json"),
      userConfigContent,
      dryRun,
      "user dictation config",
    ),
  );

  if (platform === "macos") {
    actions.push(
      tryWriteFileSafely(
        join(userDir, "App.ts"),
        renderUserAppTemplate(),
        dryRun,
        "macOS App.ts profile (Wispr Flow)",
      ),
    );

    const sdPluginsParent = defaultStreamDeckPluginsDir(home);
    if (existsSync(sdPluginsParent)) {
      const sdResult = installStreamDeckPlugin({
        dryRun,
        targetPluginsDir: sdPluginsParent,
        bunPath,
        dictationCliPath: cliPath,
      });
      actions.push({
        path: sdResult.pluginDir,
        action: dryRun ? "would-create" : "created",
        detail: "Elgato Stream Deck Pedal plugin bundle",
      });
    } else {
      actions.push({
        path: sdPluginsParent,
        action: "skipped-existing",
        detail: "Elgato Stream Deck not installed yet (skipping plugin copy)",
      });
    }

    nextSteps.push(
      `Add to ~/.hammerspoon/init.lua: local d = dofile("${join(selfDir, "macos", "hammerspoon", "dictation_keys.lua")}"); d.setup({ bunPath = "${bunPath}", dictationScript = "${cliPath}" }); d.start()`,
      "Grant Accessibility and Input Monitoring permissions to Hammerspoon and Wispr Flow in System Settings.",
      "Optional: assign Stream Deck Pedal buttons to Dictate (tap or hold), New Claude Session (with preroll), and Cancel Dictation.",
    );
  } else {
    const hyprSnippet = generateHyprlandConfig({
      bunPath,
      dictationCliPath: cliPath,
      pedalDictateKey: linuxConfig.pedalKeys.dictate,
      pedalNewSessionKey: linuxConfig.pedalKeys.newSession,
      pedalCancelKey: linuxConfig.pedalKeys.cancel,
    });
    const hyprPath = join(userDir, "hyprland-dictation.conf");
    actions.push(
      tryWriteFileSafely(hyprPath, hyprSnippet, dryRun, "Hyprland/Omarchy keybindings"),
    );

    const unitContent = generateSystemdUserUnit({
      pythonPath: "/usr/bin/python3",
      prerollScriptPath: resolve(selfDir, "preroll_audio.py"),
      cacheDir: config.cacheDir,
      ringSeconds: config.ringBufferSeconds,
    });
    const systemdDir = join(home, ".config", "systemd", "user");
    const unitPath = join(systemdDir, "com.lifeos.dictation-preroll.service");
    actions.push(
      tryWriteFileSafely(unitPath, unitContent, dryRun, "systemd --user preroll service"),
    );

    nextSteps.push(
      `Include keybinds in ~/.config/hypr/bindings.conf: source = ${hyprPath}`,
      "Enable preroll daemon: systemctl --user daemon-reload && systemctl --user enable --now com.lifeos.dictation-preroll.service",
      "Reload Hyprland config: hyprctl reload",
    );
  }

  return { platform, dryRun, actions, nextSteps };
}

export async function runTrigger(
  event: DictationEvent,
  options: {
    dryRun?: boolean;
    nowMs?: number;
    home?: string;
    platform?: DictationPlatform;
  } = {},
): Promise<{
  transition: TransitionResult;
  executed: boolean;
  errors: string[];
}> {
  const { config, linuxConfig } = loadUserConfig({
    home: options.home,
    platform: options.platform,
  });

  const snapshot = loadSnapshot(config.statePath);
  const logger = createFileLogger(config.logPath);
  const nowMs = options.nowMs ?? Date.now();

  const machine = new DictationStateMachine(config, {
    now: () => nowMs,
    logger: options.dryRun ? undefined : logger,
    initialSnapshot: snapshot,
  });

  const transition = machine.handleEvent(event, nowMs);

  if (!options.dryRun) {
    saveSnapshot(config.statePath, machine.getSnapshot());
  }

  if (config.platform === "macos") {
    const res = await executeMacosActions(
      transition.actions,
      config,
      createWisprFlowProfile(options.home),
      { dryRun: options.dryRun },
    );
    return { transition, executed: !options.dryRun, errors: res.errors };
  }

  const res = await executeLinuxActions(transition.actions, config, linuxConfig, {
    dryRun: options.dryRun,
  });
  return { transition, executed: !options.dryRun, errors: res.errors };
}

export function formatCheckReport(report: CheckReport): string {
  const lines = report.rows.map((row) => {
    const badge = row.status.padEnd(4, " ");
    const name = row.component.padEnd(16, " ");
    return `[${badge}] ${name} ${row.detail}`;
  });
  return lines.join("\n");
}

function printUsage(): void {
  console.log(`LifeOS Desktop Dictation CLI

Usage:
  bun LIFEOS/DICTATION/Dictation.ts check [--json]
  bun LIFEOS/DICTATION/Dictation.ts setup [--dry-run]
  bun LIFEOS/DICTATION/Dictation.ts trigger <down|up|tap|new-session|cancel> [--dry-run] [--now <ms>]
  bun LIFEOS/DICTATION/Dictation.ts status
  bun LIFEOS/DICTATION/Dictation.ts hyprland-snippet
`);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    printUsage();
    return 0;
  }

  if (cmd === "check") {
    const report = await runCheck();
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatCheckReport(report));
    }
    return report.hasFailures ? 1 : 0;
  }

  if (cmd === "setup") {
    const dryRun = args.includes("--dry-run");
    const report = runSetup({ dryRun });
    const modeLabel = report.dryRun ? " (dry-run)" : "";
    console.log(`LifeOS Dictation setup for ${report.platform}${modeLabel}:`);
    for (const item of report.actions) {
      console.log(`  [${item.action}] ${item.path} (${item.detail})`);
    }
    if (report.nextSteps.length > 0) {
      console.log("\nNext steps:");
      for (const step of report.nextSteps) {
        console.log(`  - ${step}`);
      }
    }
    return report.actions.some((a) => a.action === "blocked") ? 1 : 0;
  }

  if (cmd === "trigger") {
    const rawEvent = args[1] as DictationEvent | undefined;
    if (!rawEvent || !VALID_TRIGGER_EVENTS.includes(rawEvent)) {
      console.error(
        `Invalid trigger event "${String(rawEvent)}". Expected one of: ${VALID_TRIGGER_EVENTS.join(", ")}`,
      );
      return 2;
    }
    const dryRun = args.includes("--dry-run");
    const nowIdx = args.indexOf("--now");
    const nowMs = nowIdx >= 0 ? Number(args[nowIdx + 1]) : undefined;
    const outcome = await runTrigger(rawEvent, {
      dryRun,
      nowMs: Number.isFinite(nowMs) ? nowMs : undefined,
    });
    console.log(
      `${outcome.transition.from}->${outcome.transition.to} actions=[${outcome.transition.actions.join(",")}] enter=${outcome.transition.sendEnter}`,
    );
    if (outcome.errors.length > 0) {
      for (const err of outcome.errors) {
        console.error(`warn: ${err}`);
      }
    }
    return outcome.errors.length > 0 ? 1 : 0;
  }

  if (cmd === "status") {
    const { config } = loadUserConfig();
    const snap = loadSnapshot(config.statePath);
    const preroll = new PrerollClient({ cacheDir: config.cacheDir });
    const prerollStatus = await preroll.status();
    console.log(
      JSON.stringify(
        {
          platform: config.platform,
          state: snap.state,
          pressedAt: snap.pressedAt,
          recordingStartedAt: snap.recordingStartedAt,
          preroll: prerollStatus,
          logPath: config.logPath,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === "hyprland-snippet") {
    const home = process.env.HOME ?? homedir();
    const { linuxConfig } = loadUserConfig({ home, platform: "linux" });
    console.log(
      generateHyprlandConfig({
        bunPath: resolveBunPath(home),
        dictationCliPath: resolve(resolveSelfDir(), "Dictation.ts"),
        pedalDictateKey: linuxConfig.pedalKeys.dictate,
        pedalNewSessionKey: linuxConfig.pedalKeys.newSession,
        pedalCancelKey: linuxConfig.pedalKeys.cancel,
      }),
    );
    return 0;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  return 2;
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}
