/**
 * Dynamic Privacy & Transparency Inventory (`GET /api/system/transparency`).
 *
 * Builds the privacy/transparency report dynamically on every request from the
 * live running configuration (`config.modules`, PULSE.toml + PULSE.user.toml,
 * active AI surfaces, Billing Guard, network guards, MCP policy, active
 * notification channels, active mail transport, and retention policies).
 *
 * Invariant: disabled modules and unconfigured channels are NEVER reported as
 * active or listed in active surfaces, encrypted stores, or retention tables.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfigToml, USER_CRON_PATH } from "../lib";
import { resolveMailTransport, type MailTransport, type MailTransportName } from "../lib/mail-transport";
import { MODULE_DEFAULTS, resolveModules } from "../lib/modules";
import {
  loadQuietHoursFromFiles,
  resolveQuietHoursConfig,
  type QuietHoursConfig,
} from "../lib/quiet-hours";
import { getReadOnlyState, type ReadOnlyState } from "../lib/read-only";

const MODULE_NAME = "privacy";
const DEFAULT_PULSE_DIR = join(homedir(), ".claude", "LIFEOS", "PULSE");

export interface RuntimeTransparencyConfig {
  modules: Record<string, boolean>;
  mcp?: {
    allow_writes?: boolean;
    allowed_tools?: string[];
    denied_tools?: string[];
    max_output_bytes?: number;
  };
  notifications?: {
    ntfy?: { enabled?: boolean; topic?: string; server?: string };
    discord?: { enabled?: boolean; webhook?: string };
    twilio?: { enabled?: boolean; to_number?: string };
    quiet?: Partial<QuietHoursConfig>;
  };
}

export interface PrivacyOptions {
  /** Inject explicit config (used by pulse.ts runtime or hermetic unit tests). */
  config?: RuntimeTransparencyConfig;
  daemonDir?: string;
  userTomlPath?: string;
  transport?: MailTransport | MailTransportName;
  env?: Record<string, string | undefined>;
}

export interface TransparencyRetentionEntry {
  store: string;
  days: number;
  purpose: string;
}

export interface TransparencyReport {
  generatedAt: string;
  activeModules: string[];
  ai: {
    enabled: boolean;
    surfaces: string[];
    billingGuard: {
      enforced: boolean;
      apiKeyStripped: boolean;
      authTokenStripped: boolean;
      authMode: "subscription_oauth";
    };
  };
  networkGuards: {
    loopbackOnly: boolean;
    hostGuard: {
      active: boolean;
      extraHostsCount: number;
    };
    tailnetGuard: {
      configured: boolean;
      allowedLoginsCount: number;
      deniedIpsCount: number;
    };
    readOnlyMode: ReadOnlyState;
  };
  mcp: {
    allowWrites: boolean;
    allowedTools: string[];
    deniedTools: string[];
    maxOutputBytes: number;
    bearerAuthConfigured: boolean;
    remoteAllowlistHosts: string[];
  } | null;
  notifications: {
    channels: string[];
    quietHours: QuietHoursConfig;
  } | null;
  mail: {
    enabled: boolean;
    transport: MailTransportName | null;
  };
  encryption: {
    algorithm: "AES-256-GCM";
    keyRotationSupported: boolean;
    encryptedStores: string[];
  };
  retention: TransparencyRetentionEntry[];
}

type ConfigProvider = () => RuntimeTransparencyConfig | null;

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  provider: ConfigProvider | null;
  defaultOpts: PrivacyOptions;
} = {
  running: false,
  startedAt: null,
  provider: null,
  defaultOpts: {},
};

/**
 * Allows `pulse.ts` to register a live getter for its resolved runtime config
 * so `/api/system/transparency` always reflects the exact running instance.
 */
export function setRuntimeConfigProvider(provider: ConfigProvider | null): void {
  moduleState.provider = provider;
}

/**
 * Parse `LIFEOS_REMOTE_MCP_ALLOWLIST` into safe hostnames / server names only.
 * Strips URL credentials (`user:pass@`), query strings, paths, and rejects
 * values that resemble API keys or tokens.
 */
export function parseSafeAllowlistHosts(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const hosts: string[] = [];
  const seen = new Set<string>();

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    let candidate: string | null = null;
    if (trimmed.includes("://")) {
      try {
        const parsed = new URL(trimmed);
        candidate = parsed.hostname.toLowerCase();
      } catch {
        candidate = null;
      }
    } else {
      // Drop any accidental `user:pass@` or `/path?query`
      const withoutAuth = trimmed.includes("@") ? trimmed.split("@").pop()! : trimmed;
      const withoutPath = withoutAuth.split(/[/?#]/, 1)[0] ?? "";
      const withoutPort = withoutPath.split(":", 1)[0] ?? "";
      const clean = withoutPort.trim().toLowerCase();
      if (/^[a-z0-9][a-z0-9._-]{0,120}$/.test(clean) && !/^(?:sk|pk|ghp|glpat|bearer)-/i.test(clean)) {
        candidate = clean;
      }
    }

    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      hosts.push(candidate);
    }
  }

  return hosts;
}

