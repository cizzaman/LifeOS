/**
 * Streamable HTTP MCP Server & Operations Gateway (`F-098`, `F-119`, `F-128`, `F-129`, `F-130`, `F-131`).
 *
 * Endpoints:
 *   GET    /mcp             -> 6-theme HTML info page (no secrets; 405 if SSE-only Accept)
 *   HEAD   /mcp             -> 200 headers only
 *   POST   /mcp             -> Streamable HTTP JSON-RPC 2.0 (MCP 2025-03-26)
 *   DELETE /mcp             -> 405 Method Not Allowed
 *   GET    /api/operations  -> Machine-readable operations catalog filtered on active modules
 *
 * Security invariants:
 *   - Enforces `host-guard` (`isLoopbackHostHeader`), `tailnet-guard` (`tailnetDenial`), and
 *     optional timing-safe SHA-256 Bearer authentication (`LIFEOS_MCP_TOKENS`).
 *   - Enforces `[mcp]` policy (`allow_writes`, `allowed_tools`, `denied_tools`, `max_output_bytes`)
 *     and server-enforced read-only mode (`isReadOnly()`).
 *   - Always stamps `via: "mcp"` and `interactive: false` so machines can NEVER self-approve
 *     `confirm: true` operations; `call_operation` blocks `confirm: true` and directs to `request_action`.
 *   - Wraps untrusted user/file text output via `lib/sanitize.ts` (`wrapUntrusted`) and strips
 *     LLM special tokens / control characters on all text outputs.
 *   - Logs ONLY tool name, module, status, and duration to `ops-events` and `traffic` — NEVER arguments.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfigToml, USER_CRON_PATH } from "../lib";
import { resolveActor } from "../lib/actor";
import { timingSafeTokenMatch } from "../lib/crypto";
import { isLoopbackHostHeader } from "../lib/host-guard";
import { MODULE_DEFAULTS, resolveModules } from "../lib/modules";
import {
  OperationError,
  callOperation,
  describeOperation,
  getMcpTool,
  listMcpTools,
  listOperations,
  registerMcpTools,
  registerOperations,
  type McpContentBlock,
  type McpToolDef,
  type McpToolResult,
  type OperationContext,
  type OperationDef,
} from "../lib/operation-catalog";
import { logOpsEvent } from "../lib/ops-events";
import { createRateLimiter, rateLimitResponse, type RateLimiter } from "../lib/rate-limit";
import { getReadOnlyState, isReadOnly } from "../lib/read-only";
import { sanitize, wrapUntrusted } from "../lib/sanitize";
import { errorResponse, readJsonBodyWithLimit } from "../lib/security-headers";
import { tailnetDenial } from "../lib/tailnet-guard";
import { getApprovalsMcpTools, listApprovals, requestAction, type ApprovalsOptions } from "./approvals";
import { getScheduledOverview, queryJobRuns, type JobsModuleOptions } from "./jobs";
import { listNotifications } from "./notifications";
import { searchCorpus, type SearchRoots } from "./search";
import { recordTrafficEvent } from "./traffic";
import {
  getWishesMcpTools,
  getWishesOperations,
  type WishesModuleOptions,
} from "./wishes";
import {
  getWorklistMcpTools,
  getWorklistOperations,
  type WorklistModuleOptions,
} from "./worklist";

const MODULE_NAME = "mcp";
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_NAME = "lifeos-pulse";
export const MCP_SERVER_VERSION = "1.0.0";
export const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const MIN_MAX_OUTPUT_BYTES = 256;
const MAX_MAX_OUTPUT_BYTES = 1_048_576;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_PULSE_DIR = join(homedir(), ".claude", "LIFEOS", "PULSE");

export interface McpPolicyConfig {
  allow_writes: boolean;
  allowed_tools: string[];
  denied_tools: string[];
  max_output_bytes: number;
}

export interface McpCoreProviders {
  status?: () => unknown | Promise<unknown>;
  search?: (args: { q: string; area?: string; scope?: string; limit?: number }) => unknown | Promise<unknown>;
  telos?: () => unknown | Promise<unknown>;
  projects?: () => unknown | Promise<unknown>;
  work?: () => unknown | Promise<unknown>;
  harness?: () => unknown | Promise<unknown>;
  usage?: () => unknown | Promise<unknown>;
  conduit?: () => unknown | Promise<unknown>;
  ledger?: () => unknown | Promise<unknown>;
  wiki?: (slug?: string) => unknown | Promise<unknown>;
  notifications?: (limit: number) => unknown | Promise<unknown>;
  jobs?: (days: number) => unknown | Promise<unknown>;
}

export interface McpServerOptions {
  policy?: Partial<McpPolicyConfig>;
  enabledModules?: Record<string, boolean>;
  stateDir?: string;
  daemonDir?: string;
  userTomlPath?: string;
  /** Overrides `LIFEOS_MCP_TOKENS` (comma-separated SHA-256 hex digests). */
  tokenHashes?: string | string[] | null;
  /** Port used for `host-guard` validation (default 31337). */
  port?: number;
  /** Override max JSON request body size in bytes (default 16 MB for base64 attachments). */
  maxBodyBytes?: number;
  /** Override read-only check for isolated testing. */
  readOnlyFn?: () => boolean;
  /** Optional custom rate limiter instance. */
  rateLimiter?: RateLimiter | null;
  /** Force traffic recording even under NODE_ENV=test. */
  forceTrafficRecord?: boolean;
  /** Skip auto-registering bundled tools/operations on first call. */
  skipAutoRegister?: boolean;
  /** Injectable data providers for core LifeOS tools (for hermetic testing). */
  providers?: McpCoreProviders;
  /** Options forwarded to bundled module tool factories. */
  wishesOpts?: WishesModuleOptions;
  worklistOpts?: WorklistModuleOptions;
  approvalsOpts?: ApprovalsOptions;
  jobsOpts?: JobsModuleOptions;
  searchRoots?: Partial<SearchRoots>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

// Tools whose primary text output is structured system/protocol metadata rather than
// freeform user/file prose. They are still sanitized via `sanitize()`, while all other
// tools (especially user files, wiki, wishes, worklist, search) are wrapped with `wrapUntrusted()`.
const TRUSTED_SYSTEM_METADATA_TOOLS = new Set<string>([
  "lifeos_status",
  "usage_limits",
  "ledger_status",
  "notifications_list",
  "jobs_status",
  "list_operations",
  "describe_operation",
  "request_action",
  "get_action_request",
]);

const UNTRUSTED_CONTENT_OPERATIONS = new Set<string>([
  "search.query",
  "telos.freshness",
  "projects.list",
  "work.list",
  "harness.overview",
  "conduit.today",
  "wiki.read",
  "wishes.list",
  "worklist.list",
]);

const requestOptsStore = new AsyncLocalStorage<McpServerOptions>();

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  defaults: McpServerOptions;
  rateLimiter: RateLimiter;
  autoRegistered: boolean;
} = {
  running: false,
  startedAt: null,
  defaults: {},
  rateLimiter: createRateLimiter(),
  autoRegistered: false,
};

// ── Configuration & Policy Helpers ───────────────────────────────────────────

function normalizeStringList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function clampOutputBytes(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_OUTPUT_BYTES;
  return Math.min(MAX_MAX_OUTPUT_BYTES, Math.max(MIN_MAX_OUTPUT_BYTES, Math.floor(raw)));
}

function loadTomlConfigFromDisk(opts?: McpServerOptions): {
  modules: Record<string, boolean>;
  policy: Partial<McpPolicyConfig>;
} {
  const daemonDir = opts?.daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;
  const userTomlPath = opts?.userTomlPath ?? USER_CRON_PATH;
  const systemPath = join(daemonDir, "PULSE.toml");

  let systemParsed: Record<string, unknown> = {};
  if (existsSync(systemPath)) {
    try {
      systemParsed = parseConfigToml(readFileSync(systemPath, "utf-8"));
    } catch {
      systemParsed = {};
    }
  }

  let userParsed: Record<string, unknown> | undefined;
  if (existsSync(userTomlPath)) {
    try {
      userParsed = parseConfigToml(readFileSync(userTomlPath, "utf-8"));
    } catch {
      userParsed = undefined;
    }
  }

  const modules = resolveModules(systemParsed, userParsed);
  const sysMcp = (systemParsed.mcp as Record<string, unknown> | undefined) ?? {};
  const usrMcp = (userParsed?.mcp as Record<string, unknown> | undefined) ?? {};
  const merged = { ...sysMcp, ...usrMcp };

  const policy: Partial<McpPolicyConfig> = {};
  if (typeof merged.allow_writes === "boolean") policy.allow_writes = merged.allow_writes;
  if (Array.isArray(merged.allowed_tools)) policy.allowed_tools = normalizeStringList(merged.allowed_tools);
  if (Array.isArray(merged.denied_tools)) policy.denied_tools = normalizeStringList(merged.denied_tools);
  if (typeof merged.max_output_bytes === "number") policy.max_output_bytes = merged.max_output_bytes;

  return { modules, policy };
}

