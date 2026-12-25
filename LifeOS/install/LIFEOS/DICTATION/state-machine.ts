/**
 * state-machine.ts
 *
 * Platform-independent state machine for LifeOS desktop dictation.
 * Supports two-mode trigger semantics (short tap = monologue without Enter,
 * hold >= tapThresholdMs = paste + automatic Enter), instant preroll for new
 * sessions, clean cancel, persistent cross-process snapshots, and structured logging.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

export type DictationPlatform = "macos" | "linux";

export type DictationState = "idle" | "pressing" | "monologue" | "hold" | "new-session";

export type DictationEvent = "down" | "up" | "tap" | "new-session" | "cancel";

export type DictationAction =
  | "start-recording"
  | "start-preroll"
  | "open-new-session"
  | "stop-and-paste"
  | "stop-paste-and-enter"
  | "cancel-recording"
  | "noop";

export interface DictationConfig {
  platform: DictationPlatform;
  tapThresholdMs: number;
  prerollMs: number;
  ringBufferSeconds: number;
  pasteSettleTimeoutMs: number;
  postPasteEnterDelayMs: number;
  cacheDir: string;
  statePath: string;
  logPath: string;
  /** Command used to launch a fresh Claude Code / Herdr session. */
  newSessionCommand: string;
}

export interface DictationSnapshot {
  state: DictationState;
  pressedAt: number | null;
  recordingStartedAt: number | null;
  pendingStop: boolean;
  lastEvent: DictationEvent | null;
  lastTransitionAt: number | null;
}

export interface TransitionResult {
  event: DictationEvent;
  from: DictationState;
  to: DictationState;
  actions: DictationAction[];
  sendEnter: boolean;
  pressDurationMs: number | null;
  timestampMs: number;
  note: string;
}

export interface DictationLogEntry {
  timestamp: string;
  event: DictationEvent;
  from: DictationState;
  to: DictationState;
  actions: DictationAction[];
  sendEnter: boolean;
  pressDurationMs: number | null;
  note: string;
}

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
}

export function detectPlatform(nodePlatform: string = process.platform): DictationPlatform {
  return nodePlatform === "darwin" ? "macos" : "linux";
}

export function getDefaultPaths(
  platform: DictationPlatform = detectPlatform(),
  home: string = process.env.HOME ?? homedir(),
): Pick<DictationConfig, "cacheDir" | "statePath" | "logPath"> {
  const cacheDir = join(home, ".cache", "lifeos-dictation");
  if (platform === "macos") {
    return {
      cacheDir,
      statePath: join(home, "Library", "Application Support", "LifeOS", "dictation-state.json"),
      logPath: join(home, "Library", "Logs", "DictationPedal.log"),
    };
  }
  const stateHome = process.env.XDG_STATE_HOME || join(home, ".local", "state");
  return {
    cacheDir,
    statePath: join(stateHome, "lifeos-dictation", "state.json"),
    logPath: join(stateHome, "lifeos-dictation", "dictation.log"),
  };
}

export function createDefaultConfig(
  overrides: Partial<DictationConfig> = {},
  home: string = process.env.HOME ?? homedir(),
): DictationConfig {
  const platform = overrides.platform ?? detectPlatform();
  const paths = getDefaultPaths(platform, home);
  return {
    platform,
    tapThresholdMs: 400,
    prerollMs: 350,
    ringBufferSeconds: 2,
    pasteSettleTimeoutMs: 8000,
    postPasteEnterDelayMs: 120,
    cacheDir: paths.cacheDir,
    statePath: paths.statePath,
    logPath: paths.logPath,
    newSessionCommand: platform === "macos" ? "open -na Ghostty" : "herdr new",
    ...overrides,
  };
}

