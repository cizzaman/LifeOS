#!/usr/bin/env bun
/**
 * Cloudflare Worker deployment helper for LifeOS Relay.
 *
 * Usage:
 *   bun RELAY/worker/deploy.ts first [--sender +4790000000] [--dry-run]
 *   bun RELAY/worker/deploy.ts deploy [--dry-run]
 *   bun RELAY/worker/deploy.ts status
 */

import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expandHome } from "../config";

const WORKER_DIR = dirname(resolve(import.meta.path));
const WRANGLER_EXAMPLE = join(WORKER_DIR, "wrangler.toml.example");
const WRANGLER_TOML = join(WORKER_DIR, "wrangler.toml");
const SECRETS_DIR = expandHome("~/.claude/LIFEOS/USER/RELAY/secrets");

interface CliFlags {
  command: string;
  sender?: string;
  dryRun: boolean;
}

function parseFlags(argv: string[]): CliFlags {
  const command = argv[0] || "help";
  let sender: string | undefined;
  let dryRun = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--sender" && argv[i + 1]) {
      sender = argv[++i];
    }
  }
  return { command, sender, dryRun };
}

function runWrangler(args: string[], stdinText?: string, dryRun = false): string {
  const printable = `wrangler ${args.join(" ")}`;
  if (dryRun) {
    console.log(`[dry-run] ${printable}`);
    return "";
  }
  const proc = Bun.spawnSync(["wrangler", ...args], {
    cwd: WORKER_DIR,
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${printable}):\n${stderr || stdout}`);
  }
  return stdout;
}

function ensureSecretFile(filename: string, bytes = 32, dryRun = false): { path: string; value: string } {
  const target = join(SECRETS_DIR, filename);
  if (existsSync(target)) {
    const existing = readFileSync(target, "utf-8").trim();
    if (existing) {
      return { path: target, value: existing };
    }
  }
  const value = randomBytes(bytes).toString("hex");
  if (dryRun) {
    console.log(`[dry-run] Would generate secret file: ${target} (0600)`);
    return { path: target, value };
  }
  mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(target, `${value}\n`, { mode: 0o600 });
  chmodSync(target, 0o600);
  console.log(`Created secret file: ${target}`);
  return { path: target, value };
}

function extractKvId(wranglerOutput: string): string | null {
  const match = /id\s*=\s*"([a-f0-9]{16,})"/i.exec(wranglerOutput);
  return match ? match[1] : null;
}

function ensureWranglerConfig(kvId: string | null, sender: string | undefined, dryRun: boolean): void {
  if (!existsSync(WRANGLER_TOML)) {
    if (dryRun) {
      console.log(`[dry-run] Would copy ${WRANGLER_EXAMPLE} -> ${WRANGLER_TOML}`);
      return;
    }
    copyFileSync(WRANGLER_EXAMPLE, WRANGLER_TOML);
  }
  if (dryRun) return;

  let content = readFileSync(WRANGLER_TOML, "utf-8");
  if (kvId) {
    content = content.replace("REPLACE_WITH_KV_NAMESPACE_ID", kvId);
  }
  if (sender) {
    content = content.replace(/ALLOWED_SENDERS\s*=\s*"[^"]*"/, `ALLOWED_SENDERS = "${sender}"`);
  }
  writeFileSync(WRANGLER_TOML, content, "utf-8");
}

function firstDeploy(flags: CliFlags): void {
  console.log("Setting up LifeOS Relay Cloudflare Worker...");

  if (!flags.dryRun) {
    const check = Bun.spawnSync(["which", "wrangler"]);
    if (check.exitCode !== 0) {
      throw new Error(
        "wrangler CLI not found. Install it with: bun add -g wrangler && wrangler login",
      );
    }
  }

  let kvId: string | null = null;
  if (!existsSync(WRANGLER_TOML) || readFileSync(WRANGLER_TOML, "utf-8").includes("REPLACE_WITH_KV_NAMESPACE_ID")) {
    const out = runWrangler(["kv", "namespace", "create", "RELAY_QUEUE"], undefined, flags.dryRun);
    kvId = extractKvId(out);
    if (!flags.dryRun && !kvId) {
      console.warn(
        "Could not parse KV namespace ID automatically. Update id in wrangler.toml before deploying.",
      );
    }
  }

  ensureWranglerConfig(kvId, flags.sender, flags.dryRun);

  const apiToken = ensureSecretFile("worker-token", 32, flags.dryRun);
  const webhookSecret = ensureSecretFile("linq-webhook-secret", 32, flags.dryRun);

  runWrangler(["secret", "put", "RELAY_API_TOKEN"], `${apiToken.value}\n`, flags.dryRun);
  runWrangler(["secret", "put", "LINQ_WEBHOOK_SECRET"], `${webhookSecret.value}\n`, flags.dryRun);

  const deployOut = runWrangler(["deploy"], undefined, flags.dryRun);
  if (deployOut.trim()) {
    console.log(deployOut.trim());
  }

  console.log("\nDone.");
  console.log(`Worker Bearer token saved to: ${apiToken.path}`);
  console.log(`Linq webhook secret saved to: ${webhookSecret.path}`);
  console.log("Next step: run bun RELAY/worker/LinqSetup.ts --register --worker-url <your-worker-url>");
}

function redeploy(flags: CliFlags): void {
  if (!flags.dryRun && !existsSync(WRANGLER_TOML)) {
    throw new Error(
      `Missing ${WRANGLER_TOML}. Run "bun RELAY/worker/deploy.ts first" for initial setup.`,
    );
  }
  const out = runWrangler(["deploy"], undefined, flags.dryRun);
  if (out.trim()) console.log(out.trim());
}

function showStatus(): void {
  console.log(`Worker directory: ${WORKER_DIR}`);
  console.log(`wrangler.toml:    ${existsSync(WRANGLER_TOML) ? "present" : "missing"}`);
  console.log(
    `worker-token:     ${existsSync(join(SECRETS_DIR, "worker-token")) ? "present" : "missing"}`,
  );
  console.log(
    `webhook-secret:   ${existsSync(join(SECRETS_DIR, "linq-webhook-secret")) ? "present" : "missing"}`,
  );
}

if (import.meta.main) {
  const flags = parseFlags(process.argv.slice(2));
  try {
    if (flags.command === "first") {
      firstDeploy(flags);
    } else if (flags.command === "deploy") {
      redeploy(flags);
    } else if (flags.command === "status") {
      showStatus();
    } else {
      console.log(
        [
          "LifeOS Relay Worker Deploy CLI",
          "",
          "Usage:",
          "  bun RELAY/worker/deploy.ts first [--sender +4790000000] [--dry-run]",
          "  bun RELAY/worker/deploy.ts deploy [--dry-run]",
          "  bun RELAY/worker/deploy.ts status",
        ].join("\n"),
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
