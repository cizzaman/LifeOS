/**
 * Harness Pulse module — read-only live surface over the LifeOS Autonomous Harness:
 *   - 5 capability planes (MCP & APIs, Real-Time Files/Data/Logs, Browser & Computer-Use,
 *     Comms [Phone/Email], Payments & Credentials) probed live from the host environment
 *   - Continuous task Markdown trackers (LIFEOS/USER/CONTINUOUS/*.md)
 *   - Decision memory (LIFEOS/USER/PRINCIPAL/DECISIONS_MEMORY.md)
 *   - Daily continuation run history (LIFEOS/USER/MEMORY/CONTINUOUS/runs.jsonl)
 *
 * Routes:
 *   GET /api/harness                → full overview payload
 *   GET /api/harness/task?id=<slug> → detailed continuous task tracker (.md + parsed)
 *   GET /api/harness/memory         → DECISIONS_MEMORY.md + CAPABILITIES.md
 *   GET /api/harness/status         → module health
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import {
  loadContinuousTasks,
  loadRunnerState,
  resolvePaths,
  type ContinuousTask,
  type PathsConfig,
} from "../../TOOLS/ContinuousRunner.ts";

export interface HarnessConfig {
  forgejoTokenPath?: string;
  opsTools?: string[];
  codingAgents?: string[];
  vaultTokenPath?: string;
  vaultClis?: string[];
  localLlmUrl?: string;
  localLlmModelPath?: string;
  localLlmModelName?: string;
  localLlmBinaries?: string[];
}

const MODULE_NAME = "harness";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
const state = { running: false };

export interface CapabilityCheck {
  id: string;
  label: string;
  status: "ready" | "partial" | "missing";
  detail: string;
}

export interface CapabilityPlane {
  id: string;
  title: string;
  summary: string;
  status: "ready" | "partial" | "missing";
  checks: CapabilityCheck[];
}

export interface RunHistoryEntry {
  ts: string;
  date: string;
  tasks: string[];
  activeCount: number;
  unresolvedQuestions: number;
  executed: boolean;
}

export interface HarnessOverview {
  planes: CapabilityPlane[];
  tasks: Array<Omit<ContinuousTask, "body" | "filePath">>;
  totals: {
    activeTasks: number;
    openItems: number;
    doneItems: number;
    experiments: number;
    openQuestions: number;
    decisionsRecorded: number;
    readyChecks: number;
    totalChecks: number;
  };
  dailyJob: {
    configured: boolean;
    schedule: string | null;
    mode: "execute" | "brief";
    backend: "hybrid" | "local" | "cloud";
    lastRun: RunHistoryEntry | null;
    recentRuns: RunHistoryEntry[];
    rateLimitPaused: boolean;
    rateLimitPausedUntil: string | null;
    lastUsagePct: number | null;
    pauseReason: string | null;
  };
  updatedAt: string;
}

function commandExists(name: string): string | null {
  try {
    return Bun.which(name);
  } catch {
    return null;
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function countProjectAliases(homeDir: string): number {
  const sh = join(homeDir, ".config", "shell", "projects.sh");
  if (!existsSync(sh)) return 0;
  try {
    const text = readFileSync(sh, "utf8");
    const m = text.match(/_PROJECT_REPOS=\(([\s\S]*?)\)/);
    return m ? m[1].trim().split(/\s+/).filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

function collectMcpServers(homeDir: string): string[] {
  const names = new Set<string>();
  for (const rel of [
    join(".gemini", "config", "mcp_config.json"),
    join(".claude", "settings.json"),
    ".claude.json",
  ]) {
    const obj = readJsonSafe(join(homeDir, rel));
    const servers = obj?.mcpServers;
    if (servers && typeof servers === "object") {
      for (const k of Object.keys(servers as Record<string, unknown>)) names.add(k);
    }
  }
  const codexToml = join(homeDir, ".codex", "config.toml");
  if (existsSync(codexToml)) {
    try {
      const txt = readFileSync(codexToml, "utf8");
      for (const m of txt.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)) {
        names.add(m[1]);
      }
    } catch {
      /* ignore */
    }
  }
  return [...names].sort();
}

function planeStatus(checks: CapabilityCheck[]): "ready" | "partial" | "missing" {
  const readyCount = checks.filter((c) => c.status === "ready").length;
  if (readyCount === checks.length && checks.length > 0) return "ready";
  if (readyCount > 0 || checks.some((c) => c.status === "partial")) return "partial";
  return "missing";
}

function expandHomePath(p: string, homeDir: string): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return join(homeDir, p.slice(2));
  return p;
}

