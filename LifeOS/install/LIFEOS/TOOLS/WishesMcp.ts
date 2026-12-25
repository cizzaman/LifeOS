#!/usr/bin/env bun
/**
 * WishesMcp.ts — Lightweight stdio MCP server for LifeOS Change Wishes & Worklist (`F-098`).
 *
 * Reads newline-delimited JSON-RPC 2.0 messages from stdin and writes JSON-RPC 2.0
 * responses to stdout (MCP 2025-03-26). Exposes ONLY the 7 Change Wishes tools plus
 * `worklist`:
 *   - list_change_wishes
 *   - read_change_wish
 *   - read_change_wish_attachment
 *   - set_change_wish_status
 *   - create_change_wish
 *   - update_change_wish
 *   - withdraw_change_wish
 *   - worklist
 *
 * Modes:
 *   - Default (proxy): forwards requests to `${PULSE_BASE}/mcp` (default http://127.0.0.1:31337/mcp).
 *   - `--local`: runs directly in-process against `PULSE/modules/wishes.ts` and `worklist.ts`.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/WishesMcp.ts --help
 */

import { type KeyRing } from "../PULSE/lib/crypto";
import type { McpToolDef, OperationContext } from "../PULSE/lib/operation-catalog";
import { logOpsEvent } from "../PULSE/lib/ops-events";
import { isReadOnly } from "../PULSE/lib/read-only";
import { sanitize } from "../PULSE/lib/sanitize";
import { getWishesMcpTools, type WishesModuleOptions } from "../PULSE/modules/wishes";
import { getWorklistMcpTools, type WorklistModuleOptions } from "../PULSE/modules/worklist";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
export const WISHES_MCP_SERVER_NAME = "lifeos-wishes-mcp";
export const WISHES_MCP_SERVER_VERSION = "1.0.0";
export const DEFAULT_PULSE_BASE = "http://127.0.0.1:31337";

export const WISHES_MCP_TOOL_NAMES = [
  "list_change_wishes",
  "read_change_wish",
  "read_change_wish_attachment",
  "set_change_wish_status",
  "create_change_wish",
  "update_change_wish",
  "withdraw_change_wish",
  "worklist",
] as const;

const SCOPED_TOOL_SET = new Set<string>(WISHES_MCP_TOOL_NAMES);

export const WISHES_MCP_USAGE = `LifeOS Wishes MCP — stdio JSON-RPC 2.0 server (MCP ${MCP_PROTOCOL_VERSION})

Exposes the 7 Change Wishes tools + worklist:
  ${WISHES_MCP_TOOL_NAMES.join(", ")}

Usage:
  bun LifeOS/install/LIFEOS/TOOLS/WishesMcp.ts [options]

Options:
  --help, -h             Show this help message and exit 0
  --local                Execute directly against local wishes.ts / worklist.ts (no Pulse HTTP)
  --pulse-url <url>      Pulse base URL (default: PULSE_BASE or ${DEFAULT_PULSE_BASE})
  --token <token>        Optional Bearer token for Pulse /mcp (or LIFEOS_MCP_TOKEN env)
  --state-dir <path>     Override Pulse state directory in --local mode
  --allow-writes         Allow write tools in --local mode (default: true in --local)
  --read-only            Disable write tools in --local mode
  --max-output-bytes <n> Cap tool output byte size (default: ${DEFAULT_MAX_OUTPUT_BYTES})
`;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface WishesMcpCliOptions {
  help: boolean;
  local: boolean;
  pulseUrl: string;
  token?: string;
  stateDir?: string;
  allowWrites: boolean;
  readOnly: boolean;
  maxOutputBytes: number;
}

export interface WishesMcpHandlerOptions {
  local?: boolean;
  pulseUrl?: string;
  token?: string;
  stateDir?: string;
  keyRing?: KeyRing;
  allowWrites?: boolean;
  readOnly?: boolean;
  maxOutputBytes?: number;
  actor?: string;
  fetchFn?: FetchLike;
  wishesOpts?: WishesModuleOptions;
  worklistOpts?: WorklistModuleOptions;
}

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