export function validateConfig(config: Partial<DictationConfig>): ConfigValidationResult {
  const errors: string[] = [];

  if (config.platform !== "macos" && config.platform !== "linux") {
    errors.push(`platform must be "macos" or "linux" (received: ${String(config.platform)})`);
  }

  if (
    typeof config.tapThresholdMs !== "number" ||
    !Number.isFinite(config.tapThresholdMs) ||
    config.tapThresholdMs < 100 ||
    config.tapThresholdMs > 2000
  ) {
    errors.push(`tapThresholdMs must be a number between 100 and 2000 (received: ${String(config.tapThresholdMs)})`);
  }

  if (
    typeof config.prerollMs !== "number" ||
    !Number.isFinite(config.prerollMs) ||
    config.prerollMs < 0 ||
    config.prerollMs > 2000
  ) {
    errors.push(`prerollMs must be a number between 0 and 2000 (received: ${String(config.prerollMs)})`);
  }

  if (
    typeof config.ringBufferSeconds !== "number" ||
    !Number.isFinite(config.ringBufferSeconds) ||
    config.ringBufferSeconds < 1 ||
    config.ringBufferSeconds > 10
  ) {
    errors.push(
      `ringBufferSeconds must be a number between 1 and 10 (received: ${String(config.ringBufferSeconds)})`,
    );
  }

  if (
    typeof config.prerollMs === "number" &&
    typeof config.ringBufferSeconds === "number" &&
    config.prerollMs > config.ringBufferSeconds * 1000
  ) {
    errors.push("prerollMs cannot exceed ringBufferSeconds * 1000");
  }

  if (
    typeof config.pasteSettleTimeoutMs !== "number" ||
    !Number.isFinite(config.pasteSettleTimeoutMs) ||
    config.pasteSettleTimeoutMs < 500 ||
    config.pasteSettleTimeoutMs > 60000
  ) {
    errors.push("pasteSettleTimeoutMs must be between 500 and 60000");
  }

  if (
    typeof config.postPasteEnterDelayMs !== "number" ||
    !Number.isFinite(config.postPasteEnterDelayMs) ||
    config.postPasteEnterDelayMs < 0 ||
    config.postPasteEnterDelayMs > 5000
  ) {
    errors.push("postPasteEnterDelayMs must be between 0 and 5000");
  }

  if (typeof config.cacheDir !== "string" || config.cacheDir.trim().length === 0) {
    errors.push("cacheDir must be a non-empty path");
  } else {
    const normalizedCache = resolve(config.cacheDir);
    if (normalizedCache === "/tmp" || normalizedCache.startsWith("/tmp/")) {
      errors.push("cacheDir must not reside under /tmp; use ~/.cache/lifeos-dictation");
    }
  }

  if (typeof config.statePath !== "string" || config.statePath.trim().length === 0) {
    errors.push("statePath must be a non-empty path");
  }

  if (typeof config.logPath !== "string" || config.logPath.trim().length === 0) {
    errors.push("logPath must be a non-empty path");
  }

  return { valid: errors.length === 0, errors };
}

export function createInitialSnapshot(): DictationSnapshot {
  return {
    state: "idle",
    pressedAt: null,
    recordingStartedAt: null,
    pendingStop: false,
    lastEvent: null,
    lastTransitionAt: null,
  };
}

export type LoggerFn = (entry: DictationLogEntry) => void;

export function createFileLogger(logPath: string): LoggerFn {
  return (entry: DictationLogEntry) => {
    mkdirSync(dirname(logPath), { recursive: true });
    const durationPart = entry.pressDurationMs !== null ? ` duration=${entry.pressDurationMs}ms` : "";
    const actionsPart = entry.actions.join(",");
    const line =
      `${entry.timestamp} event=${entry.event} ${entry.from}->${entry.to}` +
      `${durationPart} actions=[${actionsPart}] enter=${entry.sendEnter} note="${entry.note}"\n`;
    appendFileSync(logPath, line, "utf-8");
  };
}

