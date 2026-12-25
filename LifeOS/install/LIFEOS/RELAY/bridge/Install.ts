#!/usr/bin/env bun
/**
 * Cross-platform service installer for LifeOS Tex / Relay.
 *
 * - Linux: installs systemd user unit (~/.config/systemd/user/com.lifeos.relay.service)
 * - macOS: installs launchd agent (~/Library/LaunchAgents/com.lifeos.relay.plist)
 * - Initializes ~/.claude/LIFEOS/USER/RELAY/config.json and secrets/ from template if missing.
 *
 * Usage:
 *   bun RELAY/bridge/Install.ts install [--dry-run] [--config <path>]
 *   bun RELAY/bridge/Install.ts init [--dry-run] [--config <path>]
 *   bun RELAY/bridge/Install.ts check [--config <path>]
 *   bun RELAY/bridge/Install.ts status
 *   bun RELAY/bridge/Install.ts uninstall [--dry-run]
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expandHome, resolveCacheDir, resolveConfigPath } from "../config";
import { runHealthCheck } from "./relay";

const BRIDGE_DIR = dirname(resolve(import.meta.path));
const RELAY_ROOT = dirname(BRIDGE_DIR);
const RELAY_SCRIPT = join(BRIDGE_DIR, "relay.ts");
const CONFIG_EXAMPLE = join(RELAY_ROOT, "config.example.json");

export const SYSTEMD_SERVICE_NAME = "com.lifeos.relay.service";
export const LAUNCHD_LABEL = "com.lifeos.relay";

export function resolveBunBinary(): string {
  const res = Bun.spawnSync(["which", "bun"], { stdout: "pipe", stderr: "ignore" });
  const found = new TextDecoder().decode(res.stdout).trim();
  return found || join(homedir(), ".local", "bin", "bun");
}

export function renderSystemdUnit(params: {
  bunBin: string;
  relayScript: string;
  configPath: string;
  homeDir: string;
  cacheDir: string;
}): string {
  const pathEnv = `${join(params.homeDir, ".local", "bin")}:/usr/local/bin:/usr/bin:/bin`;
  return [
    "[Unit]",
    "Description=LifeOS Tex / Relay Bridge (Text your DA)",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${params.bunBin} run ${params.relayScript} --config ${params.configPath}`,
    `WorkingDirectory=${params.homeDir}`,
    "Restart=on-failure",
    "RestartSec=5",
    `Environment=HOME=${params.homeDir}`,
    `Environment=PATH=${pathEnv}`,
    `Environment=LIFEOS_RELAY_CONFIG=${params.configPath}`,
    `Environment=LIFEOS_RELAY_CACHE_DIR=${params.cacheDir}`,
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderLaunchdPlist(params: {
  bunBin: string;
  relayScript: string;
  configPath: string;
  homeDir: string;
  cacheDir: string;
}): string {
  const logDir = join(params.cacheDir, "logs");
  const pathEnv = `${join(params.homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(params.bunBin)}</string>
    <string>run</string>
    <string>${xmlEscape(params.relayScript)}</string>
    <string>--config</string>
    <string>${xmlEscape(params.configPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(params.homeDir)}</string>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
    <key>LIFEOS_RELAY_CONFIG</key>
    <string>${xmlEscape(params.configPath)}</string>
    <key>LIFEOS_RELAY_CACHE_DIR</key>
    <string>${xmlEscape(params.cacheDir)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, "relay.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, "relay.err.log"))}</string>
</dict>
</plist>
`;
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function initUserConfig(configPath: string, dryRun: boolean): void {
  const dir = dirname(configPath);
  const secretsDir = join(dir, "secrets");
  const stateDir = join(dir, "state");
  const cacheDir = resolveCacheDir();

  if (dryRun) {
    console.log(`[dry-run] Ensure directories: ${dir}, ${secretsDir} (0700), ${stateDir}, ${cacheDir}`);
    if (!existsSync(configPath)) {
      console.log(`[dry-run] Copy ${CONFIG_EXAMPLE} -> ${configPath}`);
    }
    return;
  }

  mkdirSync(dir, { recursive: true });
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(cacheDir, "logs"), { recursive: true });
  mkdirSync(join(cacheDir, "audio"), { recursive: true });
  mkdirSync(join(cacheDir, "downloads"), { recursive: true });

  if (!existsSync(configPath)) {
    copyFileSync(CONFIG_EXAMPLE, configPath);
    chmodSync(configPath, 0o600);
    console.log(`Initialized config from template: ${configPath}`);
  } else {
    console.log(`Config already exists: ${configPath}`);
  }
}

function installService(configPath: string, dryRun: boolean): void {
  initUserConfig(configPath, dryRun);

  const homeDir = homedir();
  const cacheDir = resolveCacheDir();
  const bunBin = resolveBunBinary();

  if (process.platform === "darwin") {
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const content = renderLaunchdPlist({
      bunBin,
      relayScript: RELAY_SCRIPT,
      configPath,
      homeDir,
      cacheDir,
    });
    if (dryRun) {
      console.log(`[dry-run] Would write launchd plist: ${plistPath}`);
      console.log(content);
      console.log(`[dry-run] launchctl unload ${plistPath} (if loaded)`);
      console.log(`[dry-run] launchctl load -w ${plistPath}`);
      return;
    }
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, content, "utf-8");
    Bun.spawnSync(["launchctl", "unload", plistPath], { stdout: "ignore", stderr: "ignore" });
    const res = Bun.spawnSync(["launchctl", "load", "-w", plistPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`launchctl load failed: ${new TextDecoder().decode(res.stderr)}`);
    }
    console.log(`Installed and loaded macOS launchd agent: ${plistPath}`);
    return;
  }

  // Linux systemd user unit
  const unitDir = expandHome("~/.config/systemd/user");
  const unitPath = join(unitDir, SYSTEMD_SERVICE_NAME);
  const content = renderSystemdUnit({
    bunBin,
    relayScript: RELAY_SCRIPT,
    configPath,
    homeDir,
    cacheDir,
  });

  if (dryRun) {
    console.log(`[dry-run] Would write systemd user unit: ${unitPath}`);
    console.log(content);
    console.log("[dry-run] systemctl --user daemon-reload");
    console.log(`[dry-run] systemctl --user enable --now ${SYSTEMD_SERVICE_NAME}`);
    return;
  }

  mkdirSync(unitDir, { recursive: true });
  writeFileSync(unitPath, content, "utf-8");
  const reload = Bun.spawnSync(["systemctl", "--user", "daemon-reload"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (reload.exitCode !== 0) {
    throw new Error(`systemctl daemon-reload failed: ${new TextDecoder().decode(reload.stderr)}`);
  }
  const enable = Bun.spawnSync(
    ["systemctl", "--user", "enable", "--now", SYSTEMD_SERVICE_NAME],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (enable.exitCode !== 0) {
    throw new Error(`systemctl enable failed: ${new TextDecoder().decode(enable.stderr)}`);
  }
  console.log(`Installed and started systemd user service: ${unitPath}`);
}

function uninstallService(dryRun: boolean): void {
  const homeDir = homedir();
  if (process.platform === "darwin") {
    const plistPath = join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    if (dryRun) {
      console.log(`[dry-run] launchctl unload -w ${plistPath}`);
      console.log(`[dry-run] Remove ${plistPath}`);
      return;
    }
    Bun.spawnSync(["launchctl", "unload", "-w", plistPath], { stdout: "ignore", stderr: "ignore" });
    if (existsSync(plistPath)) unlinkSync(plistPath);
    console.log(`Uninstalled launchd agent: ${plistPath}`);
    return;
  }

  const unitPath = expandHome(`~/.config/systemd/user/${SYSTEMD_SERVICE_NAME}`);
  if (dryRun) {
    console.log(`[dry-run] systemctl --user disable --now ${SYSTEMD_SERVICE_NAME}`);
    console.log(`[dry-run] Remove ${unitPath}`);
    console.log("[dry-run] systemctl --user daemon-reload");
    return;
  }
  Bun.spawnSync(["systemctl", "--user", "disable", "--now", SYSTEMD_SERVICE_NAME], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (existsSync(unitPath)) unlinkSync(unitPath);
  Bun.spawnSync(["systemctl", "--user", "daemon-reload"], { stdout: "ignore", stderr: "ignore" });
  console.log(`Uninstalled systemd user service: ${unitPath}`);
}

function serviceStatus(): void {
  if (process.platform === "darwin") {
    const res = Bun.spawnSync(["launchctl", "list", LAUNCHD_LABEL], {
      stdout: "pipe",
      stderr: "pipe",
    });
    console.log(
      res.exitCode === 0
        ? new TextDecoder().decode(res.stdout).trim()
        : `${LAUNCHD_LABEL} is not loaded.`,
    );
    return;
  }

  const res = Bun.spawnSync(
    ["systemctl", "--user", "status", SYSTEMD_SERVICE_NAME, "--no-pager"],
    { stdout: "pipe", stderr: "pipe" },
  );
  console.log(
    new TextDecoder().decode(res.stdout).trim() ||
      new TextDecoder().decode(res.stderr).trim() ||
      `${SYSTEMD_SERVICE_NAME} is not installed.`,
  );
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const subcommand = argv[0] || "help";
  let dryRun = false;
  let explicitConfig: string | undefined;

  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--dry-run") dryRun = true;
    else if (argv[i] === "--config" && argv[i + 1]) explicitConfig = argv[++i];
  }

  const configPath = resolveConfigPath(explicitConfig);

  try {
    if (subcommand === "init") {
      initUserConfig(configPath, dryRun);
    } else if (subcommand === "install") {
      installService(configPath, dryRun);
    } else if (subcommand === "uninstall") {
      uninstallService(dryRun);
    } else if (subcommand === "status") {
      serviceStatus();
    } else if (subcommand === "check") {
      const report = runHealthCheck(explicitConfig);
      console.log(report.lines.join("\n"));
      process.exit(report.ok ? 0 : 1);
    } else {
      console.log(
        [
          "LifeOS Tex / Relay Installer",
          "",
          "Usage:",
          "  bun RELAY/bridge/Install.ts init [--dry-run] [--config <path>]",
          "  bun RELAY/bridge/Install.ts install [--dry-run] [--config <path>]",
          "  bun RELAY/bridge/Install.ts check [--config <path>]",
          "  bun RELAY/bridge/Install.ts status",
          "  bun RELAY/bridge/Install.ts uninstall [--dry-run]",
        ].join("\n"),
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
