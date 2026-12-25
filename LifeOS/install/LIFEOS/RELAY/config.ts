import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type RelayTransport = "linq" | "telegram" | "both";
export type GuardScope = "strict" | "narrow";
export type WhisperBackend = "auto" | "mlx" | "faster-whisper" | "whisper-cli";
export type WhisperLanguage = "auto" | "no" | "en";
export type WhisperDevice = "auto" | "cuda" | "cpu";

export interface WhisperConfig {
  backend: WhisperBackend;
  model: string;
  language: WhisperLanguage;
  device: WhisperDevice;
}

export interface ClaudeConfig {
  binary: string;
  timeoutMs: number;
  maxTurns: number;
  progressFirstMs: number;
  progressIntervalMs: number;
  maxProgressUpdates: number;
  workingDirectory?: string;
}

export interface WorkerConfig {
  url: string;
  pollIntervalMs: number;
  tokenFile: string;
  linqApiKeyFile?: string;
  linqFromNumber?: string;
}

export interface TelegramConfig {
  botTokenFile: string;
  allowedChatIds: string[];
  pollTimeoutSeconds?: number;
}

export interface VoiceReplyConfig {
  enabled: boolean;
  maxSentences: number;
}

export interface RelayConfig {
  transport: RelayTransport;
  allowedSenders: string[];
  guardScope: GuardScope;
  whisper: WhisperConfig;
  claude: ClaudeConfig;
  worker?: WorkerConfig;
  telegram?: TelegramConfig;
  voiceReply: VoiceReplyConfig;
  stateDir: string;
  cacheDir: string;
}

export const DEFAULT_CONFIG_PATH = "~/.claude/LIFEOS/USER/RELAY/config.json";
export const DEFAULT_STATE_DIR = "~/.claude/LIFEOS/USER/RELAY/state";
export const DEFAULT_CACHE_DIR = "~/.cache/lifeos-relay";

const VALID_TRANSPORTS = new Set<RelayTransport>(["linq", "telegram", "both"]);
const VALID_GUARD_SCOPES = new Set<GuardScope>(["strict", "narrow"]);
const VALID_WHISPER_BACKENDS = new Set<WhisperBackend>([
  "auto",
  "mlx",
  "faster-whisper",
  "whisper-cli",
]);
const VALID_WHISPER_LANGUAGES = new Set<WhisperLanguage>(["auto", "no", "en"]);
const VALID_WHISPER_DEVICES = new Set<WhisperDevice>(["auto", "cuda", "cpu"]);

export class RelayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayConfigError";
  }
}

export function expandHome(inputPath: string): string {
  const home = homedir();
  return inputPath
    .replace(/^\$HOME(?=\/|$)/, home)
    .replace(/^\$\{HOME\}(?=\/|$)/, home)
    .replace(/^~(?=\/|$)/, home);
}

export function resolveConfigPath(explicitPath?: string): string {
  const raw =
    explicitPath ||
    process.env.LIFEOS_RELAY_CONFIG ||
    DEFAULT_CONFIG_PATH;
  return resolve(expandHome(raw));
}

export function resolveStateDir(explicitDir?: string): string {
  const raw =
    explicitDir ||
    process.env.LIFEOS_RELAY_STATE_DIR ||
    DEFAULT_STATE_DIR;
  return resolve(expandHome(raw));
}

export function resolveCacheDir(explicitDir?: string): string {
  const raw =
    explicitDir ||
    process.env.LIFEOS_RELAY_CACHE_DIR ||
    DEFAULT_CACHE_DIR;
  return resolve(expandHome(raw));
}

/**
 * Normalize an E.164 phone number or numeric Telegram ID for consistent comparison.
 */
export function normalizeSenderId(raw: string | number): string {
  const text = String(raw).trim();
  if (!text) return "";
  if (text.startsWith("+")) {
    return "+" + text.slice(1).replace(/[\s\-().]/g, "");
  }
  if (/^\d+$/.test(text)) {
    return text;
  }
  return text.toLowerCase();
}

export function isValidSenderId(normalized: string): boolean {
  if (!normalized) return false;
  // E.164 phone number: + followed by 7 to 15 digits
  if (/^\+\d{7,15}$/.test(normalized)) return true;
  // Telegram numeric user ID (positive integer, 5 to 15 digits)
  if (/^\d{5,15}$/.test(normalized)) return true;
  return false;
}

export function isSenderAllowed(
  config: Pick<RelayConfig, "allowedSenders">,
  senderId: string | number,
): boolean {
  const normalized = normalizeSenderId(senderId);
  if (!normalized) return false;
  return config.allowedSenders.some(
    (allowed) => normalizeSenderId(allowed) === normalized,
  );
}

export function readSecretFile(filePath: string, label: string): string {
  const resolved = resolve(expandHome(filePath));
  if (!existsSync(resolved)) {
    throw new RelayConfigError(
      `Missing secret file for ${label}: ${resolved}. Create it with chmod 600 and put only the token inside.`,
    );
  }
  const value = readFileSync(resolved, "utf-8").trim();
  if (!value) {
    throw new RelayConfigError(
      `Secret file for ${label} is empty: ${resolved}`,
    );
  }
  return value;
}