export function parseWishesMcpArgs(argv: readonly string[]): WishesMcpCliOptions {
  let help = false;
  let local = false;
  let pulseUrl = (process.env.PULSE_BASE ?? DEFAULT_PULSE_BASE).trim().replace(/\/+$/, "");
  let token = (process.env.LIFEOS_MCP_TOKEN ?? "").trim() || undefined;
  let stateDir = (process.env.LIFEOS_PULSE_STATE_DIR ?? "").trim() || undefined;
  let allowWrites = true;
  let readOnly = false;
  let maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--local") {
      local = true;
    } else if (arg === "--allow-writes") {
      allowWrites = true;
    } else if (arg === "--read-only") {
      readOnly = true;
      allowWrites = false;
    } else if (arg === "--pulse-url" && i + 1 < argv.length) {
      pulseUrl = argv[++i]!.trim().replace(/\/+$/, "");
    } else if (arg.startsWith("--pulse-url=")) {
      pulseUrl = arg.slice("--pulse-url=".length).trim().replace(/\/+$/, "");
    } else if (arg === "--token" && i + 1 < argv.length) {
      token = argv[++i]!.trim() || undefined;
    } else if (arg.startsWith("--token=")) {
      token = arg.slice("--token=".length).trim() || undefined;
    } else if (arg === "--state-dir" && i + 1 < argv.length) {
      stateDir = argv[++i]!.trim() || undefined;
    } else if (arg.startsWith("--state-dir=")) {
      stateDir = arg.slice("--state-dir=".length).trim() || undefined;
    } else if (arg === "--max-output-bytes" && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(n) && n >= 256) maxOutputBytes = n;
    } else if (arg.startsWith("--max-output-bytes=")) {
      const n = Number.parseInt(arg.slice("--max-output-bytes=".length), 10);
      if (Number.isFinite(n) && n >= 256) maxOutputBytes = n;
    }
  }

  return {
    help,
    local,
    pulseUrl: pulseUrl || DEFAULT_PULSE_BASE,
    token,
    stateDir,
    allowWrites,
    readOnly,
    maxOutputBytes,
  };
}

function makeRpcResult(id: string | number | null, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function makeRpcError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return { text: input, truncated: false };
  const suffix = `\n[truncated to ${maxBytes} bytes]`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const buf = Buffer.from(input, "utf8");
  let end = budget;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return { text: `${buf.subarray(0, end).toString("utf8")}${suffix}`, truncated: true };
}

function buildLocalToolMap(opts: WishesMcpHandlerOptions): Map<string, McpToolDef> {
  const wishesOpts: WishesModuleOptions = {
    stateDir: opts.stateDir,
    keyRing: opts.keyRing,
    ...(opts.wishesOpts ?? {}),
  };
  const worklistOpts: WorklistModuleOptions = {
    stateDir: opts.stateDir,
    keyRing: opts.keyRing,
    ...(opts.worklistOpts ?? {}),
  };

  const map = new Map<string, McpToolDef>();
  for (const t of [...getWishesMcpTools(wishesOpts), ...getWorklistMcpTools(worklistOpts)]) {
    if (SCOPED_TOOL_SET.has(t.name)) {
      map.set(t.name, t);
    }
  }
  return map;
}

/**
 * Create a single-line JSON-RPC 2.0 handler for stdio processing.
 * Returns a serialized JSON-RPC response string, or `null` for notifications/blank lines.
 */