function loadLiveConfigFromDisk(opts?: PrivacyOptions): RuntimeTransparencyConfig {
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
  const mcp = { ...sysMcp, ...usrMcp } as RuntimeTransparencyConfig["mcp"];

  const sysNotif = (systemParsed.notifications as Record<string, unknown> | undefined) ?? {};
  const usrNotif = (userParsed?.notifications as Record<string, unknown> | undefined) ?? {};
  const quiet = loadQuietHoursFromFiles(daemonDir, userTomlPath);

  return {
    modules,
    mcp,
    notifications: {
      ntfy: (usrNotif.ntfy ?? sysNotif.ntfy) as { enabled?: boolean; topic?: string; server?: string } | undefined,
      discord: (usrNotif.discord ?? sysNotif.discord) as { enabled?: boolean; webhook?: string } | undefined,
      twilio: (usrNotif.twilio ?? sysNotif.twilio) as { enabled?: boolean; to_number?: string } | undefined,
      quiet,
    },
  };
}

function splitNonEmpty(raw?: string): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Dynamically build the transparency report from live configuration.
 * Disabled modules and unconfigured external channels are strictly omitted.
 */
export function buildTransparencyReport(opts?: PrivacyOptions): TransparencyReport {
  const mergedOpts = { ...moduleState.defaultOpts, ...opts };
  const env = mergedOpts.env ?? process.env;
  const runtimeCfg =
    mergedOpts.config ??
    moduleState.provider?.() ??
    loadLiveConfigFromDisk(mergedOpts);

  // Merge with defaults only for missing keys when no explicit map was provided
  const modules: Record<string, boolean> = {};
  for (const key of Object.keys(MODULE_DEFAULTS)) {
    const val = runtimeCfg.modules[key];
    modules[key] = typeof val === "boolean" ? val : MODULE_DEFAULTS[key]!;
  }
  for (const [key, val] of Object.entries(runtimeCfg.modules)) {
    if (typeof val === "boolean") modules[key] = val;
  }

  const activeModules = Object.entries(modules)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
    .sort();

  // Active AI surfaces — omit every disabled AI surface
  const aiSurfaces: string[] = [];
  if (modules.ask) aiSurfaces.push("ask");
  if (modules.ai) aiSurfaces.push("ai");
  if (modules.da) aiSurfaces.push("da");
  if (modules.automations && modules.ai) aiSurfaces.push("automations");

  const aiEnabled = aiSurfaces.length > 0;

  // Network & access guards
  const bindAll = (env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1";
  const extraHosts = splitNonEmpty(env.LIFEOS_PULSE_EXTRA_HOSTS);
  const allowedLogins = splitNonEmpty(env.LIFEOS_PULSE_ALLOWED_LOGINS);
  const deniedIps = splitNonEmpty(env.LIFEOS_PULSE_DENIED_IPS);

  // MCP policy (null when mcp module is disabled)
  const mcpPolicy = modules.mcp
    ? {
        allowWrites: Boolean(runtimeCfg.mcp?.allow_writes ?? false),
        allowedTools: Array.isArray(runtimeCfg.mcp?.allowed_tools)
          ? runtimeCfg.mcp.allowed_tools.map(String)
          : [],
        deniedTools: Array.isArray(runtimeCfg.mcp?.denied_tools)
          ? runtimeCfg.mcp.denied_tools.map(String)
          : [],
        maxOutputBytes:
          typeof runtimeCfg.mcp?.max_output_bytes === "number" &&
          runtimeCfg.mcp.max_output_bytes > 0
            ? runtimeCfg.mcp.max_output_bytes
            : 65_536,
        bearerAuthConfigured: Boolean((env.LIFEOS_MCP_TOKENS ?? "").trim()),
        remoteAllowlistHosts: parseSafeAllowlistHosts(env.LIFEOS_REMOTE_MCP_ALLOWLIST),
      }
    : null;

  // Active mail transport
  const transport = resolveMailTransport(
    mergedOpts.transport ??
      (env.LIFEOS_MAIL_TRANSPORT as MailTransportName | undefined),
  );
  const mailEnabled = transport.isConfigured();

  // Active notification channels — only list channels that are both enabled and configured
  let notificationsSection: TransparencyReport["notifications"] = null;
  if (modules.notifications) {
    const channels: string[] = ["bell"];
    const notifCfg = runtimeCfg.notifications;

    const ntfyTopic = (notifCfg?.ntfy?.topic ?? env.NTFY_TOPIC ?? "").trim();
    if (notifCfg?.ntfy?.enabled !== false && ntfyTopic && !ntfyTopic.startsWith("${")) {
      channels.push("ntfy");
    }

    const discordHook = (notifCfg?.discord?.webhook ?? env.DISCORD_WEBHOOK ?? "").trim();
    if (notifCfg?.discord?.enabled !== false && discordHook && !discordHook.startsWith("${")) {
      channels.push("discord");
    }

    const twilioTo = (notifCfg?.twilio?.to_number ?? env.TWILIO_TO_NUMBER ?? "").trim();
    if (notifCfg?.twilio?.enabled !== false && twilioTo && !twilioTo.startsWith("${")) {
      channels.push("twilio");
    }

    if (modules.voice) {
      channels.push("voice");
    }

    if (mailEnabled) {
      channels.push("email");
    }

    notificationsSection = {
      channels,
      quietHours: resolveQuietHoursConfig(notifCfg?.quiet),
    };
  }

  // Active encrypted stores (omit stores for disabled modules)
  const encryptedStores: string[] = [];
  if (modules.wishes) encryptedStores.push("wishes");
  if (mailEnabled || modules.notifications) encryptedStores.push("held_mails");
  if (modules.approvals) encryptedStores.push("action_secrets");

  // Active retention schedule (14d / 30d / 90d, strictly matching enabled modules)
  const retention: TransparencyRetentionEntry[] = [
    { store: "ops_events", days: 90, purpose: "Sanitized operational audit log" },
    { store: "security_signals", days: 90, purpose: "Hourly-aggregated security counters" },
  ];
  if (modules.notifications) {
    retention.push({
      store: "notifications",
      days: 90,
      purpose: "In-app notification bell items",
    });
  }
  if (mailEnabled || modules.notifications) {
    retention.push({
      store: "mail_deliveries",
      days: 90,
      purpose: "Metadata-only email delivery log",
    });
  }
  if (modules.traffic) {
    retention.push({
      store: "traffic_events",
      days: 90,
      purpose: "Cookieless, IP-free request telemetry (salts rotated every 2d)",
    });
  }
  if (modules.jobs) {
    retention.push({
      store: "job_runs",
      days: 30,
      purpose: "Scheduled job execution history",
    });
  }
  if (modules.worklist) {
    retention.push({
      store: "worklist_notices",
      days: 30,
      purpose: "Deduplicated federated completion notices",
    });
  }
  if (modules.ask || modules.ai) {
    retention.push({
      store: "ai_refs",
      days: 90,
      purpose: "Source citations for AI Ask responses",
    });
  }
  if (modules.automations) {
    retention.push({
      store: "automation_runs",
      days: 90,
      purpose: "Automation run history",
    });
  }
  if (modules.dashboards) {
    retention.push({
      store: "dashboard_reports",
      days: 14,
      purpose: "Client-side dashboard render telemetry",
    });
  }
  if (modules.workshop) {
    retention.push({
      store: "workshop_reports",
      days: 14,
      purpose: "Workshop sandbox render lint reports",
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    activeModules,
    ai: {
      enabled: aiEnabled,
      surfaces: aiSurfaces,
      billingGuard: {
        enforced: true,
        apiKeyStripped: !env.ANTHROPIC_API_KEY,
        authTokenStripped: !env.ANTHROPIC_AUTH_TOKEN,
        authMode: "subscription_oauth",
      },
    },
    networkGuards: {
      loopbackOnly: !bindAll,
      hostGuard: {
        active: !bindAll,
        extraHostsCount: extraHosts.length,
      },
      tailnetGuard: {
        configured: allowedLogins.length > 0,
        allowedLoginsCount: allowedLogins.length,
        deniedIpsCount: deniedIps.length,
      },
      readOnlyMode: getReadOnlyState(),
    },
    mcp: mcpPolicy,
    notifications: notificationsSection,
    mail: {
      enabled: mailEnabled,
      transport: mailEnabled ? transport.name : null,
    },
    encryption: {
      algorithm: "AES-256-GCM",
      keyRotationSupported: true,
      encryptedStores,
    },
    retention,
  };
}

// ── Pulse module lifecycle & HTTP handler ──

export async function start(opts?: PrivacyOptions): Promise<void> {
  moduleState.defaultOpts = opts ?? {};
  moduleState.running = true;
  moduleState.startedAt = new Date();
}

export async function stop(): Promise<void> {
  moduleState.running = false;
  moduleState.provider = null;
  moduleState.defaultOpts = {};
}

export function health(): { status: string; details?: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: { module: MODULE_NAME },
  };
}

export async function handleRequest(
  req: Request,
  pathname: string,
  opts?: PrivacyOptions,
): Promise<Response | null> {
  const method = req.method.toUpperCase();

  if ((method === "GET" || method === "HEAD") && pathname === "/api/system/transparency") {
    const report = buildTransparencyReport(opts);
    return Response.json(report, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/api/privacy/status") {
    return Response.json(health(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  return null;
}
