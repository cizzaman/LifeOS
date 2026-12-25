#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import {
  VOICE_INBOX_DIR,
  atomicWriteFile,
  ensureDirectories,
  loadConfig,
  type VoiceInboxConfig,
} from "./config.ts";
import {
  commandExists,
  detectWhisperBackends,
  runCommandDefault,
  type CommandRunner,
} from "./transcribe.ts";

export type TargetPlatform = "linux" | "macos";

export interface GeneratedServiceFile {
  path: string;
  content: string;
}

export interface InstallPlan {
  platform: TargetPlatform;
  directories: string[];
  configFile: {
    path: string;
    willCreate: boolean;
    content?: string;
  };
  serviceFiles: GeneratedServiceFile[];
  activationCommands: string[][];
}

export interface CheckReport {
  platform: TargetPlatform;
  configPath: string;
  configExists: boolean;
  directories: Record<string, boolean>;
  tools: {
    bun: string | null;
    ffmpeg: boolean;
    claude: boolean;
    python: boolean;
    fasterWhisper: boolean;
    mlxWhisper: boolean;
    whisperCli: boolean;
    cudaAvailable: boolean;
    gpuName: string | null;
    activeWhisperBackend: string | null;
  };
  serviceInstalled: boolean;
  servicePaths: string[];
}

export function resolveTargetPlatform(override?: string): TargetPlatform {
  if (override === "linux" || override === "macos") return override;
  return platform() === "darwin" ? "macos" : "linux";
}

function resolveBunBinary(): string {
  return process.execPath || Bun.which("bun") || "bun";
}

