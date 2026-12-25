/**
 * preroll.ts
 *
 * TypeScript client and audio buffer helpers for DictationPreroll.
 * Talks to preroll_audio.py over a local UNIX socket in ~/.cache/lifeos-dictation/
 * when the ring-buffer daemon is running, and falls back gracefully to a fast
 * direct microphone spawn (pw-record / ffmpeg / sox) when it is not.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";

export const DEFAULT_SAMPLE_RATE = 16000;
export const DEFAULT_CHANNELS = 1;
export const DEFAULT_BITS_PER_SAMPLE = 16;
export const DEFAULT_FRAME_BYTES = DEFAULT_CHANNELS * (DEFAULT_BITS_PER_SAMPLE / 8);
export const DEFAULT_BYTES_PER_SECOND = DEFAULT_SAMPLE_RATE * DEFAULT_FRAME_BYTES;

export interface PrerollStatus {
  daemonRunning: boolean;
  recording: boolean;
  bufferedMs: number;
  source: string;
  output: string | null;
}

export interface PrerollStartResult {
  ok: boolean;
  viaDaemon: boolean;
  output: string | null;
  prerollMs: number;
  error?: string;
}

export interface PrerollStopResult {
  ok: boolean;
  viaDaemon: boolean;
  output: string | null;
  durationMs: number;
  prerollMs: number;
  error?: string;
}

interface FallbackRecordingMeta {
  pid: number;
  output: string;
  startedAt: number;
  source: string;
}

/**
 * In-memory fixed-duration PCM ring buffer (16 kHz mono 16-bit PCM by default).
 * Drops oldest frames once capacity is exceeded so the newest audio is always ready.
 */
export class PcmRingBuffer {
  private readonly maxBytes: number;
  private readonly frameBytes: number;
  private readonly bytesPerSecond: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;

  constructor(
    ringSeconds = 2,
    sampleRate = DEFAULT_SAMPLE_RATE,
    channels = DEFAULT_CHANNELS,
    bitsPerSample = DEFAULT_BITS_PER_SAMPLE,
  ) {
    this.frameBytes = channels * (bitsPerSample / 8);
    this.bytesPerSecond = sampleRate * this.frameBytes;
    const rawMax = Math.max(this.frameBytes, Math.floor(ringSeconds * this.bytesPerSecond));
    this.maxBytes = rawMax - (rawMax % this.frameBytes);
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.byteLength <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.byteLength;
      } else {
        const trimmed = head.subarray(overflow);
        this.chunks[0] = trimmed;
        this.totalBytes -= overflow;
      }
    }
  }

  snapshot(prerollMs: number): Uint8Array {
    if (prerollMs <= 0 || this.totalBytes === 0) {
      return new Uint8Array(0);
    }
    const rawWanted = Math.floor((prerollMs / 1000) * this.bytesPerSecond);
    const wantedBytes = rawWanted - (rawWanted % this.frameBytes);
    if (wantedBytes <= 0) return new Uint8Array(0);

    const flat = this.toUint8Array();
    if (flat.byteLength <= wantedBytes) {
      const alignedLen = flat.byteLength - (flat.byteLength % this.frameBytes);
      return flat.subarray(flat.byteLength - alignedLen);
    }
    return flat.subarray(flat.byteLength - wantedBytes);
  }

  clear(): void {
    this.chunks = [];
    this.totalBytes = 0;
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  get bufferedMs(): number {
    return Math.floor((this.totalBytes / this.bytesPerSecond) * 1000);
  }

  private toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
}

/**
 * Seamlessly stitches a preroll PCM slice in front of a live PCM buffer,
 * preserving frame alignment (2 bytes per mono 16-bit sample).
 */
export function stitchPcmBuffers(
  prerollPcm: Uint8Array,
  livePcm: Uint8Array,
  frameBytes = DEFAULT_FRAME_BYTES,
): Uint8Array {
  const preLen = prerollPcm.byteLength - (prerollPcm.byteLength % frameBytes);
  const liveLen = livePcm.byteLength - (livePcm.byteLength % frameBytes);
  const combined = new Uint8Array(preLen + liveLen);
  combined.set(prerollPcm.subarray(0, preLen), 0);
  combined.set(livePcm.subarray(0, liveLen), preLen);
  return combined;
}

/**
 * Encodes raw PCM bytes into a standard 44-byte header RIFF/WAVE buffer.
 */