function assertNoInlineSecrets(raw: Record<string, unknown>): void {
  const forbidden: Array<[string, unknown]> = [
    ["worker.token", (raw.worker as Record<string, unknown> | undefined)?.token],
    ["worker.apiToken", (raw.worker as Record<string, unknown> | undefined)?.apiToken],
    ["worker.linqApiKey", (raw.worker as Record<string, unknown> | undefined)?.linqApiKey],
    ["telegram.botToken", (raw.telegram as Record<string, unknown> | undefined)?.botToken],
    ["telegram.token", (raw.telegram as Record<string, unknown> | undefined)?.token],
  ];

  for (const [field, value] of forbidden) {
    if (typeof value === "string" && value.trim().length > 0) {
      throw new RelayConfigError(
        `Inline secret detected in "${field}". Store secrets in a separate chmod 600 file and reference it via tokenFile/botTokenFile instead.`,
      );
    }
  }
}

export function validateConfig(
  rawInput: unknown,
  configPath?: string,
): RelayConfig {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    throw new RelayConfigError("Relay config must be a JSON object.");
  }

  const raw = rawInput as Record<string, unknown>;
  assertNoInlineSecrets(raw);

  const transport = (raw.transport ?? "telegram") as RelayTransport;
  if (!VALID_TRANSPORTS.has(transport)) {
    throw new RelayConfigError(
      `Invalid transport "${String(raw.transport)}". Expected one of: linq, telegram, both.`,
    );
  }

  if (!Array.isArray(raw.allowedSenders) || raw.allowedSenders.length === 0) {
    throw new RelayConfigError(
      "allowedSenders must be a non-empty array of owner phone numbers (E.164) and/or Telegram user IDs.",
    );
  }

  const allowedSenders: string[] = [];
  for (const entry of raw.allowedSenders) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      throw new RelayConfigError(
        `Invalid allowedSenders entry: ${JSON.stringify(entry)}`,
      );
    }
    const normalized = normalizeSenderId(entry);
    if (!isValidSenderId(normalized)) {
      throw new RelayConfigError(
        `Invalid sender ID "${String(entry)}" in allowedSenders. Use E.164 format (+4712345678) or a numeric Telegram user ID.`,
      );
    }
    if (!allowedSenders.includes(normalized)) {
      allowedSenders.push(normalized);
    }
  }

  const guardScope = (raw.guardScope ?? "strict") as GuardScope;
  if (!VALID_GUARD_SCOPES.has(guardScope)) {
    throw new RelayConfigError(
      `Invalid guardScope "${String(raw.guardScope)}". Expected "strict" or "narrow".`,
    );
  }

  const rawWhisper = (raw.whisper ?? {}) as Record<string, unknown>;
  const whisperBackend = (rawWhisper.backend ?? "auto") as WhisperBackend;
  if (!VALID_WHISPER_BACKENDS.has(whisperBackend)) {
    throw new RelayConfigError(
      `Invalid whisper.backend "${String(rawWhisper.backend)}". Expected auto, mlx, faster-whisper, or whisper-cli.`,
    );
  }
  const whisperLanguage = (rawWhisper.language ?? "auto") as WhisperLanguage;
  if (!VALID_WHISPER_LANGUAGES.has(whisperLanguage)) {
    throw new RelayConfigError(
      `Invalid whisper.language "${String(rawWhisper.language)}". Expected auto, no, or en.`,
    );
  }
  const whisperDevice = (rawWhisper.device ?? "auto") as WhisperDevice;
  if (!VALID_WHISPER_DEVICES.has(whisperDevice)) {
    throw new RelayConfigError(
      `Invalid whisper.device "${String(rawWhisper.device)}". Expected auto, cuda, or cpu.`,
    );
  }
  const whisperModel =
    typeof rawWhisper.model === "string" && rawWhisper.model.trim()
      ? rawWhisper.model.trim()
      : "NbAiLab/nb-whisper-medium";

  const rawClaude = (raw.claude ?? {}) as Record<string, unknown>;
  const claude: ClaudeConfig = {
    binary:
      typeof rawClaude.binary === "string" && rawClaude.binary.trim()
        ? rawClaude.binary.trim()
        : "claude",
    timeoutMs: positiveInt(rawClaude.timeoutMs, 1_800_000, "claude.timeoutMs"),
    maxTurns: positiveInt(rawClaude.maxTurns, 40, "claude.maxTurns"),
    progressFirstMs: positiveInt(
      rawClaude.progressFirstMs,
      120_000,
      "claude.progressFirstMs",
    ),
    progressIntervalMs: positiveInt(
      rawClaude.progressIntervalMs,
      600_000,
      "claude.progressIntervalMs",
    ),
    maxProgressUpdates: nonNegativeInt(
      rawClaude.maxProgressUpdates,
      3,
      "claude.maxProgressUpdates",
    ),
    workingDirectory:
      typeof rawClaude.workingDirectory === "string" &&
      rawClaude.workingDirectory.trim()
        ? resolve(expandHome(rawClaude.workingDirectory.trim()))
        : undefined,
  };

  let worker: WorkerConfig | undefined;
  if (raw.worker !== undefined) {
    if (!raw.worker || typeof raw.worker !== "object" || Array.isArray(raw.worker)) {
      throw new RelayConfigError("worker must be an object.");
    }
    const w = raw.worker as Record<string, unknown>;
    if (typeof w.url !== "string" || !/^https?:\/\/.+/.test(w.url.trim())) {
      throw new RelayConfigError(
        "worker.url must be a valid http(s) URL (for example https://lifeos-relay-worker.<account>.workers.dev).",
      );
    }
    if (typeof w.tokenFile !== "string" || !w.tokenFile.trim()) {
      throw new RelayConfigError(
        "worker.tokenFile must point to a local secret file containing the Worker Bearer token.",
      );
    }
    worker = {
      url: w.url.trim().replace(/\/+$/, ""),
      pollIntervalMs: positiveInt(w.pollIntervalMs, 3000, "worker.pollIntervalMs"),
      tokenFile: resolve(expandHome(w.tokenFile.trim())),
      linqApiKeyFile:
        typeof w.linqApiKeyFile === "string" && w.linqApiKeyFile.trim()
          ? resolve(expandHome(w.linqApiKeyFile.trim()))
          : undefined,
      linqFromNumber:
        typeof w.linqFromNumber === "string" && w.linqFromNumber.trim()
          ? normalizeSenderId(w.linqFromNumber)
          : undefined,
    };
  }

  let telegram: TelegramConfig | undefined;
  if (raw.telegram !== undefined) {
    if (!raw.telegram || typeof raw.telegram !== "object" || Array.isArray(raw.telegram)) {
      throw new RelayConfigError("telegram must be an object.");
    }
    const t = raw.telegram as Record<string, unknown>;
    if (typeof t.botTokenFile !== "string" || !t.botTokenFile.trim()) {
      throw new RelayConfigError(
        "telegram.botTokenFile must point to a local secret file containing the Telegram bot token.",
      );
    }
    if (!Array.isArray(t.allowedChatIds) || t.allowedChatIds.length === 0) {
      throw new RelayConfigError(
        "telegram.allowedChatIds must be a non-empty array of numeric chat IDs.",
      );
    }
    const allowedChatIds = t.allowedChatIds.map((id) => {
      const s = String(id).trim();
      if (!/^-?\d+$/.test(s)) {
        throw new RelayConfigError(
          `Invalid telegram.allowedChatIds entry "${s}". Must be a numeric chat ID.`,
        );
      }
      return s;
    });
    telegram = {
      botTokenFile: resolve(expandHome(t.botTokenFile.trim())),
      allowedChatIds,
      pollTimeoutSeconds: positiveInt(
        t.pollTimeoutSeconds,
        25,
        "telegram.pollTimeoutSeconds",
      ),
    };
  }

  if ((transport === "linq" || transport === "both") && !worker) {
    throw new RelayConfigError(
      `transport="${transport}" requires a valid "worker" configuration block.`,
    );
  }
  if ((transport === "telegram" || transport === "both") && !telegram) {
    throw new RelayConfigError(
      `transport="${transport}" requires a valid "telegram" configuration block.`,
    );
  }

  const rawVoice = (raw.voiceReply ?? {}) as Record<string, unknown>;
  const voiceReply: VoiceReplyConfig = {
    enabled: Boolean(rawVoice.enabled ?? false),
    maxSentences: positiveInt(rawVoice.maxSentences, 2, "voiceReply.maxSentences"),
  };

  const defaultState = configPath
    ? join(dirname(configPath), "state")
    : resolveStateDir();
  const stateDir =
    typeof raw.stateDir === "string" && raw.stateDir.trim()
      ? resolve(expandHome(raw.stateDir.trim()))
      : process.env.LIFEOS_RELAY_STATE_DIR
        ? resolveStateDir()
        : defaultState;

  const cacheDir =
    typeof raw.cacheDir === "string" && raw.cacheDir.trim()
      ? resolve(expandHome(raw.cacheDir.trim()))
      : resolveCacheDir();

  return {
    transport,
    allowedSenders,
    guardScope,
    whisper: {
      backend: whisperBackend,
      model: whisperModel,
      language: whisperLanguage,
      device: whisperDevice,
    },
    claude,
    worker,
    telegram,
    voiceReply,
    stateDir,
    cacheDir,
  };
}

function positiveInt(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new RelayConfigError(`${field} must be a positive integer.`);
  }
  return value;
}

function nonNegativeInt(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RelayConfigError(`${field} must be a non-negative integer.`);
  }
  return value;
}

export function loadConfig(explicitPath?: string): {
  config: RelayConfig;
  configPath: string;
} {
  const configPath = resolveConfigPath(explicitPath);
  if (!existsSync(configPath)) {
    throw new RelayConfigError(
      `Relay config not found at ${configPath}. Run "bun RELAY/bridge/Install.ts init" or copy config.example.json to ${configPath}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (err) {
    throw new RelayConfigError(
      `Failed to parse JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    config: validateConfig(parsed, configPath),
    configPath,
  };
}