export function resolveMcpPolicy(opts?: McpServerOptions): McpPolicyConfig {
  const eff = getEffectiveOptions(opts);
  const disk = eff.policy ? null : loadTomlConfigFromDisk(eff);
  const raw = { ...(disk?.policy ?? {}), ...(eff.policy ?? {}) };

  return {
    allow_writes: typeof raw.allow_writes === "boolean" ? raw.allow_writes : false,
    allowed_tools: normalizeStringList(raw.allowed_tools),
    denied_tools: normalizeStringList(raw.denied_tools),
    max_output_bytes: clampOutputBytes(raw.max_output_bytes),
  };
}

export function resolveEnabledModules(opts?: McpServerOptions): Record<string, boolean> {
  const eff = getEffectiveOptions(opts);
  if (eff.enabledModules) {
    return { ...MODULE_DEFAULTS, ...eff.enabledModules };
  }
  return loadTomlConfigFromDisk(eff).modules;
}

function getEffectiveOptions(override?: McpServerOptions): McpServerOptions {
  const reqScoped = requestOptsStore.getStore();
  const base = reqScoped
    ? {
        ...moduleState.defaults,
        ...reqScoped,
        policy:
          moduleState.defaults.policy || reqScoped.policy
            ? { ...(moduleState.defaults.policy ?? {}), ...(reqScoped.policy ?? {}) }
            : undefined,
        providers:
          moduleState.defaults.providers || reqScoped.providers
            ? { ...(moduleState.defaults.providers ?? {}), ...(reqScoped.providers ?? {}) }
            : undefined,
      }
    : moduleState.defaults;

  if (!override) return base;
  return {
    ...base,
    ...override,
    policy:
      base.policy || override.policy
        ? { ...(base.policy ?? {}), ...(override.policy ?? {}) }
        : undefined,
    providers:
      base.providers || override.providers
        ? { ...(base.providers ?? {}), ...(override.providers ?? {}) }
        : undefined,
  };
}

function resolveConfiguredTokenHashes(opts: McpServerOptions): string[] {
  const raw = opts.tokenHashes !== undefined ? opts.tokenHashes : process.env.LIFEOS_MCP_TOKENS;
  if (!raw) return [];
  const items: string[] = Array.isArray(raw) ? raw : String(raw).split(",");
  return items
    .map((s: string) => s.trim().toLowerCase())
    .filter((s: string) => /^[0-9a-f]{64}$/.test(s));
}

function resolveReadOnly(opts: McpServerOptions): boolean {
  return opts.readOnlyFn ? Boolean(opts.readOnlyFn()) : isReadOnly();
}

// ── Auth & Network Guards ────────────────────────────────────────────────────

interface AuthOutcome {
  ok: true;
  actor: string;
  authMethod: "loopback" | "tailnet" | "bearer";
}

function isProxiedRequest(headers: Headers): boolean {
  if (headers.has("x-forwarded-for") || headers.has("forwarded")) return true;
  let hasTailscale = false;
  headers.forEach((_, key) => {
    if (key.toLowerCase().startsWith("tailscale-")) hasTailscale = true;
  });
  return hasTailscale;
}

function unauthorizedBearerResponse(message: string): Response {
  const base = errorResponse(401, "unauthorized", message);
  const headers = new Headers(base.headers);
  headers.set("WWW-Authenticate", 'Bearer realm="lifeos-mcp"');
  return new Response(base.body, {
    status: 401,
    headers,
  });
}

function checkGuardsAndAuth(
  req: Request,
  pathname: string,
  opts: McpServerOptions,
): AuthOutcome | { ok: false; response: Response } {
  const port = opts.port ?? (Number(process.env.LIFEOS_PULSE_PORT) || 31337);
  const bindAll = (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1";

  // 1. Host-header anti-DNS-rebinding guard
  if (!bindAll) {
    const hostHeader = req.headers.get("host");
    if (!isLoopbackHostHeader(hostHeader, port)) {
      logOpsEvent({
        eventType: "security.denied",
        severity: "warn",
        route: pathname,
        detail: { guard: "host-guard", reason: "invalid_host" },
        stateDir: opts.stateDir,
      });
      return {
        ok: false,
        response: errorResponse(403, "host_denied", "Forbidden host header"),
      };
    }
  }

  const configuredHashes = resolveConfiguredTokenHashes(opts);
  const viaProxy = isProxiedRequest(req.headers);
  const tailnetReason = tailnetDenial(req.headers);
  const authHeader = (req.headers.get("authorization") ?? "").trim();

  // Always block explicitly denied tailnet devices/IPs even if a token is presented.
  if (tailnetReason === "forbidden: device not allowed") {
    logOpsEvent({
      eventType: "security.denied",
      severity: "warn",
      route: pathname,
      detail: { guard: "tailnet-guard", reason: "device_denied" },
      stateDir: opts.stateDir,
    });
    return {
      ok: false,
      response: errorResponse(403, "forbidden", tailnetReason),
    };
  }

  // 2. If Authorization header is provided, validate Bearer token with timingSafeTokenMatch
  if (authHeader.length > 0) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!match || !match[1]?.trim()) {
      logOpsEvent({
        eventType: "security.denied",
        severity: "warn",
        route: pathname,
        detail: { guard: "mcp-bearer", reason: "malformed_authorization" },
        stateDir: opts.stateDir,
      });
      return {
        ok: false,
        response: unauthorizedBearerResponse("Invalid Authorization header; expected Bearer token."),
      };
    }

    if (configuredHashes.length === 0) {
      logOpsEvent({
        eventType: "security.denied",
        severity: "warn",
        route: pathname,
        detail: { guard: "mcp-bearer", reason: "tokens_not_configured" },
        stateDir: opts.stateDir,
      });
      return {
        ok: false,
        response: unauthorizedBearerResponse("Bearer authentication is not enabled for MCP."),
      };
    }

    const candidate = match[1].trim();
    // Evaluate all configured hashes to avoid short-circuit timing leakage on list length
    let matched = false;
    for (const hash of configuredHashes) {
      if (timingSafeTokenMatch(candidate, hash)) {
        matched = true;
      }
    }

    if (!matched) {
      logOpsEvent({
        eventType: "security.denied",
        severity: "warn",
        route: pathname,
        detail: { guard: "mcp-bearer", reason: "invalid_token" },
        stateDir: opts.stateDir,
      });
      return {
        ok: false,
        response: unauthorizedBearerResponse("Invalid MCP Bearer token."),
      };
    }

    const actor = resolveActor(req).id;
    return {
      ok: true,
      actor: actor === "local-principal" ? "mcp-bearer" : actor,
      authMethod: "bearer",
    };
  }

  // 3. No Authorization header — evaluate tailnet vs direct loopback
  if (viaProxy) {
    if (tailnetReason !== null) {
      if (configuredHashes.length > 0) {
        logOpsEvent({
          eventType: "security.denied",
          severity: "warn",
          route: pathname,
          detail: { guard: "mcp-bearer", reason: "missing_bearer_or_tailnet_login" },
          stateDir: opts.stateDir,
        });
        return {
          ok: false,
          response: unauthorizedBearerResponse(
            "Valid Tailscale login or Bearer token is required for remote MCP access.",
          ),
        };
      }
      logOpsEvent({
        eventType: "security.denied",
        severity: "warn",
        route: pathname,
        detail: { guard: "tailnet-guard", reason: "login_denied" },
        stateDir: opts.stateDir,
      });
      return {
        ok: false,
        response: errorResponse(403, "forbidden", tailnetReason),
      };
    }
    return {
      ok: true,
      actor: resolveActor(req).id,
      authMethod: "tailnet",
    };
  }

  return {
    ok: true,
    actor: resolveActor(req).id,
    authMethod: "loopback",
  };
}

// ── UTF-8 Safe Truncation & Output Sanitization ──────────────────────────────

function sliceUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) return input;

  // Walk backwards at most 3 bytes to avoid splitting a multi-byte UTF-8 sequence
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function truncateTextToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = `\n[truncated to ${maxBytes} bytes]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) {
    return { text: sliceUtf8Bytes(suffix.trim(), maxBytes), truncated: true };
  }
  return {
    text: `${sliceUtf8Bytes(text, budget)}${suffix}`,
    truncated: true,
  };
}

function sanitizeAndWrapResult(
  toolName: string,
  rawResult: McpToolResult,
  actor: string,
  maxOutputBytes: number,
  wrapTextAsUntrusted: boolean,
): { result: McpToolResult & { _meta: Record<string, unknown> }; truncated: boolean } {
  const processedBlocks: McpContentBlock[] = [];
  for (const block of rawResult.content ?? []) {
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = sanitize(block.text);
      const alreadyWrapped = cleaned.includes("<untrusted_channel_content ");
      const finalText =
        wrapTextAsUntrusted && !alreadyWrapped && !rawResult.isError
          ? wrapUntrusted(cleaned, `mcp:${toolName}`, actor)
          : cleaned;
      processedBlocks.push({ ...block, text: finalText });
    } else {
      processedBlocks.push({ ...block });
    }
  }

  let structuredContent = rawResult.structuredContent;
  let truncated = false;

  const measurePayload = (blocks: McpContentBlock[], structured: unknown): number => {
    let bytes = 0;
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string") {
        bytes += Buffer.byteLength(b.text, "utf8");
      } else if (b.type === "image" && typeof b.data === "string") {
        bytes += Buffer.byteLength(b.data, "utf8");
      } else {
        bytes += Buffer.byteLength(JSON.stringify(b), "utf8");
      }
    }
    if (structured !== undefined) {
      bytes += Buffer.byteLength(JSON.stringify(structured), "utf8");
    }
    return bytes;
  };

  if (measurePayload(processedBlocks, structuredContent) > maxOutputBytes) {
    truncated = true;
    // Drop structuredContent first so primary text output gets full budget
    if (structuredContent !== undefined) {
      structuredContent = undefined;
    }

    if (measurePayload(processedBlocks, undefined) > maxOutputBytes) {
      let remaining = maxOutputBytes;
      const trimmedBlocks: McpContentBlock[] = [];
      for (const b of processedBlocks) {
        if (remaining <= 0) break;
        if (b.type === "text" && typeof b.text === "string") {
          const cut = truncateTextToBytes(b.text, remaining);
          trimmedBlocks.push({ ...b, text: cut.text });
          remaining -= Buffer.byteLength(cut.text, "utf8");
        } else if (b.type === "image" && typeof b.data === "string") {
          const imgBytes = Buffer.byteLength(b.data, "utf8");
          if (imgBytes <= remaining) {
            trimmedBlocks.push(b);
            remaining -= imgBytes;
          } else {
            const notice = truncateTextToBytes(
              `[image omitted: exceeds max_output_bytes (${maxOutputBytes})]`,
              remaining,
            );
            trimmedBlocks.push({ type: "text", text: notice.text });
            remaining -= Buffer.byteLength(notice.text, "utf8");
          }
        } else {
          const serialized = JSON.stringify(b);
          const sz = Buffer.byteLength(serialized, "utf8");
          if (sz <= remaining) {
            trimmedBlocks.push(b);
            remaining -= sz;
          }
        }
      }
      processedBlocks.length = 0;
      processedBlocks.push(...trimmedBlocks);
    }
  }

  const out: McpToolResult & { _meta: Record<string, unknown> } = {
    content: processedBlocks,
    ...(rawResult.isError ? { isError: true } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    _meta: {
      via: "mcp",
      tool: toolName,
      truncated,
    },
  };

  return { result: out, truncated };
}

// ── Default Data Fetchers (Lazy & Fail-Soft) ─────────────────────────────────

async function readJsonFromModule(
  loadHandler: () => Promise<((req: Request, pathname: string) => Promise<Response | null>) | undefined>,
  pathname: string,
): Promise<unknown> {
  try {
    const handler = await loadHandler();
    if (!handler) return { available: false };
    const res = await handler(new Request(`http://127.0.0.1${pathname}`), pathname);
    if (!res) return { available: false };
    return await res.json();
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function readHarnessLazy(): Promise<unknown> {
  try {
    const mod = await import("./harness");
    return mod.loadHarnessOverview();
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function formatJsonResult(data: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function toolError(code: string, message: string, extra?: Record<string, unknown>): McpToolResult {
  const payload = { error: code, message, ...(extra ?? {}) };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

// ── Core LifeOS MCP Tools & Operations Catalog ───────────────────────────────

export function getCoreMcpTools(overrideOpts?: McpServerOptions): McpToolDef[] {
  // Prefer live request-scoped options (via AsyncLocalStorage) over registration-time defaults
  const eff = () => getEffectiveOptions(requestOptsStore.getStore() ? undefined : overrideOpts);

  return [
    {
      name: "lifeos_status",
      module: MODULE_NAME,
      write: false,
      description:
        "Return LifeOS Pulse MCP status, active module count, read-only state, policy summary, and catalog counts.",
      inputSchema: { type: "object", properties: {} },
      handler: async (_args, ctx): Promise<McpToolResult> => {
        const opts = eff();
        if (opts.providers?.status) {
          return formatJsonResult(await opts.providers.status());
        }
        const enabledModules = ctx.enabledModules ?? resolveEnabledModules(opts);
        const policy = resolveMcpPolicy(opts);
        const activeModules = Object.entries(enabledModules)
          .filter(([, on]) => on)
          .map(([k]) => k)
          .sort();
        const ro = getReadOnlyState();
        const readOnlyActive = ctx.readOnly ?? resolveReadOnly(opts);
        return formatJsonResult({
          server: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
          protocolVersion: MCP_PROTOCOL_VERSION,
          running: moduleState.running,
          readOnly: readOnlyActive,
          readOnlyState: ro,
          activeModulesCount: activeModules.length,
          activeModules,
          policy: {
            allowWrites: policy.allow_writes,
            maxOutputBytes: policy.max_output_bytes,
            allowedToolsCount: policy.allowed_tools.length,
            deniedToolsCount: policy.denied_tools.length,
          },
          visibleToolsCount: getVisibleMcpTools(opts, enabledModules, policy).length,
          operationsCount: listOperations(enabledModules).length,
          via: "mcp",
        });
      },
    },
    {
      name: "search",
      module: MODULE_NAME,
      write: false,
      description:
        "Search read-only across LifeOS TELOS, projects, work, wiki, memory, and system surfaces.",
      inputSchema: {
        type: "object",
        required: ["q"],
        properties: {
          q: { type: "string", minLength: 1, maxLength: 200 },
          area: { type: "string" },
          scope: { type: "string" },
          limit: { type: "number", minimum: 1, maximum: 100 },
        },
      },
      handler: async (args): Promise<McpToolResult> => {
        const opts = eff();
        const q = typeof args.q === "string" ? args.q.trim() : "";
        if (!q) return toolError("invalid_params", "Parameter 'q' must be a non-empty string.");
        const area = typeof args.area === "string" ? args.area : undefined;
        const scope = typeof args.scope === "string" ? args.scope : undefined;
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(100, Math.max(1, Math.floor(args.limit)))
            : 25;

        const data = opts.providers?.search
          ? await opts.providers.search({ q, area, scope, limit })
          : searchCorpus({ q, area, scope, limit }, opts.searchRoots);
        return formatJsonResult(data);
      },
    },
    {
      name: "telos_read",
      module: "telos",
      write: false,
      description: "Read TELOS freshness status and section overview (read-only).",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.telos
          ? await opts.providers.telos()
          : await readJsonFromModule(
              async () => (await import("./telos")).handleRequest,
              "/api/telos/freshness/summary",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "projects_list",
      module: "projects",
      write: false,
      description: "List LifeOS live, TELOS, and retired projects parsed from USER/PROJECTS.md.",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.projects
          ? await opts.providers.projects()
          : await readJsonFromModule(
              async () => (await import("./projects")).handleRequest,
              "/api/projects",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "work_list",
      module: "work",
      write: false,
      description: "List cached LifeOS work board items and column summary (read-only).",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.work
          ? await opts.providers.work()
          : await readJsonFromModule(
              async () => (await import("./work")).handleRequest,
              "/api/work",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "harness_status",
      module: "harness",
      write: false,
      description:
        "Inspect the autonomous harness capability planes, continuous tasks, and daily runner status.",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.harness
          ? await opts.providers.harness()
          : await readHarnessLazy();
        return formatJsonResult(data);
      },
    },
    {
      name: "usage_limits",
      module: "usage",
      write: false,
      description: "Read AI subscription usage limits (5-hour and 7-day windows) without secrets.",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.usage
          ? await opts.providers.usage()
          : await readJsonFromModule(
              async () => (await import("./usage")).handleRequest,
              "/api/usage/limits",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "conduit_today",
      module: "conduit",
      write: false,
      description: "Read today's deterministic Conduit activity record (read-only).",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.conduit
          ? await opts.providers.conduit()
          : await readJsonFromModule(
              async () => (await import("./conduit")).handleRequest,
              "/api/conduit/today",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "ledger_status",
      module: "ledger",
      write: false,
      description: "Read LifeOS versions, recent system updates, deploys, integrity, and drift status.",
      inputSchema: { type: "object", properties: {} },
      handler: async (): Promise<McpToolResult> => {
        const opts = eff();
        const data = opts.providers?.ledger
          ? await opts.providers.ledger()
          : await readJsonFromModule(
              async () => (await import("./ledger")).handleRequest,
              "/api/ledger",
            );
        return formatJsonResult(data);
      },
    },
    {
      name: "wiki_read",
      module: "docs",
      write: false,
      description:
        "List LifeOS documentation/wiki index or read a specific wiki document by slug.",
      inputSchema: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Optional wiki document slug to read." },
        },
      },
      handler: async (args): Promise<McpToolResult> => {
        const opts = eff();
        const slug = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : undefined;
        if (opts.providers?.wiki) {
          return formatJsonResult(await opts.providers.wiki(slug));
        }
        const path = slug ? `/api/wiki/doc/${encodeURIComponent(slug)}` : "/api/wiki";
        const data = await readJsonFromModule(
          async () => (await import("./wiki")).handleWikiRequest,
          path,
        );
        return formatJsonResult(data);
      },
    },
    {
      name: "notifications_list",
      module: "notifications",
      write: false,
      description:
        "List recent non-sensitive in-app notifications and unread count (hidden in read-only mode).",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", minimum: 1, maximum: 100 },
        },
      },
      handler: async (args, ctx): Promise<McpToolResult> => {
        const opts = eff();
        if (ctx.readOnly || resolveReadOnly(opts)) {
          return formatJsonResult({ items: [], unreadCount: 0, nextCursor: null, hidden: true });
        }
        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.min(100, Math.max(1, Math.floor(args.limit)))
            : 25;
        const data = opts.providers?.notifications
          ? await opts.providers.notifications(limit)
          : listNotifications({ actor: ctx.actor, limit, stateDir: opts.stateDir });
        return formatJsonResult(data);
      },
    },
    {
      name: "jobs_status",
      module: "jobs",
      write: false,
      description: "Read scheduled jobs overview and recent sanitized job runs.",
      inputSchema: {
        type: "object",
        properties: {
          days: { type: "number", minimum: 1, maximum: 30 },
        },
      },
      handler: async (args): Promise<McpToolResult> => {
        const opts = eff();
        const days =
          typeof args.days === "number" && Number.isFinite(args.days)
            ? Math.min(30, Math.max(1, Math.floor(args.days)))
            : 7;
        if (opts.providers?.jobs) {
          return formatJsonResult(await opts.providers.jobs(days));
        }
        const jobsOpts: JobsModuleOptions = { stateDir: opts.stateDir, ...(opts.jobsOpts ?? {}) };
        const overview = await getScheduledOverview(jobsOpts);
        const runs = queryJobRuns({ days, limit: 50, stateDir: jobsOpts.stateDir });
        return formatJsonResult({ overview, recentRuns: runs });
      },
    },

    // ── Operations Meta-Gateway (`F-131`) ────────────────────────────────────
    {
      name: "list_operations",
      module: MODULE_NAME,
      write: false,
      description:
        "List machine-readable LifeOS operations filtered by active modules and optional module/scope/confirm filters.",
      inputSchema: {
        type: "object",
        properties: {
          module: { type: "string", description: "Filter by module key." },
          scope: { type: "string", enum: ["read", "write"] },
          confirm: { type: "boolean", description: "Filter by whether human confirmation is required." },
        },
      },
      handler: async (args, ctx): Promise<McpToolResult> => {
        let ops = listOperations(ctx.enabledModules);
        if (typeof args.module === "string" && args.module.trim()) {
          const targetMod = args.module.trim().toLowerCase();
          ops = ops.filter((o) => o.module.toLowerCase() === targetMod);
        }
        if (args.scope === "read" || args.scope === "write") {
          ops = ops.filter((o) => o.scope === args.scope);
        }
        if (typeof args.confirm === "boolean") {
          ops = ops.filter((o) => o.confirm === args.confirm);
        }
        return formatJsonResult({
          count: ops.length,
          operations: ops,
        });
      },
    },
    {
      name: "describe_operation",
      module: MODULE_NAME,
      write: false,
      description:
        "Describe one LifeOS operation by id, including HTTP method, path, scope, confirm requirement, and paramsSchema.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1 },
        },
      },
      handler: async (args, ctx): Promise<McpToolResult> => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return toolError("invalid_params", "Parameter 'id' is required.");
        }
        const op = describeOperation(id, ctx.enabledModules);
        if (!op) {
          return toolError("operation_not_found", `Operation '${id}' not found or its module is disabled.`);
        }
        return formatJsonResult({ operation: op });
      },
    },
    {
      name: "call_operation",
      module: MODULE_NAME,
      write: false,
      description:
        "Invoke an operation from the LifeOS operation catalog. Enforces module switches, read-only mode, [mcp] allow_writes for write operations, and ALWAYS blocks confirm:true operations (use request_action instead).",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1 },
          params: { type: "object", description: "Operation input parameters." },
        },
      },
      handler: async (args, ctx): Promise<McpToolResult> => {
        const opts = eff();
        const policy = resolveMcpPolicy(opts);
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          return toolError("invalid_params", "Parameter 'id' is required.");
        }
        const params =
          args.params && typeof args.params === "object" && !Array.isArray(args.params)
            ? (args.params as Record<string, unknown>)
            : {};

        const meta = describeOperation(id, ctx.enabledModules);
        if (!meta) {
          return toolError(
            "operation_not_found",
            `Operation '${id}' not found or its module is disabled.`,
          );
        }

        // Strict confirm:true gate — machines MUST use request_action for human approval
        if (meta.confirm) {
          return toolError(
            "confirmation_required",
            `Operation '${meta.id}' requires interactive human confirmation and cannot be called directly via MCP. Call 'request_action' to queue it for approval in /approvals.`,
            {
              operationId: meta.id,
              recommendedTool: "request_action",
              approvalsPath: "/approvals",
            },
          );
        }

        // Prevent bypassing [mcp] allow_writes via call_operation
        if (meta.scope === "write" && !policy.allow_writes) {
          return toolError(
            "writes_disabled",
            `Write operation '${meta.id}' is blocked because [mcp].allow_writes is false.`,
            { operationId: meta.id },
          );
        }

        if (meta.scope === "write" && (ctx.readOnly || resolveReadOnly(opts))) {
          return toolError(
            "read_only_mode",
            `Write operation '${meta.id}' is blocked while read-only mode is active.`,
            { operationId: meta.id },
          );
        }

        try {
          const data = await callOperation(id, params, {
            ...ctx,
            interactive: false,
            via: "mcp",
          });
          const text = JSON.stringify(data, null, 2);
          const wrappedText = UNTRUSTED_CONTENT_OPERATIONS.has(id)
            ? wrapUntrusted(text, `mcp:operation:${id}`, ctx.actor)
            : sanitize(text);
          return {
            content: [{ type: "text", text: wrappedText }],
            structuredContent: {
              operationId: meta.id,
              via: "mcp",
              data,
            },
          };
        } catch (err) {
          if (err instanceof OperationError) {
            return toolError(err.code, err.message, err.extra);
          }
          return toolError(
            "operation_failed",
            err instanceof Error ? err.message : String(err),
          );
        }
      },
    },
  ];
}

