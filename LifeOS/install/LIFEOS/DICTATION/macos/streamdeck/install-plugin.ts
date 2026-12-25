#!/usr/bin/env bun
/**
 * macos/streamdeck/install-plugin.ts
 *
 * Packages and installs the LifeOS Dictation Stream Deck plugin bundle
 * (com.lifeos.dictation.sdPlugin) into Elgato Stream Deck's Plugins directory.
 *
 * Usage:
 *   bun install-plugin.ts [--dry-run] [--target <dir>]
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const PLUGIN_DIR_NAME = "com.lifeos.dictation.sdPlugin";

export interface InstallPluginOptions {
  dryRun?: boolean;
  targetPluginsDir?: string;
  bunPath?: string;
  dictationCliPath?: string;
}

export interface InstallPluginResult {
  pluginDir: string;
  filesWritten: string[];
  dryRun: boolean;
}

export function defaultStreamDeckPluginsDir(home: string = process.env.HOME ?? homedir()): string {
  return join(home, "Library", "Application Support", "com.elgato.StreamDeck", "Plugins");
}

export function renderLauncherScript(bunPath: string, dictationCliPath: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export LIFEOS_DICTATION_CLI="\${LIFEOS_DICTATION_CLI:-${dictationCliPath}}"
BUN_BIN="\${LIFEOS_BUN_PATH:-${bunPath}}"
if [[ ! -x "$BUN_BIN" ]]; then
  for candidate in "/opt/homebrew/bin/bun" "$HOME/.local/bin/bun" "/usr/local/bin/bun"; do
    if [[ -x "$candidate" ]]; then
      BUN_BIN="$candidate"
      break
    fi
  done
fi
exec "$BUN_BIN" "$SCRIPT_DIR/plugin.ts" "$@"
`;
}

export function installStreamDeckPlugin(
  options: InstallPluginOptions = {},
): InstallPluginResult {
  const dryRun = Boolean(options.dryRun);
  const home = process.env.HOME ?? homedir();
  const sourceDir = dirname(import.meta.path);
  const targetRoot = options.targetPluginsDir ?? defaultStreamDeckPluginsDir(home);
  const pluginDir = join(targetRoot, PLUGIN_DIR_NAME);
  const binDir = join(pluginDir, "bin");

  const bunPath =
    options.bunPath ??
    (existsSync("/opt/homebrew/bin/bun")
      ? "/opt/homebrew/bin/bun"
      : join(home, ".local", "bin", "bun"));
  const dictationCliPath =
    options.dictationCliPath ?? join(home, ".claude", "LIFEOS", "DICTATION", "Dictation.ts");

  const filesWritten = [
    join(pluginDir, "manifest.json"),
    join(binDir, "plugin.ts"),
    join(binDir, "plugin.sh"),
  ];

  if (!dryRun) {
    mkdirSync(binDir, { recursive: true });
    copyFileSync(resolve(sourceDir, "manifest.json"), filesWritten[0]!);
    copyFileSync(resolve(sourceDir, "plugin.ts"), filesWritten[1]!);
    writeFileSync(filesWritten[2]!, renderLauncherScript(bunPath, dictationCliPath), "utf-8");
    chmodSync(filesWritten[2]!, 0o755);
  }

  return { pluginDir, filesWritten, dryRun };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const targetIdx = args.indexOf("--target");
  const targetPluginsDir = targetIdx >= 0 ? args[targetIdx + 1] : undefined;

  const result = installStreamDeckPlugin({ dryRun, targetPluginsDir });
  const prefix = result.dryRun ? "[dry-run]" : "[ok]";
  console.log(`${prefix} Stream Deck plugin directory: ${result.pluginDir}`);
  for (const file of result.filesWritten) {
    console.log(`  - ${file}`);
  }
  if (!result.dryRun) {
    console.log("Restart Elgato Stream Deck to load the LifeOS Dictation actions.");
  }
}
