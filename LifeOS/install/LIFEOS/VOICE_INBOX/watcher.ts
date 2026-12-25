import { existsSync, readdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import {
  ensureDirectories,
  isSupportedAudioFile,
  type VoiceInboxConfig,
} from "./config.ts";
import {
  processAudioFile,
  type ProcessOptions,
  type ProcessResult,
  type ProcessorDeps,
} from "./processor.ts";

export interface ScanSummary {
  scannedAt: string;
  inboxDir: string;
  found: number;
  processed: number;
  skippedDuplicate: number;
  failed: number;
  results: ProcessResult[];
}

export interface WatchHandle {
  stop: () => void;
  triggerScan: () => Promise<ScanSummary>;
}

export interface WatchOptions extends ProcessOptions {
  fallbackIntervalMs?: number;
  debounceMs?: number;
  onResult?: (result: ProcessResult) => void;
  onError?: (error: Error) => void;
  onLog?: (message: string) => void;
}

export function listInboxCandidates(inboxDir: string): string[] {
  if (!existsSync(inboxDir)) return [];

  const entries = readdirSync(inboxDir, { withFileTypes: true });
  const files: Array<{ path: string; mtimeMs: number }> = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = join(inboxDir, entry.name);
    if (!isSupportedAudioFile(fullPath)) continue;
    try {
      const st = statSync(fullPath);
      files.push({ path: fullPath, mtimeMs: st.mtimeMs });
    } catch {
      // Filen kan ha blitt flyttet under skanning
    }
  }

  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return files.map((f) => f.path);
}

export async function scanInbox(
  config: VoiceInboxConfig,
  options: ProcessOptions = {},
  deps: ProcessorDeps = {}
): Promise<ScanSummary> {
  if (!options.dryRun) {
    ensureDirectories(config);
  }

  const candidates = listInboxCandidates(config.inboxDir);
  const results: ProcessResult[] = [];

  for (const filePath of candidates) {
    const result = await processAudioFile(filePath, config, options, deps);
    results.push(result);
  }

  return {
    scannedAt: new Date().toISOString(),
    inboxDir: config.inboxDir,
    found: candidates.length,
    processed: results.filter(
      (r) => r.status === "processed" || r.status === "dry-run"
    ).length,
    skippedDuplicate: results.filter((r) => r.status === "skipped-duplicate")
      .length,
    failed: results.filter((r) => r.status === "failed").length,
    results,
  };
}

export function watchInbox(
  config: VoiceInboxConfig,
  options: WatchOptions = {},
  deps: ProcessorDeps = {}
): WatchHandle {
  ensureDirectories(config);

  const debounceMs = options.debounceMs ?? 1_000;
  const fallbackIntervalMs =
    options.fallbackIntervalMs ?? config.watchFallbackIntervalMs;
  const log = options.onLog ?? (() => {});

  let stopped = false;
  let running = false;
  let rescanRequested = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let watcher: ReturnType<typeof watch> | null = null;

  const runScanSerialized = async (): Promise<ScanSummary> => {
    if (running) {
      rescanRequested = true;
      return {
        scannedAt: new Date().toISOString(),
        inboxDir: config.inboxDir,
        found: 0,
        processed: 0,
        skippedDuplicate: 0,
        failed: 0,
        results: [],
      };
    }

    running = true;
    try {
      let lastSummary: ScanSummary = {
        scannedAt: new Date().toISOString(),
        inboxDir: config.inboxDir,
        found: 0,
        processed: 0,
        skippedDuplicate: 0,
        failed: 0,
        results: [],
      };

      do {
        rescanRequested = false;
        lastSummary = await scanInbox(config, options, deps);
        for (const result of lastSummary.results) {
          options.onResult?.(result);
        }
      } while (rescanRequested && !stopped);

      return lastSummary;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      options.onError?.(err);
      return {
        scannedAt: new Date().toISOString(),
        inboxDir: config.inboxDir,
        found: 0,
        processed: 0,
        skippedDuplicate: 0,
        failed: 1,
        results: [],
      };
    } finally {
      running = false;
    }
  };

  const scheduleScan = (): void => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runScanSerialized();
    }, debounceMs);
  };

  try {
    watcher = watch(config.inboxDir, { persistent: true }, (_event, filename) => {
      if (stopped) return;
      if (!filename || isSupportedAudioFile(String(filename))) {
        scheduleScan();
      }
    });
    watcher.on("error", (err) => {
      options.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  } catch (error) {
    log(
      `Advarsel: fs.watch kunne ikke startes pa ${config.inboxDir}, bruker periodisk skanning (${
        error instanceof Error ? error.message : String(error)
      })`
    );
  }

  const intervalTimer = setInterval(() => {
    if (!stopped) {
      void runScanSerialized();
    }
  }, Math.max(2_000, fallbackIntervalMs));

  // Kjør en innledende skanning ved oppstart
  void runScanSerialized();

  return {
    triggerScan: runScanSerialized,
    stop: () => {
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      clearInterval(intervalTimer);
      try {
        watcher?.close();
      } catch {
        // Ignorer ved lukking
      }
    },
  };
}
