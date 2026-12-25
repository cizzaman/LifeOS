#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  expandHome,
  loadConfig,
  type VoiceMode,
} from "./config.ts";
import { runInstallCli } from "./install.ts";
import {
  StateStore,
  processAudioFile,
} from "./processor.ts";
import {
  commandExists,
  detectWhisperBackends,
} from "./transcribe.ts";
import {
  listInboxCandidates,
  scanInbox,
  watchInbox,
} from "./watcher.ts";

function printHelp(): void {
  console.log(`LifeOS Voice Inbox (lokal lyd-til-kunnskap-pipeline)

Bruk:
  bun VOICE_INBOX/cli.ts process <fil> [--mode auto|note|todo|blog] [--dry-run] [--force] [--config <sti>] [--json]
  bun VOICE_INBOX/cli.ts scan [--mode auto|note|todo|blog] [--dry-run] [--config <sti>] [--json]
  bun VOICE_INBOX/cli.ts watch [--interval <sek>] [--mode auto|note|todo|blog] [--config <sti>]
  bun VOICE_INBOX/cli.ts status [--config <sti>] [--json]
  bun VOICE_INBOX/cli.ts install [--init] [--dry-run] [--platform linux|macos] [--config <sti>]
  bun VOICE_INBOX/cli.ts check [--config <sti>] [--json]

Filnavnprefikser i innboksen:
  blogg-*, blog-*, artikkel-*  -> blogginnlegg (draft.md, transcript.md, cover-brief.md)
  todo-*, gjoremal-*, oppgave-* -> gjoremal og sjekkliste
  notat-*, note-*, mote-*      -> strukturert notat
  (annet filnavn)              -> auto-klassifisering via Claude Code
`);
}

function parseMode(raw: string | undefined): VoiceMode | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "note" || lower === "todo" || lower === "blog") {
    return lower;
  }
  throw new Error(`Ugyldig --mode: "${raw}". Gyldige verdier: auto, note, todo, blog.`);
}

function parseCommonFlags(argv: string[]): {
  positional: string[];
  mode?: VoiceMode;
  dryRun: boolean;
  force: boolean;
  json: boolean;
  configPath?: string;
  intervalSec?: number;
} {
  const positional: string[] = [];
  let mode: VoiceMode | undefined;
  let dryRun = false;
  let force = false;
  let json = false;
  let configPath: string | undefined;
  let intervalSec: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) {
      mode = parseMode(argv[i + 1]);
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    } else if (arg === "--interval" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isFinite(parsed) || parsed < 2) {
        throw new Error("--interval ma vare et tall pa minst 2 sekunder.");
      }
      intervalSec = parsed;
      i += 1;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  return { positional, mode, dryRun, force, json, configPath, intervalSec };
}

async function cmdStatus(argv: string[]): Promise<number> {
  const flags = parseCommonFlags(argv);
  const { config, configPath, loadedFromDisk } = loadConfig(flags.configPath);
  const store = new StateStore(config.stateFile);
  const items = store.list();
  const pending = listInboxCandidates(config.inboxDir);
  const whisper = await detectWhisperBackends(config);
  const claudeOk = commandExists(config.claude.binary);

  const summary = {
    configPath,
    configLoadedFromDisk: loadedFromDisk,
    directories: {
      inboxDir: { path: config.inboxDir, exists: existsSync(config.inboxDir) },
      outputDir: { path: config.outputDir, exists: existsSync(config.outputDir) },
      blogDir: { path: config.blogDir, exists: existsSync(config.blogDir) },
      archiveDir: { path: config.archiveDir, exists: existsSync(config.archiveDir) },
      errorDir: { path: config.errorDir, exists: existsSync(config.errorDir) },
      cacheDir: { path: config.cacheDir, exists: existsSync(config.cacheDir) },
    },
    stateFile: config.stateFile,
    pendingInInbox: pending.length,
    processedCount: items.length,
    lastProcessed: items[0] ?? null,
    claudeAvailable: claudeOk,
    whisper: {
      configuredBackend: config.whisper.backend,
      configuredModel: config.whisper.model,
      activeBackend: whisper.activeBackend,
      ffmpegAvailable: whisper.ffmpegAvailable,
      pythonBinary: whisper.pythonBinary,
      fasterWhisperAvailable: whisper.fasterWhisperAvailable,
      mlxWhisperAvailable: whisper.mlxWhisperAvailable,
      whisperCliAvailable: whisper.whisperCliAvailable,
      cudaAvailable: whisper.cudaAvailable,
      gpuName: whisper.gpuName,
    },
  };

  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  console.log("LifeOS Voice Inbox status");
  console.log(
    `Konfigurasjon: ${summary.configPath} (${
      summary.configLoadedFromDisk ? "lastet fra fil" : "standardverdier"
    })`
  );
  console.log("\nMapper:");
  for (const [label, info] of Object.entries(summary.directories)) {
    console.log(`  ${info.exists ? "[OK]" : "[ikke opprettet]"} ${label}: ${info.path}`);
  }

  console.log("\nAktivitet:");
  console.log(`  Venter i innboks: ${summary.pendingInInbox}`);
  console.log(`  Behandlede opptak: ${summary.processedCount}`);
  if (summary.lastProcessed) {
    console.log(
      `  Siste kjoring: ${summary.lastProcessed.processedAt} (${summary.lastProcessed.originalFilename}, modus: ${summary.lastProcessed.mode})`
    );
  } else {
    console.log("  Siste kjoring: ingen enda");
  }

  console.log("\nTranskripsjon og Claude:");
  console.log(`  Claude CLI (${config.claude.binary}): ${claudeOk ? "tilgjengelig" : "mangler"}`);
  console.log(`  ffmpeg: ${whisper.ffmpegAvailable ? "tilgjengelig" : "mangler"}`);
  console.log(`  Whisper-modell: ${config.whisper.model} (konfigurert backend: ${config.whisper.backend})`);
  console.log(`  Aktiv Whisper-backend: ${whisper.activeBackend ?? "ingen funnet"}`);
  if (whisper.gpuName) {
    console.log(
      `  GPU: ${whisper.gpuName} (CUDA i Python: ${whisper.cudaAvailable ? "ja" : "nei"})`
    );
  }

  return 0;
}