function stringList(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out = val.map((v) => String(v ?? "").trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

export function loadHarnessConfig(homeDir = homedir()): HarnessConfig {
  const candidates = [
    process.env.LIFEOS_HARNESS_CONFIG ? expandHomePath(process.env.LIFEOS_HARNESS_CONFIG, homeDir) : null,
    join(homeDir, ".claude", "LIFEOS", "USER", "CONFIG", "harness.json"),
  ].filter((p): p is string => Boolean(p));

  for (const cfgPath of candidates) {
    const raw = readJsonSafe(cfgPath);
    if (!raw) continue;
    return {
      forgejoTokenPath: typeof raw.forgejoTokenPath === "string" ? raw.forgejoTokenPath : undefined,
      opsTools: stringList(raw.opsTools),
      codingAgents: stringList(raw.codingAgents),
      vaultTokenPath: typeof raw.vaultTokenPath === "string" ? raw.vaultTokenPath : undefined,
      vaultClis: stringList(raw.vaultClis),
      localLlmUrl: typeof raw.localLlmUrl === "string" ? raw.localLlmUrl : undefined,
      localLlmModelPath: typeof raw.localLlmModelPath === "string" ? raw.localLlmModelPath : undefined,
      localLlmModelName: typeof raw.localLlmModelName === "string" ? raw.localLlmModelName : undefined,
      localLlmBinaries: stringList(raw.localLlmBinaries),
    };
  }
  return {};
}

export function probeCapabilityPlanes(homeDir = homedir()): CapabilityPlane[] {
  const cfg = loadHarnessConfig(homeDir);
  const mcpNames = collectMcpServers(homeDir);
  const forgejoTokenPath = expandHomePath(
    process.env.LIFEOS_FORGEJO_TOKEN_PATH || cfg.forgejoTokenPath || join(homeDir, ".config", "forgejo", "api.token"),
    homeDir,
  );
  const forgejoToken = existsSync(forgejoTokenPath);
  const ghBin = commandExists("gh");
  const repoAliases = countProjectAliases(homeDir);

  const mcpChecks: CapabilityCheck[] = [
    {
      id: "mcp-servers",
      label: "MCP Servers",
      status: mcpNames.length > 0 ? "ready" : "missing",
      detail: mcpNames.length > 0 ? mcpNames.join(", ") : "No MCP servers configured",
    },
    {
      id: "forgejo-api",
      label: "Git Forge API",
      status: forgejoToken ? "ready" : "missing",
      detail: forgejoToken
        ? "Forge API token active"
        : "Set LIFEOS_FORGEJO_TOKEN_PATH or harness.json forgejoTokenPath",
    },
    {
      id: "github-cli",
      label: "GitHub CLI (gh)",
      status: ghBin ? "ready" : "missing",
      detail: ghBin || "Not installed",
    },
  ];

  const envOpsTools = (process.env.LIFEOS_HARNESS_OPS_TOOLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const opsCandidates = envOpsTools.length > 0 ? envOpsTools : (cfg.opsTools ?? ["tailscale", "git", "tmux", "docker"]);
  const foundOpsTools = opsCandidates.filter((b) => Boolean(commandExists(b)));

  const dataChecks: CapabilityCheck[] = [
    {
      id: "repo-aliases",
      label: "Repository Aliases",
      status: repoAliases > 0 ? "ready" : "missing",
      detail: repoAliases > 0 ? `${repoAliases} repos in ~/.config/shell/projects.sh` : "projects.sh not found",
    },
    {
      id: "lifeos-user",
      label: "LifeOS USER & Memory",
      status: existsSync(join(homeDir, ".claude", "LIFEOS", "USER")) ? "ready" : "missing",
      detail: "~/.claude/LIFEOS/USER + Pulse /api/search",
    },
    {
      id: "fleet-tools",
      label: "Fleet & Ops CLIs",
      status: foundOpsTools.length >= 2 ? "ready" : foundOpsTools.length > 0 ? "partial" : "missing",
      detail: foundOpsTools.length > 0 ? foundOpsTools.join(", ") : "No configured local ops tools found",
    },
  ];

  const hasBrowser = Boolean(
    commandExists("chromium") ||
      commandExists("google-chrome") ||
      existsSync(join(homeDir, ".cache", "ms-playwright")),
  );
  const hasInterceptor =
    existsSync(join(homeDir, ".claude", "skills", "Interceptor")) ||
    existsSync(join(homeDir, ".agents", "skills", "Interceptor"));
  const desktopTools = ["wtype", "ydotool", "xdotool", "wl-copy", "hyprctl", "grim"].filter((b) =>
    Boolean(commandExists(b)),
  );
  const codingAgentCandidates = cfg.codingAgents ?? ["claude", "codex"];
  const foundCodingAgents = codingAgentCandidates.filter((b) => Boolean(commandExists(b)));

  const handsChecks: CapabilityCheck[] = [
    {
      id: "browser-use",
      label: "Browser Automation",
      status: hasBrowser && hasInterceptor ? "ready" : hasBrowser ? "partial" : "missing",
      detail:
        [
          hasInterceptor ? "Interceptor" : null,
          existsSync(join(homeDir, ".cache", "ms-playwright")) ? "Playwright" : null,
          commandExists("chromium") ? "Chromium" : null,
        ]
          .filter(Boolean)
          .join(", ") || "No browser automation detected",
    },
    {
      id: "computer-use",
      label: "Keyboard, Mouse & Screen",
      status: desktopTools.length >= 3 ? "ready" : desktopTools.length > 0 ? "partial" : "missing",
      detail: desktopTools.length > 0 ? desktopTools.join(", ") : "No desktop input tools found",
    },
    {
      id: "agents-cli",
      label: "Coding Agents",
      status: foundCodingAgents.length > 0 ? "ready" : "missing",
      detail: foundCodingAgents.join(", ") || "None",
    },
  ];

  const hasRelay = existsSync(join(homeDir, ".claude", "LIFEOS", "RELAY"));
  const hasGws = Boolean(commandExists("gws"));
  const hasGwsClient = existsSync(join(homeDir, ".config", "gws", "client_secret.json"));
  const hasGwsAuth =
    existsSync(join(homeDir, ".config", "gws", "credentials.json")) ||
    existsSync(join(homeDir, ".config", "gws", "credentials.enc"));
  const commsChecks: CapabilityCheck[] = [
    {
      id: "relay-messaging",
      label: "Tex / Relay & Guard",
      status: hasRelay ? "ready" : "missing",
      detail: hasRelay ? "Messaging bridge + TextingGuard" : "Relay not installed",
    },
    {
      id: "email-cli",
      label: "Email (gws + Gmail MCP)",
      status: hasGws && hasGwsAuth ? "ready" : hasGws ? "partial" : "missing",
      detail:
        hasGws && hasGwsAuth
          ? "gws OAuth active (read + draft triage; no auto-send)"
          : hasGws && hasGwsClient
            ? "gws + client_secret installed (run gws auth login)"
            : hasGws
              ? "gws installed; OAuth login pending"
              : "gws not installed on host",
    },
  ];

  const vaultClis = cfg.vaultClis ?? ["pass-cli", "op", "bw"];
  const foundVaultCli = vaultClis.find((b) => Boolean(commandExists(b))) ?? null;
  const vaultTokenPath = expandHomePath(
    process.env.LIFEOS_VAULT_TOKEN_PATH || cfg.vaultTokenPath || join(homeDir, ".config", "lifeos", "vault.token"),
    homeDir,
  );
  const hasVaultToken = existsSync(vaultTokenPath);
  const paymentChecks: CapabilityCheck[] = [
    {
      id: "secrets-vault",
      label: "Secrets Vault (Scoped)",
      status: foundVaultCli && hasVaultToken ? "ready" : foundVaultCli || hasVaultToken ? "partial" : "missing",
      detail:
        foundVaultCli && hasVaultToken
          ? `${foundVaultCli} scoped vault active`
          : foundVaultCli
            ? `${foundVaultCli} present, token not configured`
            : hasVaultToken
              ? "Vault token present, CLI not detected"
              : "No scoped vault CLI configured",
    },
    {
      id: "spending-guard",
      label: "Payment & Spend Guardrails",
      status: "ready",
      detail: "Explicit approval / pre-approved cap required for real charges",
    },
  ];

  const localLlmUrl = process.env.LIFEOS_LOCAL_LLM_URL || cfg.localLlmUrl || "http://127.0.0.1:11434";
  const localModelPath = process.env.LIFEOS_LOCAL_LLM_MODEL_PATH || cfg.localLlmModelPath;
  const resolvedModelPath = localModelPath ? expandHomePath(localModelPath, homeDir) : null;
  const hasLocalModel = Boolean(resolvedModelPath && existsSync(resolvedModelPath));
  const localLlmBins = cfg.localLlmBinaries ?? ["llama-server", "ollama"];
  const foundLocalRuntime = localLlmBins.find((b) => Boolean(commandExists(b))) ?? null;
  const modelLabel =
    process.env.LIFEOS_LOCAL_LLM_MODEL ||
    cfg.localLlmModelName ||
    (resolvedModelPath ? basename(resolvedModelPath) : "local model");
  const hasNvidiaSmi = Boolean(commandExists("nvidia-smi"));
  const localAiChecks: CapabilityCheck[] = [
    {
      id: "local-llm",
      label: "Local LLM Runtime",
      status: hasLocalModel && foundLocalRuntime ? "ready" : hasLocalModel || foundLocalRuntime ? "partial" : "missing",
      detail:
        hasLocalModel && foundLocalRuntime
          ? `${modelLabel} via ${foundLocalRuntime} @ ${localLlmUrl}`
          : foundLocalRuntime
            ? `${foundLocalRuntime} installed @ ${localLlmUrl}`
            : hasLocalModel
              ? `${modelLabel} configured @ ${localLlmUrl}`
              : "No local LLM runtime configured",
    },
    {
      id: "local-gpu",
      label: "Local GPU & Fail-Closed Guard",
      status: hasNvidiaSmi ? "ready" : "partial",
      detail: hasNvidiaSmi
        ? "GPU detected; local-only tasks blocked from cloud AI labs"
        : "CPU fallback; local-only tasks blocked from cloud AI labs",
    },
  ];

  return [
    {
      id: "mcp-apis",
      title: "MCP & APIs",
      summary: "Structured tool access across configured MCP servers, Git forges, and cloud APIs.",
      status: planeStatus(mcpChecks),
      checks: mcpChecks,
    },
    {
      id: "files-data-logs",
      title: "Files, Data & Logs",
      summary: "Real-time access to repositories, LifeOS USER/MEMORY, Pulse APIs, and fleet logs.",
      status: planeStatus(dataChecks),
      checks: dataChecks,
    },
    {
      id: "hands-browser",
      title: "Hands: Computer-Use & Browser-Use",
      summary: "Keyboard, screen, window control, Playwright, and real-browser Interceptor automation.",
      status: planeStatus(handsChecks),
      checks: handsChecks,
    },
    {
      id: "comms",
      title: "Comms: Phone & Email",
      summary: "Notifications, messaging relay, and guarded outbound email/SMS channels.",
      status: planeStatus(commsChecks),
      checks: commsChecks,
    },
    {
      id: "payments-credentials",
      title: "Payments & Credentials",
      summary: "Scoped secret vault and payment rails behind strict approval boundaries.",
      status: planeStatus(paymentChecks),
      checks: paymentChecks,
    },
    {
      id: "local-sovereign-ai",
      title: "Local Sovereign AI (Security)",
      summary: "Zero-cloud local GPU inference for security, secrets, finances, and private inbox triage.",
      status: planeStatus(localAiChecks),
      checks: localAiChecks,
    },
  ];
}

function readRecentRuns(paths: PathsConfig): RunHistoryEntry[] {
  const runsFile = join(paths.memoryDir, "runs.jsonl");
  if (!existsSync(runsFile)) return [];
  try {
    const lines = readFileSync(runsFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-14)
      .map((l) => {
        try {
          return JSON.parse(l) as RunHistoryEntry;
        } catch {
          return null;
        }
      })
      .filter((x): x is RunHistoryEntry => Boolean(x))
      .reverse();
  } catch {
    return [];
  }
}

function readDailyJobConfig(paths: PathsConfig): {
  configured: boolean;
  schedule: string | null;
  mode: "execute" | "brief";
  backend: "hybrid" | "local" | "cloud";
} {
  const userToml = join(paths.userDir, "CONFIG", "PULSE.user.toml");
  if (!existsSync(userToml)) return { configured: false, schedule: null, mode: "brief", backend: "hybrid" };
  try {
    const raw = readFileSync(userToml, "utf8");
    const idx = raw.indexOf('name = "continuous-tasks-daily"');
    if (idx === -1) return { configured: false, schedule: null, mode: "brief", backend: "hybrid" };
    const snippet = raw.slice(idx, idx + 450);
    const sched = snippet.match(/schedule\s*=\s*"([^"]+)"/);
    const cmd = snippet.match(/command\s*=\s*"([^"]+)"/);
    const mode: "execute" | "brief" = cmd && /--execute/.test(cmd[1]) ? "execute" : "brief";
    const backendMatch = cmd ? cmd[1].match(/--backend\s+(hybrid|local|cloud)/) : null;
    const backend = (backendMatch ? backendMatch[1] : "hybrid") as "hybrid" | "local" | "cloud";
    return { configured: true, schedule: sched ? sched[1] : null, mode, backend };
  } catch {
    return { configured: false, schedule: null, mode: "brief", backend: "hybrid" };
  }
}

function countDecisions(paths: PathsConfig): number {
  if (!existsSync(paths.decisionsMemoryFile)) return 0;
  try {
    const raw = readFileSync(paths.decisionsMemoryFile, "utf8");
    const rows = raw
      .split(/\r?\n/)
      .filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(l));
    return rows.length;
  } catch {
    return 0;
  }
}

