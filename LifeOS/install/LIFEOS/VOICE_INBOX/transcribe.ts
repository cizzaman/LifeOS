import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  VOICE_INBOX_DIR,
  type TranscriptionResult,
  type TranscriptionSegment,
  type VoiceInboxConfig,
  type WhisperBackendOption,
} from "./config.ts";

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string[],
  options?: { timeoutMs?: number; stdin?: string; env?: Record<string, string> }
) => Promise<CommandOutput>;

export interface WhisperBackendStatus {
  ffmpegAvailable: boolean;
  pythonBinary: string;
  pythonAvailable: boolean;
  fasterWhisperAvailable: boolean;
  mlxWhisperAvailable: boolean;
  whisperCliAvailable: boolean;
  cudaAvailable: boolean;
  gpuName: string | null;
  activeBackend: string | null;
}

export interface Transcriber {
  transcribe(
    audioPath: string,
    config: VoiceInboxConfig
  ): Promise<TranscriptionResult>;
}

export async function runCommandDefault(
  cmd: string[],
  options: { timeoutMs?: number; stdin?: string; env?: Record<string, string> } = {}
): Promise<CommandOutput> {
  const proc = Bun.spawn(cmd, {
    stdin: options.stdin !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });

  if (options.stdin !== undefined && proc.stdin) {
    proc.stdin.write(options.stdin);
    proc.stdin.end();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited
      }
    }, options.timeoutMs);
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (timedOut) {
      return {
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nKommandoen fikk tidsavbrudd etter ${options.timeoutMs} ms.`.trim(),
      };
    }

    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function commandExists(binary: string): boolean {
  if (!binary) return false;
  if (binary.includes("/")) {
    return existsSync(binary);
  }
  return Bun.which(binary) !== null;
}

export async function detectWhisperBackends(
  config: VoiceInboxConfig,
  runner: CommandRunner = runCommandDefault
): Promise<WhisperBackendStatus> {
  const ffmpegAvailable = commandExists(config.whisper.ffmpegBinary);
  const pythonBinary = config.whisper.pythonBinary;
  const pythonAvailable = commandExists(pythonBinary);
  const whisperCliAvailable = commandExists(config.whisper.whisperCliBinary);

  let fasterWhisperAvailable = false;
  let mlxWhisperAvailable = false;
  let cudaAvailable = false;
  let gpuName: string | null = null;
  let recommendedPython: string | null = null;

  if (pythonAvailable) {
    const scriptPath = join(VOICE_INBOX_DIR, "nb_whisper.py");
    try {
      const check = await runner([pythonBinary, scriptPath, "--check"], {
        timeoutMs: 10_000,
      });
      if (check.exitCode === 0 && check.stdout.trim()) {
        const parsed = JSON.parse(check.stdout.trim()) as {
          fasterWhisperAvailable?: boolean;
          mlxWhisperAvailable?: boolean;
          cudaAvailable?: boolean;
          gpuName?: string | null;
          recommendedBackend?: string | null;
        };
        fasterWhisperAvailable = Boolean(parsed.fasterWhisperAvailable);
        mlxWhisperAvailable = Boolean(parsed.mlxWhisperAvailable);
        cudaAvailable = Boolean(parsed.cudaAvailable);
        gpuName = parsed.gpuName ?? null;
        recommendedPython = parsed.recommendedBackend ?? null;
      }
    } catch {
      // Leave python backends false
    }
  }

  let activeBackend: string | null = null;
  const preferred = config.whisper.backend;
  if (preferred === "faster-whisper") {
    activeBackend = fasterWhisperAvailable ? "faster-whisper" : null;
  } else if (preferred === "mlx_whisper") {
    activeBackend = mlxWhisperAvailable ? "mlx_whisper" : null;
  } else if (preferred === "whisper-cli") {
    activeBackend = whisperCliAvailable ? "whisper-cli" : null;
  } else {
    if (recommendedPython) {
      activeBackend = recommendedPython;
    } else if (whisperCliAvailable) {
      activeBackend = "whisper-cli";
    }
  }

  return {
    ffmpegAvailable,
    pythonBinary,
    pythonAvailable,
    fasterWhisperAvailable,
    mlxWhisperAvailable,
    whisperCliAvailable,
    cudaAvailable,
    gpuName,
    activeBackend,
  };
}

export async function normalizeAudioToWav(
  audioPath: string,
  cacheDir: string,
  ffmpegBinary = "ffmpeg",
  runner: CommandRunner = runCommandDefault,
  timeoutMs = 120_000
): Promise<string> {
  mkdirSync(cacheDir, { recursive: true });
  const wavPath = join(cacheDir, `norm-${Date.now()}-${randomUUID().slice(0, 8)}.wav`);

  const res = await runner(
    [
      ffmpegBinary,
      "-nostdin",
      "-y",
      "-i",
      audioPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      wavPath,
    ],
    { timeoutMs }
  );

  if (res.exitCode !== 0) {
    safeUnlink(wavPath);
    throw new Error(
      `ffmpeg feilet under lydnormalisering (kode ${res.exitCode}): ${res.stderr.trim() || "ukjent feil"}`
    );
  }

  return wavPath;
}

function parseTimestampToSeconds(ts: string): number {
  // Format HH:MM:SS,mmm eller HH:MM:SS.mmm
  const match = ts.trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!match) return 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const ms = Number(match[4].padEnd(3, "0").slice(0, 3));
  return Math.round((hours * 3600 + minutes * 60 + seconds + ms / 1000) * 1000) / 1000;
}

async function runWhisperCli(
  wavPath: string,
  config: VoiceInboxConfig,
  runner: CommandRunner
): Promise<TranscriptionResult> {
  const prefix = join(
    config.cacheDir,
    `wcli-${Date.now()}-${randomUUID().slice(0, 8)}`
  );
  const jsonPath = `${prefix}.json`;

  const args = [
    config.whisper.whisperCliBinary,
    "-f",
    wavPath,
    "-oj",
    "-of",
    prefix,
  ];

  if (config.whisper.whisperCliModelPath) {
    args.push("-m", config.whisper.whisperCliModelPath);
  }

  const lang = config.whisper.language.trim().toLowerCase();
  if (lang && lang !== "auto") {
    args.push("-l", lang === "nb" || lang === "nn" ? "no" : lang);
  } else {
    args.push("-l", "auto");
  }

  try {
    const res = await runner(args, { timeoutMs: config.whisper.timeoutMs });
    if (res.exitCode !== 0) {
      throw new Error(
        `whisper-cli feilet (kode ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`
      );
    }

    if (!existsSync(jsonPath)) {
      throw new Error(`whisper-cli produserte ikke forventet JSON-fil: ${jsonPath}`);
    }

    const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      result?: { language?: string };
      transcription?: Array<{
        timestamps?: { from?: string; to?: string };
        offsets?: { from?: number; to?: number };
        text?: string;
      }>;
    };

    const segments: TranscriptionSegment[] = [];
    for (const item of raw.transcription ?? []) {
      const text = (item.text ?? "").trim();
      if (!text) continue;
      let start = 0;
      let end = 0;
      if (item.offsets && typeof item.offsets.from === "number") {
        start = Math.round(item.offsets.from) / 1000;
        end = Math.round(item.offsets.to ?? item.offsets.from) / 1000;
      } else if (item.timestamps?.from && item.timestamps?.to) {
        start = parseTimestampToSeconds(item.timestamps.from);
        end = parseTimestampToSeconds(item.timestamps.to);
      }
      segments.push({ start, end, text });
    }

    const text = segments.map((s) => s.text).join(" ").trim();
    const durationSeconds =
      segments.length > 0 ? segments[segments.length - 1].end : 0;

    return {
      text,
      language: raw.result?.language || (lang !== "auto" ? lang : "no"),
      durationSeconds,
      segments,
      model: config.whisper.whisperCliModelPath || config.whisper.model,
      backend: "whisper-cli",
    };
  } finally {
    safeUnlink(jsonPath);
  }
}

async function runPythonWhisper(
  wavPath: string,
  backend: Exclude<WhisperBackendOption, "whisper-cli">,
  config: VoiceInboxConfig,
  runner: CommandRunner
): Promise<TranscriptionResult> {
  const scriptPath = join(VOICE_INBOX_DIR, "nb_whisper.py");
  const args = [
    config.whisper.pythonBinary,
    scriptPath,
    "--input",
    wavPath,
    "--backend",
    backend,
    "--model",
    config.whisper.model,
    "--language",
    config.whisper.language,
    "--device",
    config.whisper.device,
    "--compute-type",
    config.whisper.computeType,
    "--beam-size",
    String(config.whisper.beamSize),
  ];

  const res = await runner(args, { timeoutMs: config.whisper.timeoutMs });
  if (res.exitCode !== 0) {
    throw new Error(
      `nb_whisper.py feilet (kode ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`
    );
  }

  let parsed: TranscriptionResult;
  try {
    parsed = JSON.parse(res.stdout.trim()) as TranscriptionResult;
  } catch (error) {
    throw new Error(
      `Ugyldig JSON fra nb_whisper.py: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return {
    text: (parsed.text ?? "").trim(),
    language: parsed.language || "no",
    durationSeconds: Number(parsed.durationSeconds ?? 0),
    segments: Array.isArray(parsed.segments) ? parsed.segments : [],
    model: parsed.model || config.whisper.model,
    backend: parsed.backend || backend,
  };
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // Ignore cleanup errors
  }
}

export async function transcribeAudio(
  audioPath: string,
  config: VoiceInboxConfig,
  runner: CommandRunner = runCommandDefault
): Promise<TranscriptionResult> {
  if (!existsSync(audioPath)) {
    throw new Error(`Finner ikke lydfilen: ${audioPath}`);
  }

  const wavPath = await normalizeAudioToWav(
    audioPath,
    config.cacheDir,
    config.whisper.ffmpegBinary,
    runner,
    Math.min(config.whisper.timeoutMs, 180_000)
  );

  try {
    let targetBackend: WhisperBackendOption = config.whisper.backend;
    if (targetBackend === "auto") {
      const detected = await detectWhisperBackends(config, runner);
      if (!detected.activeBackend) {
        throw new Error(
          "Ingen lokal Whisper-backend ble funnet. Installer faster-whisper, mlx-whisper eller whisper-cli."
        );
      }
      targetBackend = detected.activeBackend as WhisperBackendOption;
    }

    if (targetBackend === "whisper-cli") {
      return await runWhisperCli(wavPath, config, runner);
    }

    return await runPythonWhisper(wavPath, targetBackend, config, runner);
  } finally {
    safeUnlink(wavPath);
  }
}

export const defaultTranscriber: Transcriber = {
  transcribe: (audioPath, config) => transcribeAudio(audioPath, config),
};