async function cmdProcess(argv: string[]): Promise<number> {
  const flags = parseCommonFlags(argv);
  const target = flags.positional[0];
  if (!target) {
    console.error("Feil: Oppgi en lydfil. Eksempel: cli.ts process ~/Opptak/inn/ide.m4a");
    return 2;
  }

  const filePath = resolve(expandHome(target));
  const { config } = loadConfig(flags.configPath);
  const result = await processAudioFile(filePath, config, {
    mode: flags.mode,
    dryRun: flags.dryRun,
    force: flags.force,
    skipStabilityCheck: true,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Status: ${result.status}`);
    if (result.mode) console.log(`Modus: ${result.mode}`);
    if (result.outputs.length > 0) {
      console.log("Utdata:");
      for (const out of result.outputs) {
        console.log(`  - ${out}`);
      }
    }
    if (result.archivePath) console.log(`Arkivert lydfil: ${result.archivePath}`);
    if (result.errorReportPath) console.log(`Feilrapport: ${result.errorReportPath}`);
    if (result.error) console.error(`Feil: ${result.error}`);
  }

  return result.status === "failed" ? 1 : 0;
}

async function cmdScan(argv: string[]): Promise<number> {
  const flags = parseCommonFlags(argv);
  const { config } = loadConfig(flags.configPath);
  const summary = await scanInbox(config, {
    mode: flags.mode,
    dryRun: flags.dryRun,
    force: flags.force,
  });

  if (flags.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `Skannet ${summary.inboxDir}: funnet=${summary.found}, behandlet=${summary.processed}, duplikater=${summary.skippedDuplicate}, feilet=${summary.failed}`
    );
    for (const r of summary.results) {
      console.log(`  [${r.status}] ${r.sourcePath}${r.outputs.length ? ` -> ${r.outputs.join(", ")}` : ""}`);
      if (r.error) console.error(`    Feil: ${r.error}`);
    }
  }

  return summary.failed > 0 ? 1 : 0;
}

async function cmdWatch(argv: string[]): Promise<number> {
  const flags = parseCommonFlags(argv);
  const { config } = loadConfig(flags.configPath);
  const fallbackMs = flags.intervalSec
    ? flags.intervalSec * 1000
    : config.watchFallbackIntervalMs;

  console.log(
    `Overvaker ${config.inboxDir} (fallback-skanning hvert ${Math.round(
      fallbackMs / 1000
    )} s). Trykk Ctrl+C for a avslutte.`
  );

  const handle = watchInbox(config, {
    mode: flags.mode,
    fallbackIntervalMs: fallbackMs,
    onLog: (msg) => console.log(msg),
    onError: (err) => console.error(`Watcher-feil: ${err.message}`),
    onResult: (res) => {
      if (res.status === "processed") {
        console.log(
          `[${new Date().toISOString()}] Behandlet (${res.mode}): ${res.sourcePath} -> ${res.outputs.join(", ")}`
        );
      } else if (res.status === "skipped-duplicate") {
        console.log(
          `[${new Date().toISOString()}] Hoppet over duplikat: ${res.sourcePath}`
        );
      } else if (res.status === "failed") {
        console.error(
          `[${new Date().toISOString()}] Feilet: ${res.sourcePath} (${res.error})`
        );
      }
    },
  });

  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      console.log("\nAvslutter Voice Inbox watcher...");
      handle.stop();
      resolveStop();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    process.exit(0);
  }

  try {
    let code = 0;
    if (command === "status") {
      code = await cmdStatus(rest);
    } else if (command === "process") {
      code = await cmdProcess(rest);
    } else if (command === "scan") {
      code = await cmdScan(rest);
    } else if (command === "watch") {
      code = await cmdWatch(rest);
    } else if (command === "install" || command === "init") {
      code = await runInstallCli([command, ...rest]);
    } else if (command === "check") {
      code = await runInstallCli(["check", ...rest]);
    } else {
      console.error(`Ukjent kommando: "${command}"`);
      printHelp();
      code = 2;
    }
    process.exit(code);
  } catch (error) {
    console.error(
      `Feil: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
