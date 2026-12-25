/**
 * macos/App.template.ts
 *
 * Typed configuration template for macOS dictation apps and keyboard layers.
 * Copied to ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/App.ts during setup
 * so users can customize their dictation engine, microphone routing, and
 * hotkey layer without modifying LifeOS SYSTEM files.
 */

import { homedir } from "node:os";
import { join } from "node:path";

export type DictationEngine = "wispr" | "superwhisper" | "mlx-whisper" | "custom";

export interface KeyboardLayer {
  /** Human-readable name for the shortcut layer. */
  name: string;
  /** Primary dictation trigger shortcut (supports tap < 400ms vs hold >= 400ms). */
  dictate: {
    modifier: "rightCtrl" | "leftCtrl" | "rightOption" | "fn";
    key: string;
  };
  /** Shortcut that opens a new Claude Code / Herdr session with preroll active. */
  newSession: {
    modifiers: string[];
    key: string;
  };
  /** Shortcut that cancels an active recording without pasting. */
  cancel: {
    modifiers: string[];
    key: string;
  };
  /** Threshold separating short tap (monologue) from hold (paste + Enter). */
  tapThresholdMs: number;
}

export interface HistoryDbConfig {
  /** Path to the dictation app's SQLite history database. */
  dbPath: string;
  /** Table inspected to verify that a newly transcribed entry has landed. */
  table: string;
  /** Timestamp column used to detect entries newer than the stop timestamp. */
  timestampColumn: string;
  /** Text column containing the transcribed output. */
  textColumn: string;
  /** Poll interval in milliseconds while waiting for paste completion. */
  pollIntervalMs: number;
  /** Maximum wait before timing out without pressing Enter. */
  timeoutMs: number;
}

export interface MicSettingConfig {
  /** Whether to activate DictationPreroll (~30ms mic open / rolling buffer). */
  prerollEnabled: boolean;
  /** Target preroll audio lead-in in milliseconds. */
  prerollMs: number;
  /** Expected mic wake latency in milliseconds. */
  wakeLatencyMs: number;
  /** Preferred input device name (null uses macOS default input). */
  preferredInputDevice: string | null;
  /** Optional BlackHole loopback device name when feeding preroll into a GUI app. */
  loopbackDevice: string | null;
}

export interface DictationAppConfig {
  label: string;
  cask: string;
  engine: DictationEngine;
  bundleId: string;
  appPath: string;
  /** Native hotkey pressed/released to control the app (AppleScript / CGEvent). */
  appHotkey: {
    keyCode: number;
    modifiers: string[];
    toggleMode: "double-tap" | "press-release" | "hotkey";
  };
  history: HistoryDbConfig;
  micSetting: MicSettingConfig;
  keyboardLayer: KeyboardLayer;
  /** Command used by the New Session pedal to open a fresh terminal/Herdr tab. */
  newSessionCommand: string;
}

export function createWisprFlowProfile(
  home: string = process.env.HOME ?? homedir(),
): DictationAppConfig {
  return {
    label: "Wispr Flow",
    cask: "wispr-flow",
    engine: "wispr",
    bundleId: "com.wispr.flow",
    appPath: "/Applications/Wispr Flow.app",
    appHotkey: {
      // macOS Fn / Globe key (keyCode 63) is Wispr Flow's default push-to-talk key.
      keyCode: 63,
      modifiers: [],
      toggleMode: "press-release",
    },
    history: {
      dbPath: join(home, "Library", "Application Support", "Wispr Flow", "flow.sqlite"),
      table: "History",
      timestampColumn: "timestamp",
      textColumn: "formattedText",
      pollIntervalMs: 80,
      timeoutMs: 8000,
    },
    micSetting: {
      prerollEnabled: true,
      prerollMs: 350,
      wakeLatencyMs: 30,
      preferredInputDevice: null,
      loopbackDevice: "BlackHole 2ch",
    },
    keyboardLayer: {
      name: "Hammerspoon Right Ctrl+J",
      dictate: {
        modifier: "rightCtrl",
        key: "j",
      },
      newSession: {
        modifiers: ["rightCtrl", "shift"],
        key: "j",
      },
      cancel: {
        modifiers: ["rightCtrl"],
        key: "escape",
      },
      tapThresholdMs: 400,
    },
    newSessionCommand: "open -na Ghostty",
  };
}

export const WISPR_FLOW_PROFILE: DictationAppConfig = createWisprFlowProfile();

export const DEFAULT_MACOS_APP_CONFIG: DictationAppConfig = WISPR_FLOW_PROFILE;

export function renderUserAppTemplate(): string {
  return `/**
 * User macOS Dictation configuration.
 * Customize this file freely; LifeOS upgrades will never overwrite it.
 */

import {
  createWisprFlowProfile,
  type DictationAppConfig,
} from "../../../../LIFEOS/DICTATION/macos/App.template";

export const APP_CONFIG: DictationAppConfig = {
  ...createWisprFlowProfile(),
  // Example overrides:
  // newSessionCommand: "open -na Ghostty",
  // keyboardLayer: { ...createWisprFlowProfile().keyboardLayer, tapThresholdMs: 400 },
};

export default APP_CONFIG;
`;
}