function xmlEscape(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function generateSystemdServiceUnit(params: {
  bunBinary: string;
  cliPath: string;
  configPath: string;
  home: string;
}): string {
  const bunDir = dirname(params.bunBinary);
  const pathEnv = `${bunDir}:${params.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`;

  return [
    "[Unit]",
    "Description=LifeOS Voice Inbox scanner (NB-Whisper + Claude Code)",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=oneshot",
    `WorkingDirectory=${params.home}`,
    `Environment=HOME=${params.home}`,
    `Environment=PATH=${pathEnv}`,
    `Environment=HF_HOME=${params.home}/.cache/huggingface`,
    `ExecStart=${params.bunBinary} ${params.cliPath} scan --config ${params.configPath}`,
    "Nice=5",
    "TimeoutStartSec=900",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function generateSystemdPathUnit(inboxDir: string): string {
  return [
    "[Unit]",
    "Description=Watch LifeOS Voice Inbox directory for new audio recordings",
    "",
    "[Path]",
    `DirectoryNotEmpty=${inboxDir}`,
    `PathChanged=${inboxDir}`,
    "Unit=com.lifeos.voice-inbox.service",
    "TriggerLimitIntervalSec=10s",
    "TriggerLimitBurst=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function generateLaunchdPlist(params: {
  bunBinary: string;
  cliPath: string;
  configPath: string;
  inboxDir: string;
  home: string;
}): string {
  const bunDir = dirname(params.bunBinary);
  const logFile = join(
    params.home,
    ".local",
    "state",
    "lifeos-voice-inbox",
    "launchd.log"
  );
  const pathEnv = `${bunDir}:${params.home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.lifeos.voice-inbox</string>

  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(params.bunBinary)}</string>
    <string>${xmlEscape(params.cliPath)}</string>
    <string>scan</string>
    <string>--config</string>
    <string>${xmlEscape(params.configPath)}</string>
  </array>

  <key>WatchPaths</key>
  <array>
    <string>${xmlEscape(params.inboxDir)}</string>
  </array>

  <key>RunAtLoad</key>
  <true/>

  <key>ThrottleInterval</key>
  <integer>10</integer>

  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>

  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>

  <key>WorkingDirectory</key>
  <string>${xmlEscape(params.home)}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(params.home)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
    <key>HF_HOME</key>
    <string>${xmlEscape(join(params.home, ".cache", "huggingface"))}</string>
  </dict>
</dict>
</plist>
`;
}

export function buildInstallPlan(params: {
  config: VoiceInboxConfig;
  configPath: string;
  targetPlatform?: TargetPlatform;
  home?: string;
  bunBinary?: string;
  initOnly?: boolean;
}): InstallPlan {
  const home = params.home ?? homedir();
  const targetPlatform = params.targetPlatform ?? resolveTargetPlatform();
  const bunBinary = params.bunBinary ?? resolveBunBinary();
  const cliPath = join(VOICE_INBOX_DIR, "cli.ts");

  const directories = [
    params.config.inboxDir,
    params.config.outputDir,
    params.config.blogDir,
    params.config.archiveDir,
    params.config.errorDir,
    params.config.cacheDir,
    dirname(params.config.stateFile),
  ];

  const exampleConfigPath = join(VOICE_INBOX_DIR, "config.example.json");
  const configWillCreate = !existsSync(params.configPath);
  const configContent = configWillCreate
    ? readFileSync(exampleConfigPath, "utf8")
    : undefined;

  const serviceFiles: GeneratedServiceFile[] = [];
  const activationCommands: string[][] = [];

  if (!params.initOnly) {
    if (targetPlatform === "linux") {
      const systemdDir = join(home, ".config", "systemd", "user");
      const servicePath = join(systemdDir, "com.lifeos.voice-inbox.service");
      const pathUnitPath = join(systemdDir, "com.lifeos.voice-inbox.path");

      serviceFiles.push(
        {
          path: servicePath,
          content: generateSystemdServiceUnit({
            bunBinary,
            cliPath,
            configPath: params.configPath,
            home,
          }),
        },
        {
          path: pathUnitPath,
          content: generateSystemdPathUnit(params.config.inboxDir),
        }
      );

      activationCommands.push(
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", "com.lifeos.voice-inbox.path"]
      );
    } else {
      const launchAgentsDir = join(home, "Library", "LaunchAgents");
      const plistPath = join(launchAgentsDir, "com.lifeos.voice-inbox.plist");

      serviceFiles.push({
        path: plistPath,
        content: generateLaunchdPlist({
          bunBinary,
          cliPath,
          configPath: params.configPath,
          inboxDir: params.config.inboxDir,
          home,
        }),
      });

      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "501";
      activationCommands.push(
        ["launchctl", "bootout", `gui/${uid}/com.lifeos.voice-inbox`],
        ["launchctl", "bootstrap", `gui/${uid}`, plistPath]
      );
    }
  }

  return {
    platform: targetPlatform,
    directories,
    configFile: {
      path: params.configPath,
      willCreate: configWillCreate,
      content: configContent,
    },
    serviceFiles,
    activationCommands,
  };
}

export async function runInstall(params: {
  config: VoiceInboxConfig;
  configPath: string;
  targetPlatform?: TargetPlatform;
  dryRun?: boolean;
  initOnly?: boolean;
  home?: string;
  runner?: CommandRunner;
}): Promise<{
  plan: InstallPlan;
  applied: boolean;
  activationErrors: string[];
}> {
  const plan = buildInstallPlan({
    config: params.config,
    configPath: params.configPath,
    targetPlatform: params.targetPlatform,
    home: params.home,
    initOnly: params.initOnly,
  });

  if (params.dryRun) {
    return { plan, applied: false, activationErrors: [] };
  }

  ensureDirectories(params.config);

  if (plan.configFile.willCreate && plan.configFile.content) {
    mkdirSync(dirname(plan.configFile.path), { recursive: true });
    atomicWriteFile(plan.configFile.path, plan.configFile.content);
  }

  for (const file of plan.serviceFiles) {
    mkdirSync(dirname(file.path), { recursive: true });
    atomicWriteFile(file.path, file.content);
  }

  const runner = params.runner ?? runCommandDefault;
  const activationErrors: string[] = [];

  for (const cmd of plan.activationCommands) {
    // bootout kan returnere ikke-null hvis tjenesten ikke kjorte fra for
    const ignoreFailure = cmd[0] === "launchctl" && cmd[1] === "bootout";
    try {
      const res = await runner(cmd, { timeoutMs: 15_000 });
      if (res.exitCode !== 0 && !ignoreFailure) {
        activationErrors.push(
          `${cmd.join(" ")} feilet (kode ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`
        );
      }
    } catch (error) {
      if (!ignoreFailure) {
        activationErrors.push(
          `${cmd.join(" ")} feilet: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  return { plan, applied: true, activationErrors };
}

export async function runCheck(params: {
  config: VoiceInboxConfig;
  configPath: string;
  targetPlatform?: TargetPlatform;
  home?: string;
  runner?: CommandRunner;
}): Promise<CheckReport> {
  const home = params.home ?? homedir();
  const targetPlatform = params.targetPlatform ?? resolveTargetPlatform();
  const runner = params.runner ?? runCommandDefault;

  const whisper = await detectWhisperBackends(params.config, runner);
  const servicePaths =
    targetPlatform === "linux"
      ? [
          join(home, ".config", "systemd", "user", "com.lifeos.voice-inbox.service"),
          join(home, ".config", "systemd", "user", "com.lifeos.voice-inbox.path"),
        ]
      : [join(home, "Library", "LaunchAgents", "com.lifeos.voice-inbox.plist")];

  return {
    platform: targetPlatform,
    configPath: params.configPath,
    configExists: existsSync(params.configPath),
    directories: {
      inboxDir: existsSync(params.config.inboxDir),
      outputDir: existsSync(params.config.outputDir),
      blogDir: existsSync(params.config.blogDir),
      archiveDir: existsSync(params.config.archiveDir),
      errorDir: existsSync(params.config.errorDir),
      cacheDir: existsSync(params.config.cacheDir),
    },
    tools: {
      bun: Bun.which("bun") || process.execPath || null,
      ffmpeg: whisper.ffmpegAvailable,
      claude: commandExists(params.config.claude.binary),
      python: whisper.pythonAvailable,
      fasterWhisper: whisper.fasterWhisperAvailable,
      mlxWhisper: whisper.mlxWhisperAvailable,
      whisperCli: whisper.whisperCliAvailable,
      cudaAvailable: whisper.cudaAvailable,
      gpuName: whisper.gpuName,
      activeWhisperBackend: whisper.activeBackend,
    },
    serviceInstalled: servicePaths.every((p) => existsSync(p)),
    servicePaths,
  };
}

function parseInstallArgs(argv: string[]) {
  let command: "install" | "check" = "install";
  let initOnly = false;
  let dryRun = false;
  let targetPlatform: TargetPlatform | undefined;
  let configPath: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "check") {
      command = "check";
    } else if (arg === "install") {
      command = "install";
    } else if (arg === "--init" || arg === "init") {
      initOnly = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--platform" && argv[i + 1]) {
      targetPlatform = resolveTargetPlatform(argv[i + 1]);
      i += 1;
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = argv[i + 1];
      i += 1;
    }
  }

  return { command, initOnly, dryRun, targetPlatform, configPath, jsonOutput };
}

export async function runInstallCli(argv: string[]): Promise<number> {
  const args = parseInstallArgs(argv);
  const loaded = loadConfig(args.configPath);

  if (args.command === "check") {
    const report = await runCheck({
      config: loaded.config,
      configPath: loaded.configPath,
      targetPlatform: args.targetPlatform,
    });

    if (args.jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }

    console.log(`LifeOS Voice Inbox sjekk (${report.platform})`);
    console.log(`Konfigurasjon: ${report.configPath} (${report.configExists ? "funnet" : "bruker standard"})`);
    console.log("\nMapper:");
    for (const [key, ok] of Object.entries(report.directories)) {
      console.log(`  ${ok ? "[OK]" : "[MANGLER]"} ${key}: ${loaded.config[key as keyof VoiceInboxConfig]}`);
    }
    console.log("\nVerktoy og Whisper:");
    console.log(`  bun: ${report.tools.bun ? "OK" : "MANGLER"}`);
    console.log(`  ffmpeg: ${report.tools.ffmpeg ? "OK" : "MANGLER"}`);
    console.log(`  claude: ${report.tools.claude ? "OK" : "MANGLER"}`);
    console.log(`  python: ${report.tools.python ? "OK" : "MANGLER"}`);
    console.log(`  faster-whisper: ${report.tools.fasterWhisper ? "OK" : "ikke installert"}`);
    console.log(`  mlx_whisper: ${report.tools.mlxWhisper ? "OK" : "ikke installert"}`);
    console.log(`  whisper-cli: ${report.tools.whisperCli ? "OK" : "ikke installert"}`);
    if (report.tools.gpuName) {
      console.log(
        `  GPU: ${report.tools.gpuName} (CUDA i Python: ${report.tools.cudaAvailable ? "ja" : "nei"})`
      );
    }
    console.log(`  Aktiv backend: ${report.tools.activeWhisperBackend ?? "ingen funnet"}`);
    console.log(
      `\nTjeneste (${report.platform}): ${report.serviceInstalled ? "installert" : "ikke installert"}`
    );
    for (const p of report.servicePaths) {
      console.log(`  ${p}`);
    }
    return 0;
  }

  const res = await runInstall({
    config: loaded.config,
    configPath: loaded.configPath,
    targetPlatform: args.targetPlatform,
    dryRun: args.dryRun,
    initOnly: args.initOnly,
  });

  if (args.jsonOutput) {
    console.log(JSON.stringify(res, null, 2));
    return res.activationErrors.length > 0 ? 1 : 0;
  }

  const heading = args.dryRun
    ? `DRY-RUN for ${res.plan.platform} (ingen endringer skrevet)`
    : `Installasjon fullfort for ${res.plan.platform}`;
  console.log(heading);

  console.log("\nMapper:");
  for (const dir of res.plan.directories) {
    console.log(`  - ${dir}`);
  }

  console.log(
    `\nKonfigurasjon: ${res.plan.configFile.path} (${
      res.plan.configFile.willCreate ? "opprettes" : "beholdes uendret"
    })`
  );

  if (res.plan.serviceFiles.length > 0) {
    console.log("\nTjenestefiler:");
    for (const sf of res.plan.serviceFiles) {
      console.log(`  - ${sf.path}`);
      if (args.dryRun) {
        console.log("---");
        console.log(sf.content.trimEnd());
        console.log("---");
      }
    }
  }

  if (res.activationErrors.length > 0) {
    console.error("\nAdvarsel under aktivering:");
    for (const err of res.activationErrors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  return 0;
}

if (import.meta.main) {
  const code = await runInstallCli(process.argv.slice(2));
  process.exit(code);
}