export function loadHarnessOverview(
  paths: PathsConfig = resolvePaths(),
  homeDir = homedir(),
): HarnessOverview {
  const planes = probeCapabilityPlanes(homeDir);
  const fullTasks = loadContinuousTasks(paths);
  const tasks = fullTasks.map(({ body: _b, filePath: _f, ...summary }) => summary);
  const recentRuns = readRecentRuns(paths);
  const jobCfg = readDailyJobConfig(paths);
  const runnerState = loadRunnerState(paths);
  const pausedMs = runnerState?.rateLimitPausedUntil ? Date.parse(runnerState.rateLimitPausedUntil) : Number.NaN;
  const rateLimitPaused = Number.isFinite(pausedMs) && pausedMs > Date.now();

  const openItems = tasks.reduce((n, t) => n + t.tasksOpen, 0);
  const doneItems = tasks.reduce((n, t) => n + t.tasksDone, 0);
  const experiments = tasks.reduce((n, t) => n + t.experimentsCount, 0);
  const openQuestions = tasks.reduce(
    (n, t) => n + t.openQuestions.filter((q) => !q.resolved).length,
    0,
  );
  const allChecks = planes.flatMap((p) => p.checks);

  return {
    planes,
    tasks,
    totals: {
      activeTasks: tasks.filter((t) => t.status === "active").length,
      openItems,
      doneItems,
      experiments,
      openQuestions,
      decisionsRecorded: countDecisions(paths),
      readyChecks: allChecks.filter((c) => c.status === "ready").length,
      totalChecks: allChecks.length,
    },
    dailyJob: {
      configured: jobCfg.configured,
      schedule: jobCfg.schedule,
      mode: jobCfg.mode,
      backend: jobCfg.backend,
      lastRun: recentRuns[0] ?? null,
      recentRuns,
      rateLimitPaused,
      rateLimitPausedUntil: runnerState?.rateLimitPausedUntil ?? null,
      lastUsagePct: runnerState?.lastUsagePct ?? null,
      pauseReason: runnerState?.pauseReason ?? null,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function loadHarnessTaskDetail(
  slug: string,
  paths: PathsConfig = resolvePaths(),
): (Omit<ContinuousTask, "filePath"> & { content: string }) | null {
  if (!SLUG_RE.test(slug)) return null;
  const target = resolve(paths.continuousDir, `${slug}.md`);
  const root = resolve(paths.continuousDir);
  if (!target.startsWith(root + sep) || !existsSync(target)) return null;
  const tasks = loadContinuousTasks(paths);
  const match = tasks.find((t) => t.slug === slug || t.id === slug);
  if (!match) return null;
  const { filePath: _f, ...rest } = match;
  return { ...rest, content: match.body };
}

export function loadHarnessMemory(paths: PathsConfig = resolvePaths()): {
  decisions: { exists: boolean; updatedAt: string | null; content: string };
  capabilities: { exists: boolean; updatedAt: string | null; content: string };
} {
  const readDoc = (filePath: string) => {
    if (!existsSync(filePath)) return { exists: false, updatedAt: null, content: "" };
    const st = statSync(filePath);
    return {
      exists: true,
      updatedAt: st.mtime.toISOString(),
      content: readFileSync(filePath, "utf8"),
    };
  };
  return {
    decisions: readDoc(paths.decisionsMemoryFile),
    capabilities: readDoc(join(paths.userDir, "HARNESS", "CAPABILITIES.md")),
  };
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  try {
    const ov = loadHarnessOverview();
    return {
      status: state.running ? "healthy" : "stopped",
      details: {
        activeTasks: ov.totals.activeTasks,
        openQuestions: ov.totals.openQuestions,
        decisionsRecorded: ov.totals.decisionsRecorded,
      },
    };
  } catch {
    return { status: state.running ? "healthy" : "stopped" };
  }
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/harness/, "") || "/";
  if (sub === "/" || sub === "/overview") {
    return Response.json(loadHarnessOverview(), { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/task") {
    const url = new URL(req.url);
    const id = url.searchParams.get("id") ?? "";
    const detail = loadHarnessTaskDetail(id);
    if (!detail) return Response.json({ error: "Continuous task not found" }, { status: 404 });
    return Response.json(detail, { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/memory") {
    return Response.json(loadHarnessMemory(), { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/status" || sub === "/health") {
    return Response.json(health());
  }
  return null;
}