export function getCoreOperations(overrideOpts?: McpServerOptions): OperationDef[] {
  const eff = () => getEffectiveOptions(requestOptsStore.getStore() ? undefined : overrideOpts);

  return [
    {
      id: "system.status",
      module: MODULE_NAME,
      method: "GET",
      path: "/healthz",
      scope: "read",
      confirm: false,
      summary: "Inspect LifeOS Pulse MCP server status, active modules, and read-only state",
      paramsSchema: { type: "object", properties: {} },
      handler: async (_params, ctx) => {
        const opts = eff();
        if (opts.providers?.status) return await opts.providers.status();
        const enabledModules = ctx.enabledModules ?? resolveEnabledModules(opts);
        const activeModules = Object.entries(enabledModules)
          .filter(([, on]) => on)
          .map(([k]) => k)
          .sort();
        return {
          status: "ok",
          server: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
          readOnly: ctx.readOnly ?? resolveReadOnly(opts),
          activeModulesCount: activeModules.length,
        };
      },
    },
    {
      id: "search.query",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/search",
      scope: "read",
      confirm: false,
      summary: "Search read-only across LifeOS TELOS, projects, work, wiki, memory, and system",
      paramsSchema: {
        type: "object",
        required: ["q"],
        properties: {
          q: { type: "string" },
          area: { type: "string" },
          scope: { type: "string" },
          limit: { type: "number" },
        },
      },
      handler: async (params) => {
        const opts = eff();
        const q = typeof params.q === "string" ? params.q.trim() : "";
        if (!q) throw new OperationError("invalid_params", "Parameter 'q' is required", 400);
        const area = typeof params.area === "string" ? params.area : undefined;
        const scope = typeof params.scope === "string" ? params.scope : undefined;
        const limit = typeof params.limit === "number" ? params.limit : 25;
        return opts.providers?.search
          ? await opts.providers.search({ q, area, scope, limit })
          : searchCorpus({ q, area, scope, limit }, opts.searchRoots);
      },
    },
    {
      id: "telos.freshness",
      module: "telos",
      method: "GET",
      path: "/api/telos/freshness/summary",
      scope: "read",
      confirm: false,
      summary: "Read TELOS freshness summary",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.telos
          ? await opts.providers.telos()
          : await readJsonFromModule(
              async () => (await import("./telos")).handleRequest,
              "/api/telos/freshness/summary",
            );
      },
    },
    {
      id: "projects.list",
      module: "projects",
      method: "GET",
      path: "/api/projects",
      scope: "read",
      confirm: false,
      summary: "List LifeOS projects from USER/PROJECTS.md",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.projects
          ? await opts.providers.projects()
          : await readJsonFromModule(
              async () => (await import("./projects")).handleRequest,
              "/api/projects",
            );
      },
    },
    {
      id: "work.list",
      module: "work",
      method: "GET",
      path: "/api/work",
      scope: "read",
      confirm: false,
      summary: "List cached work board issues",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.work
          ? await opts.providers.work()
          : await readJsonFromModule(
              async () => (await import("./work")).handleRequest,
              "/api/work",
            );
      },
    },
    {
      id: "harness.overview",
      module: "harness",
      method: "GET",
      path: "/api/harness",
      scope: "read",
      confirm: false,
      summary: "Read autonomous harness capability planes and continuous tasks",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.harness ? await opts.providers.harness() : await readHarnessLazy();
      },
    },
    {
      id: "usage.limits",
      module: "usage",
      method: "GET",
      path: "/api/usage/limits",
      scope: "read",
      confirm: false,
      summary: "Read AI subscription usage windows",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.usage
          ? await opts.providers.usage()
          : await readJsonFromModule(
              async () => (await import("./usage")).handleRequest,
              "/api/usage/limits",
            );
      },
    },
    {
      id: "conduit.today",
      module: "conduit",
      method: "GET",
      path: "/api/conduit/today",
      scope: "read",
      confirm: false,
      summary: "Read today's Conduit activity record",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.conduit
          ? await opts.providers.conduit()
          : await readJsonFromModule(
              async () => (await import("./conduit")).handleRequest,
              "/api/conduit/today",
            );
      },
    },
    {
      id: "ledger.status",
      module: "ledger",
      method: "GET",
      path: "/api/ledger",
      scope: "read",
      confirm: false,
      summary: "Read LifeOS versions, deploys, and integrity ledger",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => {
        const opts = eff();
        return opts.providers?.ledger
          ? await opts.providers.ledger()
          : await readJsonFromModule(
              async () => (await import("./ledger")).handleRequest,
              "/api/ledger",
            );
      },
    },
    {
      id: "wiki.read",
      module: "docs",
      method: "GET",
      path: "/api/wiki",
      scope: "read",
      confirm: false,
      summary: "Read LifeOS wiki index or specific document by slug",
      paramsSchema: {
        type: "object",
        properties: { slug: { type: "string" } },
      },
      handler: async (params) => {
        const opts = eff();
        const slug = typeof params.slug === "string" && params.slug.trim() ? params.slug.trim() : undefined;
        if (opts.providers?.wiki) return await opts.providers.wiki(slug);
        const path = slug ? `/api/wiki/doc/${encodeURIComponent(slug)}` : "/api/wiki";
        return await readJsonFromModule(
          async () => (await import("./wiki")).handleWikiRequest,
          path,
        );
      },
    },
    {
      id: "notifications.list",
      module: "notifications",
      method: "GET",
      path: "/api/notifications",
      scope: "read",
      confirm: false,
      summary: "List recent non-sensitive notifications",
      paramsSchema: {
        type: "object",
        properties: { limit: { type: "number" } },
      },
      handler: async (params, ctx) => {
        const opts = eff();
        if (ctx.readOnly || resolveReadOnly(opts)) {
          return { items: [], unreadCount: 0, nextCursor: null, hidden: true };
        }
        const limit = typeof params.limit === "number" ? Math.min(100, Math.max(1, Math.floor(params.limit))) : 25;
        return opts.providers?.notifications
          ? await opts.providers.notifications(limit)
          : listNotifications({ actor: ctx.actor, limit, stateDir: opts.stateDir });
      },
    },
    {
      id: "jobs.list",
      module: "jobs",
      method: "GET",
      path: "/api/jobs",
      scope: "read",
      confirm: false,
      summary: "List scheduled jobs and recent runs",
      paramsSchema: {
        type: "object",
        properties: { days: { type: "number" } },
      },
      handler: async (params) => {
        const opts = eff();
        const days = typeof params.days === "number" ? Math.min(30, Math.max(1, Math.floor(params.days))) : 7;
        if (opts.providers?.jobs) return await opts.providers.jobs(days);
        const jobsOpts: JobsModuleOptions = { stateDir: opts.stateDir, ...(opts.jobsOpts ?? {}) };
        return {
          overview: await getScheduledOverview(jobsOpts),
          recentRuns: queryJobRuns({ days, limit: 50, stateDir: jobsOpts.stateDir }),
        };
      },
    },
    {
      id: "jobs.run",
      module: "jobs",
      method: "POST",
      path: "/api/jobs/:name/run",
      scope: "write",
      confirm: true,
      summary: "Trigger a scheduled Pulse job on demand (requires human confirmation)",
      paramsSchema: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
      handler: async () => {
        throw new OperationError(
          "confirmation_required",
          "Triggering jobs requires interactive human confirmation via /approvals.",
          403,
        );
      },
    },
    {
      id: "approvals.list",
      module: "approvals",
      method: "GET",
      path: "/api/approvals",
      scope: "read",
      confirm: false,
      summary: "List queued approval requests without exposing one-time secrets",
      paramsSchema: {
        type: "object",
        properties: {
          status: { type: "string" },
          limit: { type: "number" },
        },
      },
      handler: async (params) => {
        const opts = eff();
        const status = typeof params.status === "string" ? params.status : undefined;
        const limit = typeof params.limit === "number" ? params.limit : 50;
        return {
          approvals: listApprovals(
            { status, limit },
            { stateDir: opts.stateDir, ...(opts.approvalsOpts ?? {}) },
          ),
        };
      },
    },
    {
      id: "approvals.request",
      module: "approvals",
      method: "POST",
      path: "/api/approvals",
      scope: "write",
      confirm: false,
      summary: "Queue a confirm:true action for human review in /approvals",
      paramsSchema: {
        type: "object",
        required: ["actionId"],
        properties: {
          actionId: { type: "string" },
          payload: { type: "object" },
          summary: { type: "string" },
          dedupeKey: { type: "string" },
        },
      },
      handler: async (params, ctx) => {
        const opts = eff();
        const actionId = typeof params.actionId === "string" ? params.actionId : "";
        const payload =
          params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
            ? (params.payload as Record<string, unknown>)
            : {};
        const res = requestAction(
          {
            actionId,
            payload,
            requestedBy: ctx.actor,
            requestedVia: ctx.via ?? "mcp",
            summary: typeof params.summary === "string" ? params.summary : undefined,
            dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : undefined,
          },
          {
            stateDir: opts.stateDir,
            ...(opts.approvalsOpts ?? {}),
            readOnlyFn: ctx.readOnly !== undefined ? () => Boolean(ctx.readOnly) : opts.readOnlyFn,
          },
        );
        if (!res.ok) {
          throw new OperationError(res.code, res.message, res.status, res.extra);
        }
        return res;
      },
    },
    {
      id: "system.toggle_module",
      module: "approvals",
      method: "POST",
      path: "/api/approvals",
      scope: "write",
      confirm: true,
      summary: "Enable or disable a LifeOS Pulse module (requires human confirmation)",
      paramsSchema: {
        type: "object",
        required: ["module", "enabled"],
        properties: {
          module: { type: "string" },
          enabled: { type: "boolean" },
        },
      },
      handler: async () => {
        throw new OperationError(
          "confirmation_required",
          "Toggling modules requires interactive human confirmation via /approvals.",
          403,
        );
      },
    },
  ];
}

