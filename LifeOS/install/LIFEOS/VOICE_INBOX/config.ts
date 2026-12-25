import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";

export type WhisperBackendOption =
  | "auto"
  | "faster-whisper"
  | "mlx_whisper"
  | "whisper-cli";

export type VoiceMode = "auto" | "note" | "todo" | "blog";
export type ResolvedMode = "note" | "todo" | "blog" | "both";

export interface WhisperConfig {
  backend: WhisperBackendOption;
  model: string;
  language: string;
  device: "auto" | "cuda" | "cpu";
  computeType: "auto" | "float16" | "int8" | "int8_float16" | "float32";
  beamSize: number;
  pythonBinary: string;
  whisperCliBinary: string;
  whisperCliModelPath: string;
  ffmpegBinary: string;
  timeoutMs: number;
}

export interface ClaudeConfig {
  binary: string;
  model: string;
  timeoutMs: number;
  defaultMode: VoiceMode;
}

export interface StabilityConfig {
  waitMs: number;
  pollIntervalMs: number;
  maxWaitMs: number;
}

export interface RetryConfig {
  maxAttempts: number;
  delayMs: number;
}

export interface NotifyConfig {
  enabled: boolean;
  ntfyUrl: string;
  ntfyTopic: string;
  ntfyTokenEnv: string;
  telegramBotTokenEnv: string;
  telegramChatId: string;
  emailTo: string;
  emailCommand: string;
}

export interface HooksConfig {
  exportTodoIcs: boolean;
  icsDir: string;
  postProcessCommand: string;
}

export interface VoiceInboxConfig {
  inboxDir: string;
  outputDir: string;
  blogDir: string;
  archiveDir: string;
  errorDir: string;
  cacheDir: string;
  stateFile: string;
  watchFallbackIntervalMs: number;
  whisper: WhisperConfig;
  claude: ClaudeConfig;
  stability: StabilityConfig;
  retries: RetryConfig;
  notify: NotifyConfig;
  hooks: HooksConfig;
}

export type PartialVoiceInboxConfig = Partial<
  Omit<
    VoiceInboxConfig,
    "whisper" | "claude" | "stability" | "retries" | "notify" | "hooks"
  >
> & {
  whisper?: Partial<WhisperConfig>;
  claude?: Partial<ClaudeConfig>;
  stability?: Partial<StabilityConfig>;
  retries?: Partial<RetryConfig>;
  notify?: Partial<NotifyConfig>;
  hooks?: Partial<HooksConfig>;
};

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscriptionResult {
  text: string;
  language: string;
  durationSeconds: number;
  segments: TranscriptionSegment[];
  model: string;
  backend: string;
}

export interface ProcessedRecord {
  sha256: string;
  originalFilename: string;
  processedAt: string;
  mode: ResolvedMode;
  outputs: string[];
  archivePath: string | null;
  durationSeconds: number;
  language: string;
  backend: string;
}

export interface StateLedger {
  version: 1;
  updatedAt: string;
  items: Record<string, ProcessedRecord>;
}

export const SUPPORTED_AUDIO_EXTENSIONS = new Set<string>([
  ".m4a",
  ".mp3",
  ".wav",
  ".ogg",
  ".opus",
  ".flac",
  ".aac",
  ".webm",
  ".caf",
]);

const IGNORED_SUFFIXES = [
  ".tmp",
  ".part",
  ".partial",
  ".crdownload",
  ".icloud",
  ".syncthing",
  ".download",
];

export const VOICE_INBOX_DIR = dirname(new URL(import.meta.url).pathname);

export function expandHome(inputPath: string, home = homedir()): string {
  if (!inputPath) return inputPath;
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(home, inputPath.slice(2));
  }
  return inputPath;
}

export function getDefaultConfigPath(home = homedir()): string {
  const fromEnv = process.env.LIFEOS_VOICE_INBOX_CONFIG;
  if (fromEnv && fromEnv.trim().length > 0) {
    return resolve(expandHome(fromEnv.trim(), home));
  }
  return join(home, ".claude", "LIFEOS", "USER", "VOICE_INBOX", "config.json");
}

export function createDefaultConfig(home = homedir()): VoiceInboxConfig {
  const venvPython = join(
    home,
    ".local",
    "share",
    "lifeos-voice-inbox",
    ".venv",
    "bin",
    "python3"
  );

  return {
    inboxDir: join(home, "Opptak", "inn"),
    outputDir: join(home, "Opptak", "ut"),
    blogDir: join(home, "Opptak", "blogg"),
    archiveDir: join(home, "Opptak", "arkiv"),
    errorDir: join(home, "Opptak", "feil"),
    cacheDir: join(home, ".cache", "lifeos-voice-inbox"),
    stateFile: join(
      home,
      ".local",
      "state",
      "lifeos-voice-inbox",
      "processed.json"
    ),
    watchFallbackIntervalMs: 15_000,
    whisper: {
      backend: "auto",
      model: "NbAiLab/nb-whisper-medium",
      language: "auto",
      device: "auto",
      computeType: "auto",
      beamSize: 5,
      pythonBinary: existsSync(venvPython) ? venvPython : "python3",
      whisperCliBinary: "whisper-cli",
      whisperCliModelPath: "",
      ffmpegBinary: "ffmpeg",
      timeoutMs: 600_000,
    },
    claude: {
      binary: "claude",
      model: "",
      timeoutMs: 180_000,
      defaultMode: "auto",
    },
    stability: {
      waitMs: 2_000,
      pollIntervalMs: 500,
      maxWaitMs: 60_000,
    },
    retries: {
      maxAttempts: 2,
      delayMs: 3_000,
    },
    notify: {
      enabled: false,
      ntfyUrl: "",
      ntfyTopic: "",
      ntfyTokenEnv: "",
      telegramBotTokenEnv: "",
      telegramChatId: "",
      emailTo: "",
      emailCommand: "",
    },
    hooks: {
      exportTodoIcs: false,
      icsDir: join(home, "Opptak", "ut", "kalender"),
      postProcessCommand: "",
    },
  };
}