export function loadSnapshot(statePath: string): DictationSnapshot {
  if (!existsSync(statePath)) {
    return createInitialSnapshot();
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as Partial<DictationSnapshot>;
    const validStates: DictationState[] = ["idle", "pressing", "monologue", "hold", "new-session"];
    const state = validStates.includes(parsed.state as DictationState)
      ? (parsed.state as DictationState)
      : "idle";
    return {
      state,
      pressedAt: typeof parsed.pressedAt === "number" ? parsed.pressedAt : null,
      recordingStartedAt: typeof parsed.recordingStartedAt === "number" ? parsed.recordingStartedAt : null,
      pendingStop: Boolean(parsed.pendingStop),
      lastEvent: parsed.lastEvent ?? null,
      lastTransitionAt: typeof parsed.lastTransitionAt === "number" ? parsed.lastTransitionAt : null,
    };
  } catch {
    return createInitialSnapshot();
  }
}

export function saveSnapshot(statePath: string, snapshot: DictationSnapshot): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf-8");
  renameSync(tempPath, statePath);
}

export class DictationStateMachine {
  private readonly config: DictationConfig;
  private readonly now: () => number;
  private readonly logger?: LoggerFn;
  private snapshot: DictationSnapshot;

  constructor(
    config: Partial<DictationConfig> = {},
    options: {
      now?: () => number;
      logger?: LoggerFn;
      initialSnapshot?: DictationSnapshot;
    } = {},
  ) {
    this.config = createDefaultConfig(config);
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
    this.snapshot = options.initialSnapshot
      ? { ...options.initialSnapshot }
      : createInitialSnapshot();
  }

  getSnapshot(): DictationSnapshot {
    return { ...this.snapshot };
  }

  getConfig(): DictationConfig {
    return { ...this.config };
  }

  /**
   * Promotes an active "pressing" state to "hold" once tapThresholdMs has elapsed.
   * Useful for live status indicators while the user is still holding the pedal/key.
   */
  tick(timestampMs: number = this.now()): DictationState {
    if (
      this.snapshot.state === "pressing" &&
      this.snapshot.pressedAt !== null &&
      timestampMs - this.snapshot.pressedAt >= this.config.tapThresholdMs
    ) {
      this.snapshot.state = "hold";
    }
    return this.snapshot.state;
  }