/**
 * Register core LifeOS tools/operations plus bundled Wave 1 module catalogs
 * (wishes, worklist, approvals) into `operation-catalog.ts`.
 * Wave 2/3 modules (dashboards, automations, workshop, docs-portal) register
 * directly into `operation-catalog.ts` and are picked up automatically.
 */
export function registerBuiltinMcpCatalog(overrideOpts?: McpServerOptions): void {
  const opts = getEffectiveOptions(overrideOpts);
  const wishesOpts: WishesModuleOptions = {
    stateDir: opts.stateDir,
    ...(opts.wishesOpts ?? {}),
  };
  const worklistOpts: WorklistModuleOptions = {
    stateDir: opts.stateDir,
    ...(opts.worklistOpts ?? {}),
  };
  const approvalsOpts: ApprovalsOptions = {
    stateDir: opts.stateDir,
    ...(opts.approvalsOpts ?? {}),
  };

  registerMcpTools(getCoreMcpTools(opts));
  registerOperations(getCoreOperations(opts));
  registerMcpTools(getWishesMcpTools(wishesOpts));
  registerOperations(getWishesOperations(wishesOpts));
  registerMcpTools(getWorklistMcpTools(worklistOpts));
  registerOperations(getWorklistOperations(worklistOpts));
  registerMcpTools(getApprovalsMcpTools(approvalsOpts));
  moduleState.autoRegistered = true;
}