export function buildWavBuffer(
  pcm: Uint8Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
  channels = DEFAULT_CHANNELS,
  bitsPerSample = DEFAULT_BITS_PER_SAMPLE,
): Uint8Array {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const alignedDataLen = pcm.byteLength - (pcm.byteLength % blockAlign);
  const buffer = new Uint8Array(44 + alignedDataLen);
  const view = new DataView(buffer.buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      buffer[offset + i] = text.charCodeAt(i);
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + alignedDataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, alignedDataLen, true);

  buffer.set(pcm.subarray(0, alignedDataLen), 44);
  return buffer;
}

export function assertSafeCacheDir(cacheDir: string, create = false): string {
  const resolved = resolve(cacheDir);
  if (resolved === "/tmp" || resolved.startsWith("/tmp/")) {
    throw new Error("cacheDir must not reside under /tmp; use ~/.cache/lifeos-dictation");
  }
  if (create) {
    mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

function commandExists(name: string): boolean {
  const res = spawnSync("which", [name], { encoding: "utf-8" });
  return res.status === 0 && res.stdout.trim().length > 0;
}

export class PrerollClient {
  private readonly cacheDir: string;
  private readonly socketPath: string;
  private readonly fallbackMetaPath: string;
  private readonly timeoutMs: number;

  constructor(options: { cacheDir?: string; socketPath?: string; timeoutMs?: number } = {}) {
    const home = process.env.HOME ?? homedir();
    this.cacheDir = assertSafeCacheDir(options.cacheDir ?? join(home, ".cache", "lifeos-dictation"));
    this.socketPath = options.socketPath ?? join(this.cacheDir, "preroll.sock");
    this.fallbackMetaPath = join(this.cacheDir, "active-recording.json");
    this.timeoutMs = options.timeoutMs ?? 1500;
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getCacheDir(): string {
    return this.cacheDir;
  }

  private sendSocket(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (!existsSync(this.socketPath)) {
      return Promise.resolve(null);
    }
    return new Promise((resolvePromise) => {
      let settled = false;
      const done = (value: Record<string, unknown> | null) => {
        if (settled) return;
        settled = true;
        resolvePromise(value);
      };

      const client = createConnection(this.socketPath);
      let raw = "";
      client.setTimeout(this.timeoutMs);

      client.on("connect", () => {
        client.write(`${JSON.stringify(payload)}\n`);
      });

      client.on("data", (chunk) => {
        raw += chunk.toString("utf-8");
        if (raw.includes("\n")) {
          client.end();
          try {
            done(JSON.parse(raw.trim()) as Record<string, unknown>);
          } catch {
            done(null);
          }
        }
      });

      client.on("timeout", () => {
        client.destroy();
        done(null);
      });

      client.on("error", () => {
        done(null);
      });

      client.on("close", () => {
        if (!settled && raw.trim().length > 0) {
          try {
            done(JSON.parse(raw.trim()) as Record<string, unknown>);
          } catch {
            done(null);
          }
        } else {
          done(null);
        }
      });
    });
  }

  async status(): Promise<PrerollStatus> {
    const resp = await this.sendSocket({ cmd: "status" });
    if (resp && resp.ok) {
      return {
        daemonRunning: true,
        recording: Boolean(resp.recording),
        bufferedMs: Number(resp.buffered_ms ?? 0),
        source: String(resp.source ?? "unknown"),
        output: typeof resp.output === "string" ? resp.output : null,
      };
    }

    const fallback = this.readFallbackMeta();
    return {
      daemonRunning: false,
      recording: fallback !== null,
      bufferedMs: 0,
      source: fallback ? fallback.source : "direct-fallback",
      output: fallback ? fallback.output : null,
    };
  }

  async start(prerollMs = 350, outputPath?: string): Promise<PrerollStartResult> {
    mkdirSync(this.cacheDir, { recursive: true });
    const targetOutput =
      outputPath ?? join(this.cacheDir, `dictation-${Date.now()}.wav`);

    const resp = await this.sendSocket({
      cmd: "start",
      preroll_ms: prerollMs,
      output: targetOutput,
    });

    if (resp && resp.ok) {
      return {
        ok: true,
        viaDaemon: true,
        output: typeof resp.output === "string" ? resp.output : targetOutput,
        prerollMs: Number(resp.preroll_ms ?? 0),
      };
    }

    // Fallback: start native recorder directly (~30ms startup).
    return this.startFallbackRecording(targetOutput);
  }

  async stop(): Promise<PrerollStopResult> {
    const resp = await this.sendSocket({ cmd: "stop" });
    if (resp && resp.ok) {
      return {
        ok: true,
        viaDaemon: true,
        output: typeof resp.output === "string" ? resp.output : null,
        durationMs: Number(resp.duration_ms ?? 0),
        prerollMs: Number(resp.preroll_ms ?? 0),
      };
    }

    return this.stopFallbackRecording();
  }

  async cancel(): Promise<boolean> {
    const resp = await this.sendSocket({ cmd: "cancel" });
    if (resp && resp.ok) {
      return true;
    }

    const meta = this.readFallbackMeta();
    if (!meta) return false;
    try {
      process.kill(meta.pid, "SIGTERM");
    } catch {
      // Process may have already exited.
    }
    this.clearFallbackMeta();
    if (existsSync(meta.output)) {
      try {
        unlinkSync(meta.output);
      } catch {
        // Ignore cleanup failure.
      }
    }
    return true;
  }

  private startFallbackRecording(outputPath: string): PrerollStartResult {
    const cmdSpec = this.pickDirectRecorder(outputPath);
    if (!cmdSpec) {
      return {
        ok: false,
        viaDaemon: false,
        output: null,
        prerollMs: 0,
        error: "No supported audio recorder found (pw-record, ffmpeg, or sox)",
      };
    }

    const child = spawn(cmdSpec.bin, cmdSpec.args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    if (!child.pid) {
      return {
        ok: false,
        viaDaemon: false,
        output: null,
        prerollMs: 0,
        error: `Failed to spawn ${cmdSpec.bin}`,
      };
    }

    const meta: FallbackRecordingMeta = {
      pid: child.pid,
      output: outputPath,
      startedAt: Date.now(),
      source: cmdSpec.source,
    };
    writeFileSync(this.fallbackMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");

    return {
      ok: true,
      viaDaemon: false,
      output: outputPath,
      prerollMs: 0,
    };
  }

  private async stopFallbackRecording(): Promise<PrerollStopResult> {
    const meta = this.readFallbackMeta();
    if (!meta) {
      return {
        ok: false,
        viaDaemon: false,
        output: null,
        durationMs: 0,
        prerollMs: 0,
        error: "No active fallback recording found",
      };
    }

    try {
      process.kill(meta.pid, "SIGINT");
    } catch {
      try {
        process.kill(meta.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }

    // Brief flush window so the WAV header is finalized cleanly by pw-record/ffmpeg.
    await new Promise((r) => setTimeout(r, 150));
    this.clearFallbackMeta();

    const durationMs = Math.max(0, Date.now() - meta.startedAt);
    return {
      ok: existsSync(meta.output),
      viaDaemon: false,
      output: existsSync(meta.output) ? meta.output : null,
      durationMs,
      prerollMs: 0,
      error: existsSync(meta.output) ? undefined : "Recording file was not created",
    };
  }

  private pickDirectRecorder(
    outputPath: string,
  ): { source: string; bin: string; args: string[] } | null {
    if (process.platform === "linux") {
      if (commandExists("pw-record")) {
        return {
          source: "pw-record",
          bin: "pw-record",
          args: ["--format=s16", "--rate=16000", "--channels=1", outputPath],
        };
      }
      if (commandExists("ffmpeg")) {
        return {
          source: "ffmpeg-pulse",
          bin: "ffmpeg",
          args: [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "pulse",
            "-i",
            "default",
            "-ar",
            "16000",
            "-ac",
            "1",
            outputPath,
          ],
        };
      }
      return null;
    }

    if (process.platform === "darwin") {
      if (commandExists("sox")) {
        return {
          source: "sox-coreaudio",
          bin: "sox",
          args: ["-q", "-d", "-r", "16000", "-c", "1", "-b", "16", outputPath],
        };
      }
      if (commandExists("ffmpeg")) {
        return {
          source: "ffmpeg-avfoundation",
          bin: "ffmpeg",
          args: [
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "avfoundation",
            "-i",
            ":0",
            "-ar",
            "16000",
            "-ac",
            "1",
            outputPath,
          ],
        };
      }
    }

    return null;
  }

  private readFallbackMeta(): FallbackRecordingMeta | null {
    if (!existsSync(this.fallbackMetaPath)) return null;
    try {
      return JSON.parse(readFileSync(this.fallbackMetaPath, "utf-8")) as FallbackRecordingMeta;
    } catch {
      return null;
    }
  }

  private clearFallbackMeta(): void {
    if (existsSync(this.fallbackMetaPath)) {
      rmSync(this.fallbackMetaPath, { force: true });
    }
  }
}