  handleEvent(event: DictationEvent, timestampMs: number = this.now()): TransitionResult {
    const from = this.snapshot.state;
    let to: DictationState = from;
    let actions: DictationAction[] = ["noop"];
    let sendEnter = false;
    let pressDurationMs: number | null = null;
    let note = "";

    if (event === "cancel") {
      if (from === "idle") {
        note = "cancel ignored while idle";
      } else {
        to = "idle";
        actions = ["cancel-recording"];
        note = `cancelled active dictation from ${from}`;
        this.snapshot.pressedAt = null;
        this.snapshot.recordingStartedAt = null;
        this.snapshot.pendingStop = false;
      }
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    if (event === "new-session") {
      if (from === "idle") {
        to = "new-session";
        actions = ["start-preroll", "open-new-session"];
        this.snapshot.recordingStartedAt = timestampMs;
        this.snapshot.pressedAt = null;
        this.snapshot.pendingStop = false;
        note = "started preroll buffer and launching new session";
      } else {
        note = `new-session ignored while in ${from}`;
      }
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    if (event === "tap") {
      if (from === "idle") {
        to = "monologue";
        actions = ["start-recording"];
        this.snapshot.recordingStartedAt = timestampMs;
        this.snapshot.pressedAt = null;
        this.snapshot.pendingStop = false;
        note = "short tap started monologue mode (paste without Enter)";
      } else if (from === "monologue" || from === "new-session") {
        to = "idle";
        actions = ["stop-and-paste"];
        sendEnter = false;
        this.snapshot.pressedAt = null;
        this.snapshot.recordingStartedAt = null;
        this.snapshot.pendingStop = false;
        note = `short tap finished ${from} (paste without Enter)`;
      } else {
        note = `tap ignored while in ${from}`;
      }
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    if (event === "down") {
      if (from === "idle") {
        to = "pressing";
        actions = ["start-recording"];
        this.snapshot.pressedAt = timestampMs;
        this.snapshot.recordingStartedAt = timestampMs;
        this.snapshot.pendingStop = false;
        note = "key/pedal pressed; started immediate recording";
      } else if (from === "pressing" || from === "hold") {
        // Ignore OS key-repeat events while already holding.
        this.tick(timestampMs);
        to = this.snapshot.state;
        note = "ignored key-repeat while pressing";
      } else if (from === "monologue" || from === "new-session") {
        if (!this.snapshot.pendingStop) {
          this.snapshot.pendingStop = true;
          this.snapshot.pressedAt = timestampMs;
          note = `stop press started during ${from}`;
        } else {
          note = `ignored key-repeat while stopping ${from}`;
        }
      }
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    // event === "up"
    if (from === "pressing" || from === "hold") {
      pressDurationMs =
        this.snapshot.pressedAt !== null ? Math.max(0, timestampMs - this.snapshot.pressedAt) : 0;

      if (from === "hold" || pressDurationMs >= this.config.tapThresholdMs) {
        to = "idle";
        actions = ["stop-paste-and-enter"];
        sendEnter = true;
        this.snapshot.pressedAt = null;
        this.snapshot.recordingStartedAt = null;
        this.snapshot.pendingStop = false;
        note = `hold release (${pressDurationMs}ms >= ${this.config.tapThresholdMs}ms); stop, paste and press Enter`;
      } else {
        to = "monologue";
        actions = ["noop"];
        sendEnter = false;
        this.snapshot.pressedAt = null;
        this.snapshot.pendingStop = false;
        note = `short click (${pressDurationMs}ms < ${this.config.tapThresholdMs}ms); latched into monologue mode`;
      }
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    if (from === "monologue") {
      if (!this.snapshot.pendingStop) {
        note = "stray key-up ignored during monologue";
        return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
      }
      pressDurationMs =
        this.snapshot.pressedAt !== null ? Math.max(0, timestampMs - this.snapshot.pressedAt) : 0;
      to = "idle";
      actions = ["stop-and-paste"];
      sendEnter = false;
      this.snapshot.pressedAt = null;
      this.snapshot.recordingStartedAt = null;
      this.snapshot.pendingStop = false;
      note = `stopped monologue (${pressDurationMs}ms); paste without Enter`;
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    if (from === "new-session") {
      if (!this.snapshot.pendingStop) {
        note = "stray key-up ignored during new-session";
        return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
      }
      pressDurationMs =
        this.snapshot.pressedAt !== null ? Math.max(0, timestampMs - this.snapshot.pressedAt) : 0;
      to = "idle";
      if (pressDurationMs >= this.config.tapThresholdMs) {
        actions = ["stop-paste-and-enter"];
        sendEnter = true;
        note = `finished new-session dictation with hold (${pressDurationMs}ms); paste and Enter`;
      } else {
        actions = ["stop-and-paste"];
        sendEnter = false;
        note = `finished new-session dictation with tap (${pressDurationMs}ms); paste without Enter`;
      }
      this.snapshot.pressedAt = null;
      this.snapshot.recordingStartedAt = null;
      this.snapshot.pendingStop = false;
      return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
    }

    // idle + up
    note = "up ignored while idle";
    return this.commit(event, from, to, actions, sendEnter, pressDurationMs, timestampMs, note);
  }

  private commit(
    event: DictationEvent,
    from: DictationState,
    to: DictationState,
    actions: DictationAction[],
    sendEnter: boolean,
    pressDurationMs: number | null,
    timestampMs: number,
    note: string,
  ): TransitionResult {
    this.snapshot.state = to;
    this.snapshot.lastEvent = event;
    this.snapshot.lastTransitionAt = timestampMs;

    const result: TransitionResult = {
      event,
      from,
      to,
      actions,
      sendEnter,
      pressDurationMs,
      timestampMs,
      note,
    };

    if (this.logger) {
      this.logger({
        timestamp: new Date(timestampMs).toISOString(),
        event,
        from,
        to,
        actions,
        sendEnter,
        pressDurationMs,
        note,
      });
    }

    return result;
  }
}