function ensureCatalogReady(opts: McpServerOptions): void {
  if (opts.skipAutoRegister) return;
  if (!moduleState.autoRegistered || listMcpTools().length === 0) {
    registerBuiltinMcpCatalog(opts);
  }
}

// ── Policy Filtering ─────────────────────────────────────────────────────────

export function getVisibleMcpTools(
  opts?: McpServerOptions,
  enabledModulesOverride?: Record<string, boolean>,
  policyOverride?: McpPolicyConfig,
) {
  const eff = getEffectiveOptions(opts);
  const enabledModules = enabledModulesOverride ?? resolveEnabledModules(eff);
  const policy = policyOverride ?? resolveMcpPolicy(eff);
  const denied = new Set(policy.denied_tools);
  const allowed = policy.allowed_tools.length > 0 ? new Set(policy.allowed_tools) : null;

  return listMcpTools(enabledModules).filter((tool) => {
    if (denied.has(tool.name)) return false;
    if (allowed && !allowed.has(tool.name)) return false;
    if (tool.write && !policy.allow_writes) return false;
    return true;
  });
}

// ── 6-Theme HTML Info Page (GET /mcp) ────────────────────────────────────────

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderMcpInfoHtml(opts: McpServerOptions): string {
  const enabledModules = resolveEnabledModules(opts);
  const policy = resolveMcpPolicy(opts);
  const readOnlyActive = resolveReadOnly(opts);
  const bearerConfigured = resolveConfiguredTokenHashes(opts).length > 0;
  const tools = getVisibleMcpTools(opts, enabledModules, policy);
  const operations = listOperations(enabledModules);

  const toolItems = tools
    .map(
      (t) =>
        `<li><code>${escapeHtml(t.name)}</code> <span class="badge">${t.write ? "write" : "read"}</span> <span class="muted">${escapeHtml(t.description)}</span></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="nb" data-theme="light-green">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>LifeOS Pulse · MCP</title>
<script>(function(){try{var k=localStorage.getItem("shell-theme")||localStorage.getItem("pulse-theme")||"light-green";var ok=["light-green","dark","light","light-pink","paper","paper-light"];document.documentElement.setAttribute("data-theme",ok.indexOf(k)>=0?k:"light-green");}catch(e){}})();</script>
<style>
  :root, html[data-theme="light-green"] {
    color-scheme: light;
    --bg: #f0f5ec; --surface-subtle: #e9f0e4; --border: #cad1c8;
    --ink: #1e2b22; --muted: #4d5a50; --primary: #0e768e; --ok: #1f6e33; --warn: #a8620a;
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #111111; --surface-subtle: #161616; --border: #393835;
    --ink: #f0e8d8; --muted: #98a8b3; --primary: #3fb2c9; --ok: #22c55e; --warn: #f5c451;
  }
  html[data-theme="light"] {
    color-scheme: light;
    --bg: #fff7ed; --surface-subtle: #f8f0e6; --border: #d8d1c9;
    --ink: #292524; --muted: #57534e; --primary: #9a5800; --ok: #1f6e33; --warn: #a8620a;
  }
  html[data-theme="light-pink"] {
    color-scheme: light;
    --bg: #fcf2f5; --surface-subtle: #f5ebee; --border: #d7ccd0;
    --ink: #2c2127; --muted: #5e4f57; --primary: #8e3563; --ok: #1f6e33; --warn: #a8620a;
  }
  html[data-theme="paper"] {
    color-scheme: dark;
    --bg: #191919; --surface-subtle: #202020; --border: #3d3d3d;
    --ink: #e3e2e0; --muted: #9b9b9b; --primary: #ebebea; --ok: #22c55e; --warn: #ca9849;
  }
  html[data-theme="paper-light"] {
    color-scheme: light;
    --bg: #ffffff; --surface-subtle: #f7f7f7; --border: #d8d8d8;
    --ink: #252525; --muted: #6b6b6b; --primary: #191919; --ok: #1f6e33; --warn: #a8620a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px; background: var(--bg); color: var(--ink);
    font: 400 14px/1.6 "Albert Sans", system-ui, sans-serif;
  }
  main { max-width: 820px; margin: 0 auto; display: grid; gap: 16px; }
  section {
    border: 1px solid var(--border); border-radius: 10px;
    padding: 16px 20px; background: var(--bg);
  }
  h1 { margin: 0 0 6px; font: 500 26px/1.2 "Outfit", "Albert Sans", system-ui, sans-serif; }
  h2 { margin: 0 0 10px; font: 500 15px/1.3 "Albert Sans", system-ui, sans-serif; }
  p, li { overflow-wrap: anywhere; }
  code, pre {
    font: 400 12px/1.5 "Fira Code", ui-monospace, monospace;
    background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 6px;
  }
  code { padding: 2px 6px; }
  pre { padding: 12px; overflow-x: auto; margin: 8px 0 0; }
  .muted { color: var(--muted); font-size: 13px; }
  .kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
  .kv div { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
  .kv-label { font: 400 12px/1.3 "Fira Code", ui-monospace, monospace; color: var(--muted); }
  .kv-val { font: 500 16px/1.3 "Outfit", "Albert Sans", system-ui, sans-serif; margin-top: 4px; }
  .badge {
    display: inline-block; font: 400 12px/1.2 "Fira Code", ui-monospace, monospace;
    border: 1px solid var(--border); border-radius: 6px; padding: 1px 6px; color: var(--muted);
  }
  .key-ok { display: inline-block; width: 7px; height: 7px; border: 1px solid var(--ok); margin-right: 6px; }
  .key-warn { display: inline-block; width: 7px; height: 7px; border: 1px solid var(--warn); margin-right: 6px; }
  ul { margin: 8px 0 0; padding-left: 18px; display: grid; gap: 6px; }
</style>
</head>
<body>
<main>
  <section>
    <h1>LifeOS Pulse · MCP</h1>
    <p class="muted">Streamable HTTP JSON-RPC 2.0 (MCP ${escapeHtml(MCP_PROTOCOL_VERSION)}) på <code>POST /mcp</code>. Operasjonskatalog på <code>GET /api/operations</code>.</p>
    <div class="kv">
      <div><div class="kv-label">Status</div><div class="kv-val"><span class="${readOnlyActive ? "key-warn" : "key-ok"}"></span>${readOnlyActive ? "Lesemodus" : "Aktiv"}</div></div>
      <div><div class="kv-label">Skriving (allow_writes)</div><div class="kv-val">${policy.allow_writes ? "Tillatt" : "Av (kun lesing)"}</div></div>
      <div><div class="kv-label">Maks utdata</div><div class="kv-val">${policy.max_output_bytes} bytes</div></div>
      <div><div class="kv-label">Synlige verktøy / operasjoner</div><div class="kv-val">${tools.length} / ${operations.length}</div></div>
      <div><div class="kv-label">Bearer-autentisering</div><div class="kv-val">${bearerConfigured ? "Konfigurert" : "Kun lokal / tailnet"}</div></div>
    </div>
  </section>
  <section>
    <h2>Støttede JSON-RPC 2.0-metoder</h2>
    <ul>
      <li><code>initialize</code> · <code>notifications/initialized</code> (202 Accepted) · <code>ping</code></li>
      <li><code>tools/list</code> (én side uten paginering) · <code>tools/call</code></li>
      <li><code>resources/list</code> · <code>resources/read</code> (<code>lifeos://status</code>, <code>lifeos://modules</code>, <code>lifeos://operations</code>)</li>
    </ul>
  </section>
  <section>
    <h2>Tilkobling</h2>
    <p class="muted">Koble en MCP-klient mot lokal Pulse eller over Tailscale Serve. Ingen nøkler vises her.</p>
    <pre>POST http://127.0.0.1:31337/mcp
Content-Type: application/json
Accept: application/json, text/event-stream

{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}</pre>
  </section>
  <section>
    <h2>Synlige verktøy (${tools.length})</h2>
    <ul>${toolItems || '<li class="muted">Ingen synlige verktøy under aktiv policy.</li>'}</ul>
  </section>
</main>
</body>
</html>`;
}

// ── JSON-RPC 2.0 Response Helpers ────────────────────────────────────────────

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    ...(extra ?? {}),
  };
}