function expandPathField(value: string | undefined, fallback: string, home: string): string {
  if (!value || value.trim().length === 0) return fallback;
  return resolve(expandHome(value.trim(), home));
}

export function mergeConfig(
  base: VoiceInboxConfig,
  override: PartialVoiceInboxConfig,
  home = homedir()
): VoiceInboxConfig {
  return {
    inboxDir: expandPathField(override.inboxDir, base.inboxDir, home),
    outputDir: expandPathField(override.outputDir, base.outputDir, home),
    blogDir: expandPathField(override.blogDir, base.blogDir, home),
    archiveDir: expandPathField(override.archiveDir, base.archiveDir, home),
    errorDir: expandPathField(override.errorDir, base.errorDir, home),
    cacheDir: expandPathField(override.cacheDir, base.cacheDir, home),
    stateFile: expandPathField(override.stateFile, base.stateFile, home),
    watchFallbackIntervalMs:
      override.watchFallbackIntervalMs ?? base.watchFallbackIntervalMs,
    whisper: {
      ...base.whisper,
      ...(override.whisper ?? {}),
      pythonBinary: override.whisper?.pythonBinary
        ? expandHome(override.whisper.pythonBinary, home)
        : base.whisper.pythonBinary,
      whisperCliModelPath: override.whisper?.whisperCliModelPath
        ? expandHome(override.whisper.whisperCliModelPath, home)
        : base.whisper.whisperCliModelPath,
      ffmpegBinary: override.whisper?.ffmpegBinary
        ? expandHome(override.whisper.ffmpegBinary, home)
        : base.whisper.ffmpegBinary,
    },
    claude: {
      ...base.claude,
      ...(override.claude ?? {}),
    },
    stability: {
      ...base.stability,
      ...(override.stability ?? {}),
    },
    retries: {
      ...base.retries,
      ...(override.retries ?? {}),
    },
    notify: {
      ...base.notify,
      ...(override.notify ?? {}),
    },
    hooks: {
      ...base.hooks,
      ...(override.hooks ?? {}),
      icsDir: expandPathField(override.hooks?.icsDir, base.hooks.icsDir, home),
    },
  };
}

export function loadConfig(configPath?: string, home = homedir()): {
  config: VoiceInboxConfig;
  configPath: string;
  loadedFromDisk: boolean;
} {
  const defaults = createDefaultConfig(home);
  const resolvedPath = configPath
    ? resolve(expandHome(configPath, home))
    : getDefaultConfigPath(home);

  if (!existsSync(resolvedPath)) {
    return { config: defaults, configPath: resolvedPath, loadedFromDisk: false };
  }

  const raw = readFileSync(resolvedPath, "utf8");
  const parsed = JSON.parse(raw) as PartialVoiceInboxConfig;
  const merged = mergeConfig(defaults, parsed, home);

  return { config: merged, configPath: resolvedPath, loadedFromDisk: true };
}

export function ensureDirectories(config: VoiceInboxConfig): void {
  const dirs = [
    config.inboxDir,
    config.outputDir,
    config.blogDir,
    config.archiveDir,
    config.errorDir,
    config.cacheDir,
    dirname(config.stateFile),
  ];

  if (config.hooks.exportTodoIcs) {
    dirs.push(config.hooks.icsDir);
  }

  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
  }
}

export function isSupportedAudioFile(filePath: string): boolean {
  const name = basename(filePath);
  if (!name || name.startsWith(".")) return false;
  const lower = name.toLowerCase();
  if (lower.startsWith("~")) return false;
  if (IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  const ext = extname(lower);
  return SUPPORTED_AUDIO_EXTENSIONS.has(ext);
}

export function detectModeFromFilename(filePath: string): VoiceMode {
  const stem = basename(filePath, extname(filePath))
    .trim()
    .toLowerCase()
    .normalize("NFC");

  const prefixMatch = stem.match(/^([a-zæøå0-9]+)[\s_-]+/);
  const prefix = prefixMatch ? prefixMatch[1] : "";

  if (["blogg", "blog", "artikkel", "innlegg", "post"].includes(prefix)) {
    return "blog";
  }
  if (
    [
      "todo",
      "gjoremal",
      "gjøremål",
      "gjoremaal",
      "oppgave",
      "oppgaver",
      "task",
      "tasks",
    ].includes(prefix)
  ) {
    return "todo";
  }
  if (
    ["notat", "notater", "note", "notes", "mote", "møte", "logg", "dagbok"].includes(
      prefix
    )
  ) {
    return "note";
  }

  return "auto";
}

export function slugify(input: string, maxLength = 64): string {
  const replaced = input
    .toLowerCase()
    .replace(/æ/g, "ae")
    .replace(/ø/g, "o")
    .replace(/å/g, "a")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");

  return replaced || "opptak";
}

export function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  const buffer = readFileSync(filePath);
  hash.update(buffer);
  return hash.digest("hex");
}

export function atomicWriteFile(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }
}

export function redactSecrets(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/(bot)[0-9]{6,}:[A-Za-z0-9_-]{20,}/g, "$1[REDACTED]")
    .replace(/(token|secret|password|apikey|api_key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
}
