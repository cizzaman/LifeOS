#!/usr/bin/env bun
/**
 * 100% local audio transcription dispatcher for LifeOS Tex / Relay.
 *
 * Auto-selects the best local backend:
 *   - macOS Apple Silicon: mlx_whisper (NbAiLab/nb-whisper-medium-mlx or mlx-community/whisper-medium)
 *   - Linux (NVIDIA CUDA RTX 4070 Ti or CPU): nb_whisper_runner.py via local venv or uv run --with faster-whisper
 *   - Fallback: whisper-cli (whisper.cpp)
 *
 * Audio never leaves the machine and temporary files are stored under ~/.cache/lifeos-relay/.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHome, loadConfig, resolveCacheDir, type WhisperBackend, type WhisperConfig } from "../config";

export interface TranscriptionResult {
  text: string;
  language: string;
  languageProbability?: number;
  durationSeconds?: number;
  model: string;
  device: string;
  backend: Exclude<WhisperBackend, "auto">;
}

export interface RuntimeCapabilities {
  platform: NodeJS.Platform;
  arch: string;
  hasMlxWhisper: boolean;
  hasUv: boolean;
  hasPython: boolean;
  hasVenvPython: boolean;
  hasWhisperCli: boolean;
  hasFfmpeg: boolean;
}

const RUNNER_SCRIPT = join(dirname(resolve(import.meta.path)), "nb_whisper_runner.py");

function commandExists(cmd: string): boolean {
  const res = Bun.spawnSync(["which", cmd], { stdout: "ignore", stderr: "ignore" });
  return res.exitCode === 0;
}

export function resolveSharedGpuVenvPython(cacheDir = resolveCacheDir()): string | null {
  const candidates = [
    join(homedir(), ".local", "share", "lifeos-voice-inbox", ".venv", "bin", "python3"),
    join(homedir(), ".local", "share", "lifeos-voice-inbox", ".venv", "bin", "python"),
    join(cacheDir, "venv", "bin", "python3"),
    join(cacheDir, "venv", "bin", "python"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function probeCapabilities(cacheDir = resolveCacheDir()): RuntimeCapabilities {
  const venvPython = resolveSharedGpuVenvPython(cacheDir);
  return {
    platform: process.platform,
    arch: process.arch,
    hasMlxWhisper: commandExists("mlx_whisper"),
    hasUv: commandExists("uv"),
    hasPython: commandExists("python3"),
    hasVenvPython: venvPython !== null,
    hasWhisperCli: commandExists("whisper-cli") || commandExists("whisper-cpp"),
    hasFfmpeg: commandExists("ffmpeg"),
  };
}

export function detectWhisperBackend(
  requested: WhisperBackend,
  caps: RuntimeCapabilities,
): Exclude<WhisperBackend, "auto"> {
  if (requested !== "auto") {
    return requested;
  }

  if (caps.platform === "darwin" && caps.arch === "arm64" && caps.hasMlxWhisper) {
    return "mlx";
  }

  if (caps.hasVenvPython || caps.hasUv || caps.hasPython) {
    return "faster-whisper";
  }

  if (caps.hasMlxWhisper) {
    return "mlx";
  }

  if (caps.hasWhisperCli) {
    return "whisper-cli";
  }

  return "faster-whisper";
}

export function resolveMlxModel(model: string): string {
  const trimmed = model.trim();
  if (trimmed === "NbAiLab/nb-whisper-medium") {
    return "mlx-community/nb-whisper-medium-mlx";
  }
  if (trimmed === "medium") {
    return "mlx-community/whisper-medium-mlx";
  }
  if (trimmed === "small") {
    return "mlx-community/whisper-small-mlx";
  }
  return trimmed;
}

function runMlxWhisper(
  audioPath: string,
  config: WhisperConfig,
  cacheDir: string,
): TranscriptionResult {
  const outDir = join(cacheDir, "audio");
  mkdirSync(outDir, { recursive: true });
  const outName = `mlx-${crypto.randomUUID().slice(0, 12)}`;
  const mlxModel = resolveMlxModel(config.model);

  const args = [
    "mlx_whisper",
    audioPath,
    "--model",
    mlxModel,
    "--output-dir",
    outDir,
    "--output-format",
    "json",
    "--output-name",
    outName,
  ];
  if (config.language !== "auto") {
    args.push("--language", config.language);
  }

  const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
  const stderr = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0) {
    throw new Error(`mlx_whisper failed (exit ${proc.exitCode}): ${stderr.trim()}`);
  }

  const jsonPath = join(outDir, `${outName}.json`);
  try {
    const raw = JSON.parse(readFileSync(jsonPath, "utf-8")) as {
      text?: string;
      language?: string;
    };
    return {
      text: (raw.text || "").trim(),
      language: raw.language || (config.language === "auto" ? "unknown" : config.language),
      model: mlxModel,
      device: "apple-silicon",
      backend: "mlx",
    };
  } finally {
    if (existsSync(jsonPath)) {
      try {
        unlinkSync(jsonPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

function runFasterWhisper(
  audioPath: string,
  config: WhisperConfig,
  cacheDir: string,
  caps: RuntimeCapabilities,
): TranscriptionResult {
  const venvPython = resolveSharedGpuVenvPython(cacheDir);
  let cmd: string[];

  if (venvPython && caps.hasVenvPython) {
    cmd = [venvPython, RUNNER_SCRIPT];
  } else if (caps.hasUv) {
    cmd = ["uv", "run", "--quiet", "--with", "faster-whisper", "--with", "av<16", "python3", RUNNER_SCRIPT];
  } else {
    cmd = ["python3", RUNNER_SCRIPT];
  }

  cmd.push(
    "--input",
    audioPath,
    "--model",
    config.model,
    "--language",
    config.language,
    "--device",
    config.device,
    "--cache-dir",
    cacheDir,
  );

  const proc = Bun.spawnSync(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      LIFEOS_RELAY_CACHE_DIR: cacheDir,
    },
  });

  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();

  if (proc.exitCode !== 0) {
    throw new Error(
      `faster-whisper transcription failed (exit ${proc.exitCode}): ${stderr || stdout}`,
    );
  }

  // Extract the last JSON line in case dependencies logged anything to stdout
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  const jsonLine = lines[lines.length - 1];
  if (!jsonLine) {
    throw new Error(`faster-whisper returned unexpected output: ${stdout}`);
  }

  const parsed = JSON.parse(jsonLine) as {
    text?: string;
    language?: string;
    language_probability?: number;
    duration_seconds?: number;
    model?: string;
    device?: string;
  };

  return {
    text: (parsed.text || "").trim(),
    language: parsed.language || "unknown",
    languageProbability: parsed.language_probability,
    durationSeconds: parsed.duration_seconds,
    model: parsed.model || config.model,
    device: parsed.device || config.device,
    backend: "faster-whisper",
  };
}

function runWhisperCli(
  audioPath: string,
  config: WhisperConfig,
  cacheDir: string,
): TranscriptionResult {
  const audioCache = join(cacheDir, "audio");
  mkdirSync(audioCache, { recursive: true });
  const wavPath = join(audioCache, `cli-${crypto.randomUUID().slice(0, 12)}.wav`);

  const ff = Bun.spawnSync(
    [
      "ffmpeg",
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      audioPath,
      "-ac",
      "1",
      "-ar",
      "16000",
      wavPath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (ff.exitCode !== 0) {
    throw new Error(`ffmpeg conversion failed: ${new TextDecoder().decode(ff.stderr)}`);
  }

  const bin = commandExists("whisper-cli") ? "whisper-cli" : "whisper-cpp";
  const modelPath = existsSync(expandHome(config.model))
    ? expandHome(config.model)
    : join(cacheDir, "models", `ggml-${config.model}.bin`);

  try {
    const args = [bin, "-m", modelPath, "-f", wavPath, "--no-timestamps"];
    if (config.language !== "auto") {
      args.push("-l", config.language);
    }
    const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(
        `${bin} failed (exit ${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
      );
    }
    const text = new TextDecoder().decode(proc.stdout).trim();
    return {
      text,
      language: config.language === "auto" ? "unknown" : config.language,
      model: modelPath,
      device: "cpu",
      backend: "whisper-cli",
    };
  } finally {
    if (existsSync(wavPath)) {
      try {
        unlinkSync(wavPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export async function transcribeAudio(
  audioPath: string,
  config: WhisperConfig,
  options?: { cacheDir?: string; capabilities?: RuntimeCapabilities },
): Promise<TranscriptionResult> {
  const resolvedAudio = resolve(expandHome(audioPath));
  if (!existsSync(resolvedAudio)) {
    throw new Error(`Audio file does not exist: ${resolvedAudio}`);
  }

  const cacheDir = resolve(expandHome(options?.cacheDir || resolveCacheDir()));
  mkdirSync(join(cacheDir, "audio"), { recursive: true });
  const caps = options?.capabilities ?? probeCapabilities(cacheDir);
  const backend = detectWhisperBackend(config.backend, caps);

  if (backend === "mlx") {
    return runMlxWhisper(resolvedAudio, config, cacheDir);
  }
  if (backend === "whisper-cli") {
    return runWhisperCli(resolvedAudio, config, cacheDir);
  }
  return runFasterWhisper(resolvedAudio, config, cacheDir, caps);
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: bun RELAY/transcribe/transcribe.ts <audio-file>");
    process.exit(1);
  }
  let whisperCfg: WhisperConfig = {
    backend: "auto",
    model: "NbAiLab/nb-whisper-medium",
    language: "auto",
    device: "auto",
  };
  let cacheDir = resolveCacheDir();
  try {
    const loaded = loadConfig();
    whisperCfg = loaded.config.whisper;
    cacheDir = loaded.config.cacheDir;
  } catch {
    // Allow standalone testing without a config file
  }
  transcribeAudio(target, whisperCfg, { cacheDir })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