function rpcResult(id: string | number | null, result: unknown, status = 200): Response {
  return Response.json(
    { jsonrpc: "2.0", id, result },
    { status, headers: mcpHeaders() },
  );
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
  data?: unknown,
): Response {
  const errObj: Record<string, unknown> = { code, message };
  if (data !== undefined) errObj.data = data;
  return Response.json(
    { jsonrpc: "2.0", id, error: errObj },
    { status, headers: mcpHeaders() },
  );
}

// ── JSON-RPC 2.0 Method Dispatch ─────────────────────────────────────────────

async function handleJsonRpcMessage(
  msg: JsonRpcRequest,
  auth: AuthOutcome,
  opts: McpServerOptions,
): Promise<Response> {
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const reqId: string | number | null =
    typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null ? msg.id : null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method.trim()) {
    return rpcError(reqId, -32600, "Invalid JSON-RPC 2.0 request", 400);
  }

  const method = msg.method.trim();

  // Notifications receive HTTP 202 Accepted with empty body
  if (method === "notifications/initialized" || (!hasId && method.startsWith("notifications/"))) {
    return new Response(null, {
      status: 202,
      headers: mcpHeaders(),
    });
  }

  const enabledModules = resolveEnabledModules(opts);
  const policy = resolveMcpPolicy(opts);
  const readOnlyActive = resolveReadOnly(opts);

  if (method === "initialize") {
    return rpcResult(reqId, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: {
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
      },
      capabilities: {
        tools: {},
        resources: {},
      },
    });
  }

  if (method === "ping") {
    return rpcResult(reqId, {});
  }

  if (method === "tools/list") {
    const visible = getVisibleMcpTools(opts, enabledModules, policy);
    const tools = visible.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        readOnlyHint: !t.write,
        destructiveHint: false,
        openWorldHint: false,
      },
    }));
    // All visible tools on ONE single page — explicitly no nextCursor property
    return rpcResult(reqId, { tools });
  }

  if (method === "tools/call") {
    const startedMs = performance.now();
    const rawParams = msg.params;
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      return rpcError(reqId, -32602, "Invalid params: expected object with 'name'.");
    }
    const params = rawParams as Record<string, unknown>;
    const toolName = typeof params.name === "string" ? params.name.trim() : "";
    if (!toolName) {
      return rpcError(reqId, -32602, "Invalid params: 'name' must be a non-empty string.");
    }
    if (
      params.arguments !== undefined &&
      (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments))
    ) {
      return rpcError(reqId, -32602, "Invalid params: 'arguments' must be an object.");
    }
    const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};

    const recordAudit = (
      statusLabel: "ok" | "error" | "denied" | "not_found",
      httpStatus: number,
      moduleName: string,
      isWrite: boolean,
      bytesOut: number,
      reason?: string,
      truncated = false,
    ) => {
      const durationMs = Math.max(0, Math.round(performance.now() - startedMs));
      // NEVER log arguments or user text — only tool name, module, status, duration
      logOpsEvent({
        eventType: "mcp.called",
        category: "mcp",
        severity: statusLabel === "ok" ? "info" : "warn",
        actor: auth.actor,
        route: "/mcp",
        durationMs,
        detail: {
          tool: toolName,
          module: moduleName,
          status: statusLabel,
          write: isWrite,
          via: "mcp",
          truncated,
          ...(reason ? { reason } : {}),
        },
        stateDir: opts.stateDir,
      });
      recordTrafficEvent(
        {
          method: "POST",
          path: "/mcp",
          status: httpStatus,
          durationMs,
          bytesOut,
          channel: "mcp",
          visitorIdentity: auth.actor,
          toolName,
        },
        {
          stateDir: opts.stateDir,
          forceRecord: opts.forceTrafficRecord,
        },
      );
    };

    const tool = getMcpTool(toolName, enabledModules);
    if (!tool) {
      recordAudit("not_found", 404, "unknown", false, 0, "tool_not_found");
      return rpcError(reqId, -32602, `Unknown tool or disabled module: ${toolName}`);
    }

    // Policy check 1: denied_tools (always wins)
    if (policy.denied_tools.includes(tool.name)) {
      const denied = toolError(
        "tool_denied",
        `Tool '${tool.name}' is blocked by [mcp].denied_tools policy.`,
      );
      const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
      recordAudit("denied", 403, tool.module, Boolean(tool.write), 0, "denied_tools");
      return res;
    }

    // Policy check 2: allowed_tools allowlist (when non-empty)
    if (policy.allowed_tools.length > 0 && !policy.allowed_tools.includes(tool.name)) {
      const denied = toolError(
        "tool_not_allowed",
        `Tool '${tool.name}' is not included in [mcp].allowed_tools policy.`,
      );
      const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
      recordAudit("denied", 403, tool.module, Boolean(tool.write), 0, "allowed_tools");
      return res;
    }

    // Policy check 3: server-enforced read-only mode
    if (readOnlyActive && tool.write) {
      const denied = toolError(
        "read_only_mode",
        `Write tool '${tool.name}' is blocked while read-only mode is active.`,
      );
      const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
      recordAudit("denied", 403, tool.module, true, 0, "read_only_mode");
      return res;
    }

    // Policy check 4: [mcp].allow_writes
    if (tool.write && !policy.allow_writes) {
      const denied = toolError(
        "writes_disabled",
        `Write tool '${tool.name}' is blocked because [mcp].allow_writes is false.`,
      );
      const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
      recordAudit("denied", 403, tool.module, true, 0, "allow_writes_false");
      return res;
    }

    // Policy check 5: enforce confirm:true, read-only, and allow_writes on call_operation targets
    if (tool.name === "call_operation") {
      const targetOpId = typeof toolArgs.id === "string" ? toolArgs.id.trim() : "";
      const targetOp = targetOpId ? describeOperation(targetOpId, enabledModules) : null;
      if (targetOp) {
        if (targetOp.confirm) {
          const denied = toolError(
            "confirmation_required",
            `Operation '${targetOp.id}' requires interactive human confirmation and cannot be called directly via MCP. Call 'request_action' to queue it for approval in /approvals.`,
            {
              operationId: targetOp.id,
              recommendedTool: "request_action",
              approvalsPath: "/approvals",
            },
          );
          const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
          recordAudit("denied", 403, targetOp.module, true, 0, "confirmation_required");
          return res;
        }
        if (targetOp.scope === "write" && readOnlyActive) {
          const denied = toolError(
            "read_only_mode",
            `Write operation '${targetOp.id}' is blocked while read-only mode is active.`,
            { operationId: targetOp.id },
          );
          const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
          recordAudit("denied", 403, targetOp.module, true, 0, "read_only_mode");
          return res;
        }
        if (targetOp.scope === "write" && !policy.allow_writes) {
          const denied = toolError(
            "writes_disabled",
            `Write operation '${targetOp.id}' is blocked because [mcp].allow_writes is false.`,
            { operationId: targetOp.id },
          );
          const res = rpcResult(reqId, { ...denied, _meta: { via: "mcp", tool: tool.name } });
          recordAudit("denied", 403, targetOp.module, true, 0, "allow_writes_false");
          return res;
        }
      }
    }

    const ctx: OperationContext = {
      actor: auth.actor,
      interactive: false,
      via: "mcp",
      enabledModules,
      readOnly: readOnlyActive,
    };

    try {
      const rawOut = await requestOptsStore.run(opts, () => tool.handler(toolArgs, ctx));
      const wrapAsUntrusted =
        tool.name !== "call_operation" && !TRUSTED_SYSTEM_METADATA_TOOLS.has(tool.name);
      const { result, truncated } = sanitizeAndWrapResult(
        tool.name,
        rawOut,
        auth.actor,
        policy.max_output_bytes,
        wrapAsUntrusted,
      );
      const bytesOut = Buffer.byteLength(JSON.stringify(result), "utf8");
      recordAudit(
        result.isError ? "error" : "ok",
        result.isError ? 400 : 200,
        tool.module,
        Boolean(tool.write),
        bytesOut,
        undefined,
        truncated,
      );
      return rpcResult(reqId, result);
    } catch (err) {
      const errOut = toolError(
        "tool_execution_error",
        sanitize(err instanceof Error ? err.message : String(err)),
      );
      const bytesOut = Buffer.byteLength(JSON.stringify(errOut), "utf8");
      recordAudit("error", 500, tool.module, Boolean(tool.write), bytesOut, "handler_exception");
      return rpcResult(reqId, { ...errOut, _meta: { via: "mcp", tool: tool.name } });
    }
  }

  if (method === "resources/list") {
    return rpcResult(reqId, {
      resources: [
        {
          uri: "lifeos://status",
          name: "LifeOS Pulse Status",
          description: "Runtime MCP status, active modules count, read-only state, and policy summary.",
          mimeType: "application/json",
        },
        {
          uri: "lifeos://modules",
          name: "LifeOS Active Modules",
          description: "Resolved module toggle map from PULSE.toml and PULSE.user.toml.",
          mimeType: "application/json",
        },
        {
          uri: "lifeos://operations",
          name: "LifeOS Operations Catalog",
          description: "Machine-readable operations catalog filtered on active modules.",
          mimeType: "application/json",
        },
      ],
    });
  }

  if (method === "resources/read") {
    const rawParams = msg.params;
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      return rpcError(reqId, -32602, "Invalid params: expected object with 'uri'.");
    }
    const uri = typeof (rawParams as Record<string, unknown>).uri === "string"
      ? ((rawParams as Record<string, unknown>).uri as string).trim()
      : "";

    if (uri === "lifeos://status") {
      const activeModules = Object.entries(enabledModules)
        .filter(([, on]) => on)
        .map(([k]) => k)
        .sort();
      const payload = {
        server: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
        protocolVersion: MCP_PROTOCOL_VERSION,
        readOnly: readOnlyActive,
        activeModulesCount: activeModules.length,
        policy: {
          allowWrites: policy.allow_writes,
          maxOutputBytes: policy.max_output_bytes,
          allowedToolsCount: policy.allowed_tools.length,
          deniedToolsCount: policy.denied_tools.length,
        },
      };
      return rpcResult(reqId, {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      });
    }

    if (uri === "lifeos://modules") {
      return rpcResult(reqId, {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify({ modules: enabledModules }, null, 2),
          },
        ],
      });
    }

    if (uri === "lifeos://operations") {
      const operations = listOperations(enabledModules);
      return rpcResult(reqId, {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify({ count: operations.length, operations }, null, 2),
          },
        ],
      });
    }

    return rpcError(reqId, -32602, `Unknown resource URI: ${uri}`);
  }

  return rpcError(reqId, -32601, `Method not found: ${method}`);
}