export function createWishesMcpHandler(
  opts: WishesMcpHandlerOptions = {},
): (rawLine: string) => Promise<string | null> {
  const isLocal = Boolean(opts.local);
  const pulseBase = (opts.pulseUrl ?? process.env.PULSE_BASE ?? DEFAULT_PULSE_BASE)
    .trim()
    .replace(/\/+$/, "");
  const fetchFn: FetchLike = opts.fetchFn ?? fetch;
  const maxOutputBytes = Math.max(256, Math.floor(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES));
  const actor = (opts.actor ?? "local-principal").trim() || "local-principal";
  const allowWrites = opts.readOnly ? false : (opts.allowWrites ?? true);
  const localTools = isLocal ? buildLocalToolMap(opts) : null;

  return async (rawLine: string): Promise<string | null> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    let msg: JsonRpcMessage;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return makeRpcError(null, -32600, "Invalid Request: expected JSON object");
      }
      msg = parsed as JsonRpcMessage;
    } catch {
      return makeRpcError(null, -32700, "Parse error: invalid JSON");
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const reqId: string | number | null =
      typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null ? msg.id : null;

    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method.trim()) {
      return makeRpcError(reqId, -32600, "Invalid JSON-RPC 2.0 request");
    }

    const method = msg.method.trim();

    // JSON-RPC notifications emit no response line on stdio
    if (method === "notifications/initialized" || (!hasId && method.startsWith("notifications/"))) {
      if (!isLocal) {
        try {
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "X-LifeOS-Mcp": "wishes-stdio",
          };
          if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
          await fetchFn(`${pulseBase}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify(msg),
          });
        } catch {
          // Best-effort notification forwarding
        }
      }
      return null;
    }

    // ── Local in-process mode (`--local`) ──
    if (isLocal && localTools) {
      if (method === "initialize") {
        return makeRpcResult(reqId, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: {
            name: WISHES_MCP_SERVER_NAME,
            version: WISHES_MCP_SERVER_VERSION,
          },
          capabilities: { tools: {} },
        });
      }

      if (method === "ping") {
        return makeRpcResult(reqId, {});
      }

      if (method === "tools/list") {
        const readOnlyActive = Boolean(opts.readOnly) || isReadOnly();
        const tools = Array.from(localTools.values())
          .filter((t) => !(t.write && (!allowWrites || readOnlyActive)))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: {
              readOnlyHint: !t.write,
              destructiveHint: false,
              openWorldHint: false,
            },
          }));
        return makeRpcResult(reqId, { tools });
      }

      if (method === "tools/call") {
        const started = performance.now();
        const rawParams = msg.params;
        if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
          return makeRpcError(reqId, -32602, "Invalid params: expected object");
        }
        const params = rawParams as Record<string, unknown>;
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (!name || !SCOPED_TOOL_SET.has(name)) {
          return makeRpcError(reqId, -32602, `Tool '${name}' is outside WishesMcp scope`);
        }
        const tool = localTools.get(name);
        if (!tool) {
          return makeRpcError(reqId, -32602, `Unknown tool: ${name}`);
        }

        const readOnlyActive = Boolean(opts.readOnly) || isReadOnly();
        if (tool.write && (readOnlyActive || !allowWrites)) {
          return makeRpcResult(reqId, {
            isError: true,
            content: [
              {
                type: "text",
                text: readOnlyActive
                  ? `Write tool '${name}' is blocked in read-only mode.`
                  : `Write tool '${name}' is disabled by local policy.`,
              },
            ],
            _meta: { via: "mcp", tool: name },
          });
        }

        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        const ctx: OperationContext = {
          actor,
          interactive: false,
          via: "mcp",
          readOnly: readOnlyActive,
        };

        try {
          const out = await tool.handler(args, ctx);
          let truncated = false;
          let remaining = maxOutputBytes;
          const sanitizedContent = (out.content ?? []).map((block) => {
            if (block.type === "text" && typeof block.text === "string") {
              const cut = truncateUtf8(sanitize(block.text), remaining);
              if (cut.truncated) truncated = true;
              remaining = Math.max(0, remaining - Buffer.byteLength(cut.text, "utf8"));
              return { ...block, text: cut.text };
            }
            return block;
          });

          const durationMs = Math.max(0, Math.round(performance.now() - started));
          logOpsEvent({
            eventType: "mcp.called",
            category: "mcp",
            severity: out.isError ? "warn" : "info",
            actor,
            route: "/mcp",
            durationMs,
            detail: { tool: name, mode: "stdio-local", status: out.isError ? "error" : "ok", truncated },
            stateDir: opts.stateDir,
          });

          return makeRpcResult(reqId, {
            content: sanitizedContent,
            ...(out.isError ? { isError: true } : {}),
            ...(!truncated && out.structuredContent !== undefined
              ? { structuredContent: out.structuredContent }
              : {}),
            _meta: { via: "mcp", tool: name, truncated },
          });
        } catch (err) {
          return makeRpcResult(reqId, {
            isError: true,
            content: [
              {
                type: "text",
                text: sanitize(err instanceof Error ? err.message : String(err)),
              },
            ],
            _meta: { via: "mcp", tool: name },
          });
        }
      }

      return makeRpcError(reqId, -32601, `Method not found: ${method}`);
    }

    // ── Proxy mode (forwards locally to PULSE_BASE + "/mcp") ──
    if (method === "tools/call") {
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : null;
      const toolName = typeof params?.name === "string" ? params.name.trim() : "";
      if (!toolName || !SCOPED_TOOL_SET.has(toolName)) {
        return makeRpcError(reqId, -32602, `Tool '${toolName}' is not exposed by WishesMcp`);
      }
    }

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-LifeOS-Mcp": "wishes-stdio",
      };
      if (opts.token) {
        headers.Authorization = `Bearer ${opts.token}`;
      }

      const res = await fetchFn(`${pulseBase}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify(msg),
      });

      if (res.status === 202) return null;

      if (!res.ok) {
        let errDetail = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as Record<string, unknown>;
          if (typeof body.message === "string") errDetail = `${errDetail}: ${body.message}`;
        } catch {
          /* ignore */
        }
        return makeRpcError(reqId, -32000, `Pulse MCP error (${errDetail})`);
      }

      const body = (await res.json()) as Record<string, unknown>;

      // Filter tools/list response to the 7 wishes tools + worklist (single page, no nextCursor)
      if (
        method === "tools/list" &&
        body.result &&
        typeof body.result === "object" &&
        Array.isArray((body.result as Record<string, unknown>).tools)
      ) {
        const resultObj = body.result as Record<string, unknown>;
        const filteredTools = (resultObj.tools as Array<{ name?: string }>).filter(
          (t) => typeof t?.name === "string" && SCOPED_TOOL_SET.has(t.name),
        );
        return JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          result: { tools: filteredTools },
        });
      }

      return JSON.stringify(body);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return makeRpcError(reqId, -32000, `Pulse MCP server unreachable at ${pulseBase}/mcp (${reason})`);
    }
  };
}

export async function processStdioLines(
  lines: AsyncIterable<string> | Iterable<string>,
  handler: (rawLine: string) => Promise<string | null>,
  writeOut: (line: string) => void,
): Promise<void> {
  for await (const line of lines) {
    const response = await handler(line);
    if (response !== null) {
      writeOut(response);
    }
  }
}

async function* readLinesFromStdin(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      yield line;
      idx = buffer.indexOf("\n");
    }
  }
  const tail = (buffer + decoder.decode()).replace(/\r$/, "");
  if (tail.length > 0) yield tail;
}

async function main(): Promise<void> {
  const cli = parseWishesMcpArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(WISHES_MCP_USAGE);
    process.exit(0);
  }

  const handler = createWishesMcpHandler({
    local: cli.local,
    pulseUrl: cli.pulseUrl,
    token: cli.token,
    stateDir: cli.stateDir,
    allowWrites: cli.allowWrites,
    readOnly: cli.readOnly,
    maxOutputBytes: cli.maxOutputBytes,
  });

  await processStdioLines(readLinesFromStdin(), handler, (line) => {
    process.stdout.write(`${line}\n`);
  });
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  main().catch((err) => {
    process.stderr.write(`WishesMcp fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
