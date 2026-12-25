#!/usr/bin/env bun
/**
 * Scriptable webhook registration helper for Linq API.
 *
 * Usage:
 *   bun RELAY/worker/LinqSetup.ts --register --worker-url https://... \
 *     [--api-key-file ~/.claude/LIFEOS/USER/RELAY/secrets/linq-api-key] \
 *     [--webhook-secret-file ~/.claude/LIFEOS/USER/RELAY/secrets/linq-webhook-secret] \
 *     [--dry-run]
 *   bun RELAY/worker/LinqSetup.ts --list [--api-key-file ...]
 *   bun RELAY/worker/LinqSetup.ts --delete <webhook-id> [--api-key-file ...]
 */

import { expandHome, readSecretFile } from "../config";

const DEFAULT_LINQ_API_BASE = "https://api.linqapp.com/v1";
const DEFAULT_API_KEY_FILE = "~/.claude/LIFEOS/USER/RELAY/secrets/linq-api-key";
const DEFAULT_WEBHOOK_SECRET_FILE = "~/.claude/LIFEOS/USER/RELAY/secrets/linq-webhook-secret";

interface LinqSetupOptions {
  action: "register" | "list" | "delete" | "help";
  apiBase: string;
  apiKeyFile: string;
  webhookSecretFile: string;
  workerUrl?: string;
  deleteId?: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): LinqSetupOptions {
  const opts: LinqSetupOptions = {
    action: "help",
    apiBase: process.env.LINQ_API_BASE || DEFAULT_LINQ_API_BASE,
    apiKeyFile: DEFAULT_API_KEY_FILE,
    webhookSecretFile: DEFAULT_WEBHOOK_SECRET_FILE,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--register") opts.action = "register";
    else if (arg === "--list") opts.action = "list";
    else if (arg === "--delete" && argv[i + 1]) {
      opts.action = "delete";
      opts.deleteId = argv[++i];
    } else if (arg === "--worker-url" && argv[i + 1]) {
      opts.workerUrl = argv[++i].replace(/\/+$/, "");
    } else if (arg === "--api-key-file" && argv[i + 1]) {
      opts.apiKeyFile = argv[++i];
    } else if (arg === "--webhook-secret-file" && argv[i + 1]) {
      opts.webhookSecretFile = argv[++i];
    } else if (arg === "--api-base" && argv[i + 1]) {
      opts.apiBase = argv[++i].replace(/\/+$/, "");
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    }
  }
  return opts;
}

async function linqRequest(
  apiBase: string,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Linq API ${method} ${path} failed (${response.status}): ${text}`);
  }
  return text ? JSON.parse(text) : { ok: true };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.action === "help") {
    console.log(
      [
        "LifeOS Relay Linq Webhook Setup",
        "",
        "Usage:",
        "  bun RELAY/worker/LinqSetup.ts --register --worker-url https://your-worker.workers.dev [--dry-run]",
        "  bun RELAY/worker/LinqSetup.ts --list",
        "  bun RELAY/worker/LinqSetup.ts --delete <webhook-id>",
        "",
        "Options:",
        `  --api-key-file <path>         (default: ${DEFAULT_API_KEY_FILE})`,
        `  --webhook-secret-file <path>  (default: ${DEFAULT_WEBHOOK_SECRET_FILE})`,
        "  --dry-run                     Print the request without calling Linq API",
      ].join("\n"),
    );
    return;
  }

  if (opts.action === "register") {
    if (!opts.workerUrl || !/^https:\/\/.+/.test(opts.workerUrl)) {
      throw new Error("--worker-url must be a valid https:// URL.");
    }
    const targetUrl = `${opts.workerUrl}/webhook/linq`;
    const payload = {
      url: targetUrl,
      events: ["message.received", "reaction.received"],
    };

    if (opts.dryRun) {
      console.log("[dry-run] POST", `${opts.apiBase}/webhooks`);
      console.log(
        JSON.stringify(
          {
            ...payload,
            secretFrom: expandHome(opts.webhookSecretFile),
            apiKeyFrom: expandHome(opts.apiKeyFile),
          },
          null,
          2,
        ),
      );
      return;
    }

    const apiKey = readSecretFile(opts.apiKeyFile, "Linq API key");
    const secret = readSecretFile(opts.webhookSecretFile, "Linq webhook secret");
    const result = await linqRequest(opts.apiBase, apiKey, "POST", "/webhooks", {
      ...payload,
      secret,
    });
    console.log("Webhook registered:");
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (opts.action === "list") {
    if (opts.dryRun) {
      console.log("[dry-run] GET", `${opts.apiBase}/webhooks`);
      return;
    }
    const apiKey = readSecretFile(opts.apiKeyFile, "Linq API key");
    const result = await linqRequest(opts.apiBase, apiKey, "GET", "/webhooks");
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (opts.action === "delete") {
    if (!opts.deleteId) {
      throw new Error("--delete requires a webhook ID.");
    }
    if (opts.dryRun) {
      console.log("[dry-run] DELETE", `${opts.apiBase}/webhooks/${opts.deleteId}`);
      return;
    }
    const apiKey = readSecretFile(opts.apiKeyFile, "Linq API key");
    const result = await linqRequest(
      opts.apiBase,
      apiKey,
      "DELETE",
      `/webhooks/${encodeURIComponent(opts.deleteId)}`,
    );
    console.log(JSON.stringify(result, null, 2));
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