// ── Pulse Module Contract & HTTP Router ──────────────────────────────────────

export function configureMcpServer(opts: McpServerOptions): void {
  moduleState.defaults = { ...opts };
}

export function resetMcpServerForTest(): void {
  moduleState.defaults = {};
  moduleState.rateLimiter = createRateLimiter();
  moduleState.autoRegistered = false;
  moduleState.running = false;
  moduleState.startedAt = null;
}

export async function start(opts?: McpServerOptions): Promise<void> {
  if (opts) configureMcpServer(opts);
  const eff = getEffectiveOptions();
  if (!eff.skipAutoRegister) {
    registerBuiltinMcpCatalog(eff);
  }
  moduleState.running = true;
  moduleState.startedAt = new Date();
}

export async function stop(): Promise<void> {
  moduleState.running = false;
}

export function health(): { status: "healthy" | "stopped"; details: Record<string, unknown> } {
  const policy = resolveMcpPolicy();
  const enabledModules = resolveEnabledModules();
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      startedAt: moduleState.startedAt?.toISOString() ?? null,
      allowWrites: policy.allow_writes,
      maxOutputBytes: policy.max_output_bytes,
      visibleTools: getVisibleMcpTools(undefined, enabledModules, policy).length,
      operations: listOperations(enabledModules).length,
    },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  overrideOpts?: McpServerOptions,
): Promise<Response | null> {
  const cleanPath = pathname.replace(/\/+$/, "") || "/";
  if (cleanPath !== "/mcp" && cleanPath !== "/api/operations") {
    return null;
  }

  const opts = getEffectiveOptions(overrideOpts);
  ensureCatalogReady(opts);

  const auth = checkGuardsAndAuth(req, cleanPath, opts);
  if (!auth.ok) return auth.response;

  const method = req.method.toUpperCase();

  // ── GET /api/operations ──
  if (cleanPath === "/api/operations") {
    if (method !== "GET" && method !== "HEAD") {
      const res = errorResponse(405, "method_not_allowed", "Only GET and HEAD are allowed on /api/operations.");
      const headers = new Headers(res.headers);
      headers.set("Allow", "GET, HEAD");
      return new Response(res.body, { status: 405, headers });
    }

    const enabledModules = resolveEnabledModules(opts);
    const url = new URL(req.url, "http://127.0.0.1");
    const moduleFilter = (url.searchParams.get("module") ?? "").trim().toLowerCase();
    const scopeFilter = (url.searchParams.get("scope") ?? "").trim().toLowerCase();

    let operations = listOperations(enabledModules);
    if (moduleFilter) {
      operations = operations.filter((o) => o.module.toLowerCase() === moduleFilter);
    }
    if (scopeFilter === "read" || scopeFilter === "write") {
      operations = operations.filter((o) => o.scope === scopeFilter);
    }

    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };

    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    return Response.json(
      {
        count: operations.length,
        operations,
        generatedAt: new Date().toISOString(),
      },
      { status: 200, headers },
    );
  }

  // ── /mcp ──
  if (method === "DELETE") {
    const res = errorResponse(405, "method_not_allowed", "DELETE is not supported on /mcp.");
    const headers = new Headers(res.headers);
    headers.set("Allow", "POST, GET");
    return new Response(res.body, { status: 405, headers });
  }

  if (method === "GET" || method === "HEAD") {
    const accept = (req.headers.get("accept") ?? "").toLowerCase();
    const wantsSseOnly = accept.includes("text/event-stream") && !accept.includes("text/html");
    if (wantsSseOnly) {
      return new Response(null, {
        status: 405,
        headers: {
          Allow: "POST, GET",
          Vary: "Accept",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const headers = {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept",
    };
    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(renderMcpInfoHtml(opts), { status: 200, headers });
  }

  if (method !== "POST") {
    const res = errorResponse(405, "method_not_allowed", `Method ${method} is not allowed on /mcp.`);
    const headers = new Headers(res.headers);
    headers.set("Allow", "POST, GET");
    return new Response(res.body, { status: 405, headers });
  }

  // Rate limit POST /mcp
  const limiter = opts.rateLimiter === undefined ? moduleState.rateLimiter : opts.rateLimiter;
  if (limiter) {
    const rl = limiter.check("mcp", auth.actor);
    if (!rl.allowed) {
      logOpsEvent({
        eventType: "security.rate_limited",
        severity: "warn",
        actor: auth.actor,
        route: "/mcp",
        detail: { group: "mcp", retryAfterSec: rl.retryAfterSec },
        stateDir: opts.stateDir,
      });
      return rateLimitResponse(rl.retryAfterSec);
    }
  }

  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const parsed = await readJsonBodyWithLimit<unknown>(req, maxBody);
  if (!parsed.ok) {
    if (parsed.response.status === 413) {
      return parsed.response;
    }
    return rpcError(null, -32700, "Parse error: invalid JSON body", 400);
  }

  const payload = parsed.data;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return rpcError(null, -32600, "Invalid Request: expected a single JSON-RPC 2.0 object", 400);
  }

  return await handleJsonRpcMessage(payload as JsonRpcRequest, auth, opts);
}
