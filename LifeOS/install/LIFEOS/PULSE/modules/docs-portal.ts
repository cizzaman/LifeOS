/**
 * Living Documentation Portal Pulse module (`F-105`, `F-107`, `F-109`, `F-111`, `F-112`).
 *
 * Routes:
 *   GET  /api/docs/portal          Manifest, chapters, glossary, live SHA-256 drift, 4 live appendices (A-D), liveCounts, updateStatus, pdfAvailable
 *   POST /api/docs/refresh         Recompute fresh SHA-256 drift and all 4 appendices ($0, no code writes)
 *   POST /api/docs/request-update  Idempotent update request: creates at most 1 open wish with purpose = "documentation"
 *   GET  /api/docs/pdf             Optional network-isolated Chromium PDF export (returns 501 with fallback "/docs/print" when unavailable)
 *
 * Exports:
 *   - `getDocsPortalMcpTools()` (`docs_portal_status`, `docs_portal_read`)
 *   - `getDocsPortalOperations()` (`docs.portal`, `docs.refresh`, `docs.request_update`)
 *   - `buildDocsPortalPayload()`, `buildAllAppendices()`, `requestDocumentationUpdate()`
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Dirent,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import {
  evaluatePortalDrift,
  loadPortalData,
  resolveDefaultPortalRoot,
  resolvePortalPaths,
  type PortalChapter,
  type PortalDriftReport,
  type PortalGlossary,
  type PortalManifest,
} from "../../TOOLS/DocsPortalLib.ts";
import { parseConfigToml, readState, USER_CRON_PATH, type DaemonState } from "../lib";
import { resolveActor } from "../lib/actor";
import { encryptText, type KeyRing } from "../lib/crypto";
import { MODULE_DEFAULTS, resolveModules } from "../lib/modules";
import {
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  type NavSectionId,
  type ObserverScope,
  type SearchArea,
} from "../lib/nav-manifest";
import {
  listMcpTools,
  listOperations,
  type McpToolDef,
  type OperationDef,
  type PublicMcpToolDef,
  type PublicOperationDef,
} from "../lib/operation-catalog";
import { emitNotificationSafe, logOpsEvent } from "../lib/ops-events";
import {
  escapeHtml,
  isPdfRendererAvailable,
  PdfRenderError,
  renderHtmlToPdf,
  type PdfRenderOptions,
} from "../lib/pdf-renderer";
import { isReadOnly } from "../lib/read-only";
import { errorResponse } from "../lib/security-headers";
import {
  decryptWishRow,
  insertWishEventTx,
  withImmediateTransaction,
  withWishesDb,
  type WishStatus,
} from "../lib/wishes-db";
import { computeDayScheduleMinutes } from "./jobs";
import {
  arbolJobs,
  hermesJobs,
  localJobs,
  pulseCronJobs,
  systemdUserJobs,
  type ScheduledJob,
  type SystemdUserJobsOptions,
} from "./scheduled";

const MODULE_NAME = "docs";
const HOME = homedir();
const DEFAULT_PULSE_DIR = join(HOME, ".claude", "LIFEOS", "PULSE");
const DEFAULT_SKILLS_DIR = join(HOME, ".claude", "skills");
const DEFAULT_HOOKS_DIR = join(HOME, ".claude", "hooks");

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-ant-|sk-proj-|sk-|pk-|ghp_|gho_|github_pat_|glpat-|xox[baprs]-|AKIA)[A-Za-z0-9._-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /[\w.+-]+@[\w-]+\.[a-z]{2,}/gi,
];

export interface DocsPortalModuleOptions {
  /** Repo root or LIFEOS root containing DOCUMENTATION/portal/ */
  rootDir?: string;
  /** Pulse daemon directory containing PULSE.toml */
  daemonDir?: string;
  /** Optional path to PULSE.user.toml */
  userTomlPath?: string;
  /** Optional path to PULSE/state/state.json */
  stateJsonPath?: string;
  /** Optional state directory for wishes.sqlite and ops.sqlite */
  stateDir?: string;
  /** Optional encryption keyRing override for wishes.sqlite */
  keyRing?: KeyRing;
  /** Explicit module toggles (overrides PULSE.toml resolution when supplied) */
  enabledModules?: Record<string, boolean>;
  /** Optional Makefile path override */
  makefilePath?: string;
  /** Optional TOOLS directory override */
  toolsDir?: string;
  /** Optional skills directory override */
  skillsDir?: string;
  /** Optional hooks directory override */
  hooksDir?: string;
  /** Optional LIFEOS_REMOTE_MCP_ALLOWLIST override */
  remoteMcpAllowlist?: string;
  /** Optional environment override for hermetic testing */
  env?: Record<string, string | undefined>;
  /** Optional systemd collector override for Vedlegg B */
  systemdOpts?: SystemdUserJobsOptions;
  /** Include host launchd/arbol/hermes collectors in Vedlegg B (default true when daemonDir not overridden) */
  includeExternalExecutors?: boolean;
  /** Optional PDF renderer configuration/runner override */
  pdfOptions?: PdfRenderOptions;
}

export interface AppendixPageRow {
  href: string;
  label: string;
  section: NavSectionId | "hidden";
  subgroup: string | null;
  module: string | null;
  enabled: boolean;
  goKey: string | null;
  searchArea: SearchArea;
  observerScope: ObserverScope;
  hidden: boolean;
}

export interface AppendixSurfaces {
  letter: "A";
  title: string;
  pages: AppendixPageRow[];
  modules: Array<{ name: string; enabled: boolean }>;
  operations: PublicOperationDef[];
  counts: {
    totalPages: number;
    enabledPages: number;
    hiddenPages: number;
    shortcuts: number;
    totalModules: number;
    enabledModules: number;
    operations: number;
  };
}

export interface AppendixJobRow {
  id: string;
  title: string;
  executor: ScheduledJob["executor"];
  cadence: string;
  schedule: string | null;
  state: ScheduledJob["state"];
  enabled: boolean;
  source: string | null;
  category: string | null;
  lastRun: string | null;
  lastResult: "ok" | "error" | null;
  consecutiveFailures: number;
  nextRun: string | null;
  scheduleError: string | null;
}

export interface AppendixDayScheduleRow {
  id: string;
  name: string;
  title: string;
  executor: ScheduledJob["executor"];
  cadence: string;
  schedule: string;
  minutes: number[];
  runsPerDay: number;
  dense: boolean;
  status: "ok" | "warn" | "bad" | "paused";
}

export interface AppendixJobs {
  letter: "B";
  title: string;
  jobs: AppendixJobRow[];
  daySchedule: AppendixDayScheduleRow[];
  counts: {
    totalJobs: number;
    activeJobs: number;
    scheduledOnDayLine: number;
    failingJobs: number;
  };
}

export interface AppendixToolRow {
  name: string;
  file: string;
  description: string;
}

export interface AppendixMakeTargetRow {
  target: string;
  description: string;
}

export interface AppendixTools {
  letter: "C";
  title: string;
  tools: AppendixToolRow[];
  makeTargets: AppendixMakeTargetRow[];
  counts: {
    tools: number;
    makeTargets: number;
  };
}

export interface AppendixSkillRow {
  name: string;
  description: string;
}

export interface AppendixHookRow {
  name: string;
  file: string;
  description: string;
}

export interface AppendixExtensions {
  letter: "D";
  title: string;
  mcpTools: PublicMcpToolDef[];
  remoteMcpAllowlist: string[];
  skills: AppendixSkillRow[];
  hooks: AppendixHookRow[];
  counts: {
    mcpTools: number;
    remoteMcpAllowlist: number;
    skills: number;
    hooks: number;
  };
}

export interface DocsPortalAppendices {
  surfaces: AppendixSurfaces;
  jobs: AppendixJobs;
  tools: AppendixTools;
  extensions: AppendixExtensions;
}

export interface DocsPortalLiveCounts {
  parts: number;
  chapters: number;
  freshChapters: number;
  driftedChapters: number;
  missingSourceChapters: number;
  glossaryTerms: number;
  pages: number;
  enabledPages: number;
  modules: number;
  enabledModules: number;
  operations: number;
  mcpTools: number;
  scheduledJobs: number;
  cliTools: number;
  makeTargets: number;
  skills: number;
  hooks: number;
  bySection: Record<string, number>;
}

export interface DocsUpdateProgressItem {
  id: number;
  publicId: string;
  status: WishStatus;
  createdAt: string;
  updatedAt: string;
  href: string;
  step: number;
  stepLabel: string;
}

export interface DocsUpdateHistoryItem {
  id: number;
  publicId: string;
  status: WishStatus;
  createdAt: string;
  closedAt: string | null;
  href: string;
}

export interface DocsPortalUpdateStatus {
  openWish: DocsUpdateProgressItem | null;
  history: DocsUpdateHistoryItem[];
}

export interface DocsPortalPayload {
  generatedAt: string;
  manifest: PortalManifest;
  chapters: PortalChapter[];
  glossary: PortalGlossary;
  drift: PortalDriftReport;
  appendices: DocsPortalAppendices;
  liveCounts: DocsPortalLiveCounts;
  updateStatus: DocsPortalUpdateStatus;
  pdfAvailable: boolean;
}

export interface RequestDocumentationUpdateResult {
  created: boolean;
  idempotent: boolean;
  wish: {
    id: number;
    publicId: string;
    status: WishStatus;
    purpose: "documentation";
    placeKey: string;
    link: string;
    createdAt: string;
    updatedAt: string;
    href: string;
  };
  drift: {
    totalChapters: number;
    freshChapters: number;
    driftedChapters: number;
    missingSourceChapters: number;
    summaryText: string;
  };
}

const moduleState: {
  running: boolean;
  startedAt: Date | null;
  opts: DocsPortalModuleOptions;
} = {
  running: false,
  startedAt: null,
  opts: {},
};

export function configureDocsPortalModule(opts: DocsPortalModuleOptions): void {
  moduleState.opts = { ...opts };
}

export function start(opts?: DocsPortalModuleOptions): void {
  if (opts) configureDocsPortalModule(opts);
  moduleState.running = true;
  moduleState.startedAt = new Date();
}

export function stop(): void {
  moduleState.running = false;
  moduleState.opts = {};
}

export function health(): { status: string; details: Record<string, unknown> } {
  return {
    status: moduleState.running ? "healthy" : "stopped",
    details: {
      module: MODULE_NAME,
      uptime: moduleState.startedAt
        ? Math.floor((Date.now() - moduleState.startedAt.getTime()) / 1000)
        : 0,
    },
  };
}

function resolveOpts(override?: DocsPortalModuleOptions): DocsPortalModuleOptions {
  if (!override) return moduleState.opts;
  return { ...moduleState.opts, ...override };
}

function sanitizeAppendixText(raw: string, maxLen = 180): string {
  let clean = raw;
  for (const pattern of SECRET_SCRUB_PATTERNS) {
    clean = clean.replace(pattern, "[REDACTED]");
  }
  clean = clean
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length > maxLen) {
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }
  return clean;
}

function isInsideDir(realTarget: string, realBase: string): boolean {
  return realTarget === realBase || realTarget.startsWith(realBase + sep);
}

function resolveDaemonDir(opts: DocsPortalModuleOptions, lifeosDir: string): string {
  if (opts.daemonDir) return resolve(opts.daemonDir);
  const envDir = opts.env?.LIFEOS_PULSE_DIR ?? process.env.LIFEOS_PULSE_DIR;
  if (envDir && existsSync(join(envDir, "PULSE.toml"))) return resolve(envDir);
  const repoPulse = join(lifeosDir, "PULSE");
  if (existsSync(join(repoPulse, "PULSE.toml"))) return repoPulse;
  return DEFAULT_PULSE_DIR;
}

function resolveEnabledModules(
  opts: DocsPortalModuleOptions,
  daemonDir: string,
): Record<string, boolean> {
  if (opts.enabledModules) {
    return { ...MODULE_DEFAULTS, ...opts.enabledModules };
  }

  let systemParsed: Record<string, unknown> = {};
  const systemPath = join(daemonDir, "PULSE.toml");
  if (existsSync(systemPath)) {
    try {
      systemParsed = parseConfigToml(readFileSync(systemPath, "utf8"));
    } catch {
      systemParsed = {};
    }
  }

  let userParsed: Record<string, unknown> | undefined;
  const userPath = opts.userTomlPath ?? USER_CRON_PATH;
  if (existsSync(userPath)) {
    try {
      userParsed = parseConfigToml(readFileSync(userPath, "utf8"));
    } catch {
      userParsed = undefined;
    }
  }

  return resolveModules(systemParsed, userParsed);
}

// ── Vedlegg A: Sider, moduler, goKey & API-ruter ──

export function buildAppendixSurfaces(
  enabledModules: Record<string, boolean>,
): AppendixSurfaces {
  const isEnabled = (mod?: string): boolean => {
    if (!mod) return true;
    return enabledModules[mod] !== false;
  };

  const pages: AppendixPageRow[] = [];
  for (const entry of NAV_ENTRIES) {
    pages.push({
      href: entry.href,
      label: entry.label,
      section: entry.section,
      subgroup: entry.subgroup ?? null,
      module: entry.module ?? null,
      enabled: isEnabled(entry.module),
      goKey: entry.goKey ?? null,
      searchArea: entry.searchArea,
      observerScope: entry.observerScope,
      hidden: false,
    });
  }

  for (const route of HIDDEN_ROUTES) {
    pages.push({
      href: route.href,
      label: route.label,
      section: "hidden",
      subgroup: null,
      module: route.module ?? null,
      enabled: isEnabled(route.module),
      goKey: null,
      searchArea: route.searchArea,
      observerScope: route.observerScope,
      hidden: true,
    });
  }

  const modules = Object.entries(enabledModules)
    .map(([name, enabled]) => ({ name, enabled: Boolean(enabled) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const operations = listOperations(enabledModules);

  return {
    letter: "A",
    title: "Vedlegg A: Sider, moduler, snarveier og API-ruter",
    pages,
    modules,
    operations,
    counts: {
      totalPages: pages.length,
      enabledPages: pages.filter((p) => p.enabled).length,
      hiddenPages: pages.filter((p) => p.hidden).length,
      shortcuts: pages.filter((p) => p.goKey !== null && p.enabled).length,
      totalModules: modules.length,
      enabledModules: modules.filter((m) => m.enabled).length,
      operations: operations.length,
    },
  };
}

// ── Vedlegg B: Planlagte jobber & 24-timers døgnlinje ──

export async function buildAppendixJobs(
  opts: DocsPortalModuleOptions,
  daemonDir: string,
): Promise<AppendixJobs> {
  const statePath = opts.stateJsonPath ?? join(daemonDir, "state", "state.json");
  const daemonState: DaemonState = await readState(statePath);

  const pulse = await pulseCronJobs(daemonDir, {
    userPath: opts.userTomlPath ?? USER_CRON_PATH,
    statePath,
  });
  const systemd = systemdUserJobs(opts.systemdOpts);
  const includeExternal = opts.includeExternalExecutors ?? opts.daemonDir === undefined;
  const local = includeExternal ? localJobs() : [];
  const arbol = includeExternal ? arbolJobs() : [];
  const hermes = includeExternal ? hermesJobs() : [];

  const combined: ScheduledJob[] = [...pulse, ...systemd, ...local, ...arbol, ...hermes];
  const rows: AppendixJobRow[] = [];
  const daySchedule: AppendixDayScheduleRow[] = [];

  for (const job of combined) {
    const js = job.executor === "pulse" ? daemonState.jobs[job.id] : undefined;
    const lastResult = js?.lastResult ?? null;
    const consecutiveFailures =
      typeof js?.consecutiveFailures === "number" ? js.consecutiveFailures : 0;
    const enabled = job.enabled !== false && job.state !== "installed";

    rows.push({
      id: sanitizeAppendixText(job.id, 100),
      title: sanitizeAppendixText(job.title, 120),
      executor: job.executor,
      cadence: sanitizeAppendixText(job.cadence, 80),
      schedule: job.schedule ? sanitizeAppendixText(job.schedule, 80) : null,
      state: job.state,
      enabled,
      source: job.source ?? null,
      category: job.category ? sanitizeAppendixText(job.category, 40) : null,
      lastRun: job.lastRun ?? (js?.lastRun ? new Date(js.lastRun).toISOString() : null),
      lastResult,
      consecutiveFailures,
      nextRun: job.nextRun ?? null,
      scheduleError: job.scheduleError ? sanitizeAppendixText(job.scheduleError, 120) : null,
    });

    if (job.schedule && !job.scheduleError) {
      const minutes = computeDayScheduleMinutes(job.schedule);
      if (minutes.length > 0) {
        let status: AppendixDayScheduleRow["status"] = "ok";
        if (!enabled) {
          status = "paused";
        } else if (lastResult === "error" && consecutiveFailures >= 2) {
          status = "bad";
        } else if (lastResult === "error" || consecutiveFailures > 0) {
          status = "warn";
        }

        daySchedule.push({
          id: sanitizeAppendixText(job.id, 100),
          name: sanitizeAppendixText(job.title, 120),
          title: sanitizeAppendixText(job.title, 120),
          executor: job.executor,
          cadence: sanitizeAppendixText(job.cadence, 80),
          schedule: sanitizeAppendixText(job.schedule, 80),
          minutes,
          runsPerDay: minutes.length,
          dense: minutes.length > 48,
          status,
        });
      }
    }
  }

  return {
    letter: "B",
    title: "Vedlegg B: Planlagte jobber og 24-timers døgnlinje",
    jobs: rows,
    daySchedule,
    counts: {
      totalJobs: rows.length,
      activeJobs: rows.filter((j) => j.enabled).length,
      scheduledOnDayLine: daySchedule.length,
      failingJobs: rows.filter((j) => j.lastResult === "error" || j.consecutiveFailures > 0).length,
    },
  };
}

// ── Vedlegg C: CLI-verktøy (LIFEOS/TOOLS/*.ts) & Makefile-mål ──

function extractHeaderDescription(content: string): string {
  const lines = content.split(/\r?\n/).slice(0, 45);
  let inBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#!")) continue;

    if (line.startsWith("/**") || line.startsWith("/*")) {
      inBlock = true;
      const inline = line
        .replace(/^\/\*+/, "")
        .replace(/\*+\/$/, "")
        .trim();
      if (line.includes("*/")) inBlock = false;
      if (inline && !/^[=\-*_~]+$/.test(inline)) {
        return sanitizeAppendixText(inline, 180);
      }
      continue;
    }

    if (inBlock) {
      if (line.endsWith("*/")) {
        inBlock = false;
      }
      const cleaned = line
        .replace(/^\*+\/?/, "")
        .replace(/\*+\/$/, "")
        .trim();
      if (cleaned && !/^[=\-*_~]+$/.test(cleaned) && !cleaned.startsWith("@")) {
        return sanitizeAppendixText(cleaned, 180);
      }
      continue;
    }

    if (line.startsWith("//")) {
      const cleaned = line.replace(/^\/\/+\s*/, "").trim();
      if (cleaned && !/^[=\-*_~]+$/.test(cleaned)) {
        return sanitizeAppendixText(cleaned, 180);
      }
      continue;
    }

    // Stop at first real code line
    break;
  }

  return "CLI-verktøy i LifeOS.";
}

function parseMakefileTargets(makefilePath: string): AppendixMakeTargetRow[] {
  if (!existsSync(makefilePath)) return [];
  let raw: string;
  try {
    raw = readFileSync(makefilePath, "utf8");
  } catch {
    return [];
  }

  const lines = raw.split(/\r?\n/);
  const targets: AppendixMakeTargetRow[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:(?!=)(.*)$/);
    if (!match) continue;
    const target = match[1]!;
    if (seen.has(target)) continue;
    seen.add(target);

    const rest = match[2] ?? "";
    let desc = "";

    const inlineComment = rest.match(/##?\s*(.+)$/);
    if (inlineComment) {
      desc = inlineComment[1]!.trim();
    } else if (i > 0 && lines[i - 1]!.trim().startsWith("#")) {
      desc = lines[i - 1]!.trim().replace(/^#+\s*/, "");
    } else {
      const nextLine = lines[i + 1]?.trim() ?? "";
      if (nextLine.startsWith("@") || nextLine.startsWith("$") || nextLine.startsWith("bun")) {
        desc = nextLine.replace(/^@/, "");
      }
    }

    targets.push({
      target,
      description: sanitizeAppendixText(desc || `Makefile-mål ${target}`, 160),
    });
  }

  return targets;
}

export function buildAppendixTools(
  opts: DocsPortalModuleOptions,
  rootDir: string,
  lifeosDir: string,
): AppendixTools {
  const toolsDir = opts.toolsDir ? resolve(opts.toolsDir) : join(lifeosDir, "TOOLS");
  const tools: AppendixToolRow[] = [];

  if (existsSync(toolsDir)) {
    const realToolsDir = realpathSync(toolsDir);
    let entries: Dirent[];
    try {
      entries = readdirSync(toolsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const tsFiles = entries
      .filter(
        (e: Dirent) =>
          (e.isFile() || e.isSymbolicLink()) &&
          e.name.endsWith(".ts") &&
          !e.name.endsWith(".test.ts") &&
          !e.name.endsWith(".d.ts"),
      )
      .sort((a: Dirent, b: Dirent) => a.name.localeCompare(b.name));

    for (const entry of tsFiles) {
      const abs = join(toolsDir, entry.name);
      try {
        const real = realpathSync(abs);
        if (!isInsideDir(real, realToolsDir)) continue;
        if (!lstatSync(real).isFile()) continue;
        const content = readFileSync(real, "utf8");
        tools.push({
          name: entry.name.slice(0, -".ts".length),
          file: `TOOLS/${entry.name}`,
          description: extractHeaderDescription(content),
        });
      } catch {
        continue;
      }
    }
  }

  const makefilePath = opts.makefilePath
    ? resolve(opts.makefilePath)
    : join(rootDir, "Makefile");
  const makeTargets = parseMakefileTargets(makefilePath);

  return {
    letter: "C",
    title: "Vedlegg C: CLI-verktøy og Makefile-mål",
    tools,
    makeTargets,
    counts: {
      tools: tools.length,
      makeTargets: makeTargets.length,
    },
  };
}

// ── Vedlegg D: MCP-servere, skills & hooks ──

/**
 * Extract ONLY safe hostnames or clean MCP server identifiers from
 * `LIFEOS_REMOTE_MCP_ALLOWLIST` (never credentials, URL paths, or query params).
 */
export function parseSafeRemoteMcpAllowlist(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const out = new Set<string>();

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    // If URL-like, extract hostname only (strips userinfo, port, path, query, fragment).
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        const host = parsed.hostname.toLowerCase();
        if (host && /^[a-z0-9.-]+$/.test(host)) {
          out.add(host);
        }
      } catch {
        // Ignore malformed URLs
      }
      continue;
    }

    // Reject anything with credentials/secrets/slashes/query delimiters
    const beforeSlash = trimmed.split(/[/?#]/, 1)[0] ?? "";
    const withoutCreds = beforeSlash.includes("@")
      ? beforeSlash.slice(beforeSlash.lastIndexOf("@") + 1)
      : beforeSlash;
    const withoutPort = withoutCreds.replace(/:\d+$/, "").trim();

    if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(withoutPort)) {
      out.add(withoutPort);
    }
  }

  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

function parseSkillSummary(skillFile: string, fallbackName: string): AppendixSkillRow {
  let raw = "";
  try {
    raw = readFileSync(skillFile, "utf8");
  } catch {
    return { name: fallbackName, description: "Installert skill." };
  }

  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = "";

  if (fmMatch) {
    for (const line of fmMatch[1]!.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = sanitizeAppendixText(val, 80);
      if (key === "description" && val) description = sanitizeAppendixText(val, 180);
    }
  }

  if (!description) {
    const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const firstPara = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    description = sanitizeAppendixText(firstPara ?? "Installert skill.", 180);
  }

  return { name, description };
}

export function buildAppendixExtensions(
  opts: DocsPortalModuleOptions,
  enabledModules: Record<string, boolean>,
): AppendixExtensions {
  const mcpTools = listMcpTools(enabledModules);
  const env = opts.env ?? process.env;
  const rawAllowlist =
    opts.remoteMcpAllowlist !== undefined
      ? opts.remoteMcpAllowlist
      : env.LIFEOS_REMOTE_MCP_ALLOWLIST;
  const remoteMcpAllowlist = parseSafeRemoteMcpAllowlist(rawAllowlist);

  const skillsDir = opts.skillsDir ? resolve(opts.skillsDir) : DEFAULT_SKILLS_DIR;
  const skills: AppendixSkillRow[] = [];
  if (existsSync(skillsDir)) {
    const realSkillsDir = realpathSync(skillsDir);
    let entries: Dirent[];
    try {
      entries = readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries.sort((a: Dirent, b: Dirent) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      const candidate = join(skillsDir, entry.name);
      try {
        const real = realpathSync(candidate);
        if (!isInsideDir(real, realSkillsDir)) continue;
        if (!lstatSync(real).isDirectory()) continue;
        const skillMd = existsSync(join(real, "SKILL.md"))
          ? join(real, "SKILL.md")
          : existsSync(join(real, "README.md"))
            ? join(real, "README.md")
            : null;
        if (skillMd) {
          skills.push(parseSkillSummary(skillMd, entry.name));
        } else {
          skills.push({ name: sanitizeAppendixText(entry.name, 80), description: "Installert skill." });
        }
      } catch {
        continue;
      }
    }
  }

  const hooksDir = opts.hooksDir ? resolve(opts.hooksDir) : DEFAULT_HOOKS_DIR;
  const hooks: AppendixHookRow[] = [];
  if (existsSync(hooksDir)) {
    const realHooksDir = realpathSync(hooksDir);
    let entries: Dirent[];
    try {
      entries = readdirSync(hooksDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries.sort((a: Dirent, b: Dirent) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
      if (!/\.(?:ts|js|sh)$/.test(entry.name) || entry.name.includes(".test.")) continue;
      const candidate = join(hooksDir, entry.name);
      try {
        const real = realpathSync(candidate);
        if (!isInsideDir(real, realHooksDir)) continue;
        if (!lstatSync(real).isFile()) continue;
        const content = readFileSync(real, "utf8");
        hooks.push({
          name: basename(entry.name).replace(/\.(?:hook\.)?(?:ts|js|sh)$/, ""),
          file: entry.name,
          description: extractHeaderDescription(content),
        });
      } catch {
        continue;
      }
    }
  }

  return {
    letter: "D",
    title: "Vedlegg D: MCP-verktøy, eksterne servere, skills og hooks",
    mcpTools,
    remoteMcpAllowlist,
    skills,
    hooks,
    counts: {
      mcpTools: mcpTools.length,
      remoteMcpAllowlist: remoteMcpAllowlist.length,
      skills: skills.length,
      hooks: hooks.length,
    },
  };
}

export async function buildAllAppendices(
  opts: DocsPortalModuleOptions = {},
): Promise<{ appendices: DocsPortalAppendices; enabledModules: Record<string, boolean> }> {
  const paths = resolvePortalPaths(opts.rootDir);
  const daemonDir = resolveDaemonDir(opts, paths.lifeosDir);
  const enabledModules = resolveEnabledModules(opts, daemonDir);

  const surfaces = buildAppendixSurfaces(enabledModules);
  const jobs = await buildAppendixJobs(opts, daemonDir);
  const tools = buildAppendixTools(opts, paths.rootDir, paths.lifeosDir);
  const extensions = buildAppendixExtensions(opts, enabledModules);

  return {
    appendices: { surfaces, jobs, tools, extensions },
    enabledModules,
  };
}

// ── Documentation update tracking & idempotent request (F-111) ──

function mapDocWishStep(status: WishStatus, agentApproved: boolean): { step: number; stepLabel: string } {
  switch (status) {
    case "new":
      return agentApproved
        ? { step: 2, stepLabel: "Godkjent for kodeagent" }
        : { step: 1, stepLabel: "Bestilt" };
    case "in_progress":
      return { step: 3, stepLabel: "Under oppdatering" };
    case "needs_answer":
      return { step: 2, stepLabel: "Trenger avklaring" };
    case "done":
      return { step: 4, stepLabel: "Ferdig og stemplet" };
    case "declined":
      return { step: 4, stepLabel: "Avslått" };
  }
}

export function readDocumentationUpdateStatus(
  opts: DocsPortalModuleOptions,
  hideForObserver = false,
): DocsPortalUpdateStatus {
  if (hideForObserver) {
    return { openWish: null, history: [] };
  }
  try {
    return withWishesDb({ stateDir: opts.stateDir, keyRing: opts.keyRing }, (db) => {
      const openRow = db
        .query(
          `SELECT id, public_id, status, agent_approved, created_at, updated_at
           FROM wishes
           WHERE purpose = 'documentation'
             AND status IN ('new', 'needs_answer', 'in_progress')
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get() as {
        id: number;
        public_id: string;
        status: WishStatus;
        agent_approved: number;
        created_at: string;
        updated_at: string;
      } | null;

      const histRows = db
        .query(
          `SELECT id, public_id, status, created_at, closed_at
           FROM wishes
           WHERE purpose = 'documentation'
           ORDER BY id DESC
           LIMIT 6`,
        )
        .all() as Array<{
        id: number;
        public_id: string;
        status: WishStatus;
        created_at: string;
        closed_at: string | null;
      }>;

      const openWish = openRow
        ? {
            id: openRow.id,
            publicId: openRow.public_id,
            status: openRow.status,
            createdAt: openRow.created_at,
            updatedAt: openRow.updated_at,
            href: `/wishes?id=${openRow.id}`,
            ...mapDocWishStep(openRow.status, openRow.agent_approved === 1),
          }
        : null;

      const history: DocsUpdateHistoryItem[] = histRows.map((row) => ({
        id: row.id,
        publicId: row.public_id,
        status: row.status,
        createdAt: row.created_at,
        closedAt: row.closed_at,
        href: `/wishes?id=${row.id}`,
      }));

      return { openWish, history };
    });
  } catch {
    return { openWish: null, history: [] };
  }
}

/**
 * Idempotently request a documentation portal update: returns the existing open
 * wish with `purpose = "documentation"` if one is already open, otherwise creates
 * a single new encrypted documentation wish atomically inside `BEGIN IMMEDIATE`.
 */
export function requestDocumentationUpdate(
  actorId: string,
  opts: DocsPortalModuleOptions = {},
): RequestDocumentationUpdateResult {
  const drift = evaluatePortalDrift(opts.rootDir);
  const driftSummary = {
    totalChapters: drift.totalChapters,
    freshChapters: drift.freshChapters,
    driftedChapters: drift.driftedChapters,
    missingSourceChapters: drift.missingSourceChapters,
    summaryText: drift.summaryText,
  };

  const staleChapters = drift.chapters.filter((ch) => ch.status !== "fresh");
  const descriptionLines = [
    "Oppdater kapitlene i dokumentasjonsportalen så de stemmer med koden, og kjør `bun LifeOS/install/LIFEOS/TOOLS/DocsPortal.ts stamp` etter verifisering.",
    `Status ved bestilling: ${drift.summaryText}.`,
    drift.commit ? `Sist stemplet mot commit ${drift.commit.slice(0, 12)}.` : "Portalen er ikke stemplet ennå.",
    staleChapters.length > 0
      ? `Kapitler med avvik (${staleChapters.length}): ${staleChapters.map((c) => `${c.number} ${c.title} (${c.id})`).join(", ")}.`
      : "Alle kapitler stemmer med koden; verifiser innhold og vedlegg ved neste gjennomgang.",
  ];

  const txResult = withWishesDb({ stateDir: opts.stateDir, keyRing: opts.keyRing }, (db, ring) => {
    return withImmediateTransaction(db, () => {
      const existing = db
        .query(
          `SELECT * FROM wishes
           WHERE purpose = 'documentation'
             AND status IN ('new', 'needs_answer', 'in_progress')
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get() as Record<string, unknown> | null;

      if (existing) {
        const decrypted = decryptWishRow(
          existing as unknown as Parameters<typeof decryptWishRow>[0],
          ring,
          {
            includeOwnerNote: false,
          },
        );
        return { created: false, wish: decrypted };
      }

      const now = new Date().toISOString();
      const tempPublicId = `pending-${randomBytes(8).toString("hex")}`;
      const insertRes = db
        .query(
          `INSERT INTO wishes (
             public_id, kind, importance, place_key,
             link_enc, title_enc, description_enc,
             status, purpose, reporter, agent_approved,
             created_at, updated_at, closed_at
           ) VALUES (?, 'dokumentasjon', 'normal', 'docs', ?, ?, ?, 'new', 'documentation', ?, 0, ?, ?, NULL)`,
        )
        .run(
          tempPublicId,
          encryptText("/docs", ring),
          encryptText("Oppdater dokumentasjonsportalen", ring),
          encryptText(descriptionLines.join("\n\n"), ring),
          actorId,
          now,
          now,
        );

      const id = Number(insertRes.lastInsertRowid);
      const publicId = `W-${String(id).padStart(3, "0")}`;
      db.query("UPDATE wishes SET public_id = ? WHERE id = ?").run(publicId, id);
      insertWishEventTx(db, id, "created", actorId, null, "new", now);

      const createdRow = db.query("SELECT * FROM wishes WHERE id = ?").get(id);
      const decrypted = decryptWishRow(createdRow as Parameters<typeof decryptWishRow>[0], ring, {
        includeOwnerNote: false,
      });
      return { created: true, wish: decrypted };
    });
  });

  if (txResult.created) {
    logOpsEvent({
      eventType: "docs.update_requested",
      category: "docs",
      severity: "info",
      actor: actorId,
      route: "/api/docs/request-update",
      detail: {
        wishId: txResult.wish.id,
        publicId: txResult.wish.publicId,
        driftedChapters: drift.driftedChapters,
        missingSourceChapters: drift.missingSourceChapters,
      },
      stateDir: opts.stateDir,
    });

    // Bell notification only (purpose === "documentation" NEVER sends email).
    emitNotificationSafe(
      {
        category: "wish_created",
        title: "Dokumentasjonsoppdatering bestilt",
        body: `Oppgave #${txResult.wish.publicId} er registrert for dokumentasjonsportalen.`,
        href: `/wishes?id=${txResult.wish.id}`,
        severity: "info",
        source: "wishes:documentation",
        actor: actorId,
      },
      { stateDir: opts.stateDir },
    );
  }

  return {
    created: txResult.created,
    idempotent: !txResult.created,
    wish: {
      id: txResult.wish.id,
      publicId: txResult.wish.publicId,
      status: txResult.wish.status,
      purpose: "documentation",
      placeKey: txResult.wish.placeKey,
      link: txResult.wish.link,
      createdAt: txResult.wish.createdAt,
      updatedAt: txResult.wish.updatedAt,
      href: `/wishes?id=${txResult.wish.id}`,
    },
    drift: driftSummary,
  };
}

// ── Full Portal Payload & Print HTML ──

export async function buildDocsPortalPayload(
  opts: DocsPortalModuleOptions = {},
  context?: { observer?: boolean },
): Promise<DocsPortalPayload> {
  const data = loadPortalData(opts.rootDir);
  const drift = evaluatePortalDrift(opts.rootDir);
  const { appendices, enabledModules } = await buildAllAppendices(opts);

  const bySection: Record<string, number> = {};
  for (const page of appendices.surfaces.pages) {
    if (!page.enabled || page.hidden) continue;
    bySection[page.section] = (bySection[page.section] ?? 0) + 1;
  }

  const liveCounts: DocsPortalLiveCounts = {
    parts: data.manifest.parts.length,
    chapters: data.chapters.length,
    freshChapters: drift.freshChapters,
    driftedChapters: drift.driftedChapters,
    missingSourceChapters: drift.missingSourceChapters,
    glossaryTerms: data.glossary.entries.length,
    pages: appendices.surfaces.counts.totalPages,
    enabledPages: appendices.surfaces.counts.enabledPages,
    modules: appendices.surfaces.counts.totalModules,
    enabledModules: appendices.surfaces.counts.enabledModules,
    operations: appendices.surfaces.counts.operations,
    mcpTools: appendices.extensions.counts.mcpTools,
    scheduledJobs: appendices.jobs.counts.totalJobs,
    cliTools: appendices.tools.counts.tools,
    makeTargets: appendices.tools.counts.makeTargets,
    skills: appendices.extensions.counts.skills,
    hooks: appendices.extensions.counts.hooks,
    bySection,
  };

  const pdfModuleEnabled = enabledModules.export_pdf === true;
  const pdfAvailable =
    pdfModuleEnabled &&
    (Boolean(opts.pdfOptions?.runner) ||
      isPdfRendererAvailable({
        enabled: pdfModuleEnabled,
        chromiumBin: opts.pdfOptions?.chromiumBin,
        env: opts.pdfOptions?.env ?? opts.env,
      }));

  const updateStatus = readDocumentationUpdateStatus(opts, Boolean(context?.observer));

  return {
    generatedAt: new Date().toISOString(),
    manifest: data.manifest,
    chapters: data.chapters,
    glossary: data.glossary,
    drift,
    appendices,
    liveCounts,
    updateStatus,
    pdfAvailable,
  };
}

function buildPortalPrintHtml(payload: DocsPortalPayload): string {
  const tocItems = payload.chapters
    .map(
      (ch) =>
        `<li><span class="mono">${escapeHtml(ch.number)}</span> ${escapeHtml(ch.title)}</li>`,
    )
    .join("\n");

  const chapterBlocks = payload.chapters
    .map((ch) => {
      const sections = ch.sections
        .map(
          (s) =>
            `<div class="sec"><h3>${escapeHtml(s.heading)}</h3><p>${escapeHtml(s.body)}</p></div>`,
        )
        .join("\n");
      const rules = ch.rules
        .map(
          (r) =>
            `<li><span class="rule-title">${escapeHtml(r.title)}:</span> ${escapeHtml(r.detail)}</li>`,
        )
        .join("\n");
      const codeRows = ch.code
        .map(
          (c) =>
            `<tr><td>${escapeHtml(c.label)}</td><td class="mono">${escapeHtml(c.path)}</td><td>${escapeHtml(c.note)}</td></tr>`,
        )
        .join("\n");

      return `<section class="print-sheet">
  <p class="mono">Kapittel ${escapeHtml(ch.number)}</p>
  <h2>${escapeHtml(ch.title)}</h2>
  <p class="lead">${escapeHtml(ch.summary)}</p>
  ${sections}
  <h3>Regler</h3>
  <ul>${rules}</ul>
  <h3>I koden</h3>
  <table><thead><tr><th>Komponent</th><th>Fil</th><th>Rolle</th></tr></thead><tbody>${codeRows}</tbody></table>
</section>`;
    })
    .join("\n");

  const glossaryRows = payload.glossary.entries
    .map(
      (g) =>
        `<tr><td class="mono">${escapeHtml(g.term)}</td><td>${escapeHtml(g.definition)}</td></tr>`,
    )
    .join("\n");

  const jobsRows = payload.appendices.jobs.jobs
    .map(
      (j) =>
        `<tr><td class="mono">${escapeHtml(j.id)}</td><td>${escapeHtml(j.executor)}</td><td class="mono">${escapeHtml(j.schedule ?? j.cadence)}</td><td>${escapeHtml(j.state)}</td></tr>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="no" data-theme="paper-light">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(payload.manifest.title)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 10mm 14mm 10mm; }
    @page wide { size: A4 landscape; margin: 10mm 10mm 12mm 10mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #ffffff;
      color: #191919;
      font-family: 'Albert Sans', system-ui, sans-serif;
      font-size: 11px;
      font-weight: 400;
      line-height: 1.45;
    }
    h1 { font-family: 'Outfit', sans-serif; font-size: 24px; font-weight: 500; margin: 0 0 6px 0; }
    h2 { font-family: 'Outfit', sans-serif; font-size: 18px; font-weight: 500; margin: 4px 0 8px 0; }
    h3 { font-size: 13px; font-weight: 500; margin: 12px 0 4px 0; }
    .lead, .meta { color: #5c5c58; }
    .mono { font-family: 'Fira Code', ui-monospace, monospace; }
    .print-sheet { break-before: page; page-break-before: always; }
    .print-wide { page: wide; break-before: page; page-break-before: always; }
    .rule-title { font-weight: 500; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { border: 1px solid #d8d8d8; padding: 4px 6px; text-align: left; vertical-align: top; }
    th { font-family: 'Fira Code', ui-monospace, monospace; font-weight: 400; background: #f4f4f2; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(payload.manifest.title)}</h1>
    <p class="lead">${escapeHtml(payload.manifest.subtitle)}</p>
    <p class="meta mono">${escapeHtml(payload.drift.summaryText)} · Generert ${escapeHtml(payload.generatedAt)}${payload.drift.commit ? ` · Commit ${escapeHtml(payload.drift.commit.slice(0, 12))}` : ""}</p>
    <h3>Innholdsfortegnelse</h3>
    <ol>${tocItems}</ol>
  </header>
  ${chapterBlocks}
  <section class="print-wide">
    <h2>${escapeHtml(payload.appendices.jobs.title)}</h2>
    <table><thead><tr><th>Jobb</th><th>Kjører</th><th>Plan</th><th>Status</th></tr></thead><tbody>${jobsRows}</tbody></table>
  </section>
  <section class="print-sheet">
    <h2>Ordliste</h2>
    <table><thead><tr><th>Begrep</th><th>Forklaring</th></tr></thead><tbody>${glossaryRows}</tbody></table>
  </section>
</body>
</html>`;
}

// ── HTTP Handler ──

function isObserverRequest(req: Request): boolean {
  const raw = (req.headers.get("x-lifeos-observer") ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function jsonOk(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function handleRequest(
  req: Request,
  pathname: string,
  overrideOpts?: DocsPortalModuleOptions,
): Promise<Response | null> {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (!normalized.startsWith("/api/docs/")) {
    return null;
  }

  const opts = resolveOpts(overrideOpts);
  const method = req.method.toUpperCase();

  // GET /api/docs/portal
  if (normalized === "/api/docs/portal") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Use GET for /api/docs/portal.");
    }
    const payload = await buildDocsPortalPayload(opts, { observer: isObserverRequest(req) });
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    return jsonOk(payload);
  }

  // POST /api/docs/refresh
  if (normalized === "/api/docs/refresh") {
    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST for /api/docs/refresh.");
    }
    const payload = await buildDocsPortalPayload(opts, { observer: isObserverRequest(req) });
    logOpsEvent({
      eventType: "docs.refreshed",
      category: "docs",
      severity: "info",
      route: "/api/docs/refresh",
      detail: {
        freshChapters: payload.drift.freshChapters,
        driftedChapters: payload.drift.driftedChapters,
        missingSourceChapters: payload.drift.missingSourceChapters,
      },
      stateDir: opts.stateDir,
    });
    return jsonOk({
      refreshedAt: payload.generatedAt,
      drift: payload.drift,
      appendices: payload.appendices,
      liveCounts: payload.liveCounts,
      updateStatus: payload.updateStatus,
      pdfAvailable: payload.pdfAvailable,
    });
  }

  // POST /api/docs/request-update
  if (normalized === "/api/docs/request-update") {
    if (method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST for /api/docs/request-update.");
    }
    if (isObserverRequest(req)) {
      return errorResponse(
        403,
        "observer_mode",
        "Requesting documentation updates is disabled in Observer mode.",
      );
    }
    if (isReadOnly()) {
      return errorResponse(
        403,
        "read_only_mode",
        "Requesting documentation updates is disabled while read-only mode is active.",
      );
    }

    const actor = resolveActor(req);
    const result = requestDocumentationUpdate(actor.id, opts);
    return jsonOk(result, result.created ? 201 : 200);
  }

  // GET /api/docs/pdf
  if (normalized === "/api/docs/pdf") {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Use GET for /api/docs/pdf.");
    }
    if (isReadOnly() || isObserverRequest(req)) {
      return errorResponse(
        403,
        "read_only_mode",
        "Documentation PDF export is disabled while read-only or Observer mode is active.",
      );
    }
    const paths = resolvePortalPaths(opts.rootDir);
    const daemonDir = resolveDaemonDir(opts, paths.lifeosDir);
    const enabledModules = resolveEnabledModules(opts, daemonDir);
    const pdfModuleEnabled = enabledModules.export_pdf === true;

    const available =
      pdfModuleEnabled &&
      (Boolean(opts.pdfOptions?.runner) ||
        isPdfRendererAvailable({
          enabled: pdfModuleEnabled,
          chromiumBin: opts.pdfOptions?.chromiumBin,
          env: opts.pdfOptions?.env ?? opts.env,
        }));

    if (!available) {
      return errorResponse(
        501,
        "pdf_unavailable",
        "Server PDF export is unavailable. Enable [modules].export_pdf with local Chromium or print /docs/print in your browser.",
        { fallback: "/docs/print" },
      );
    }

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    try {
      const payload = await buildDocsPortalPayload(opts, { observer: isObserverRequest(req) });
      const html = buildPortalPrintHtml(payload);
      const rendered = await renderHtmlToPdf(html, {
        ...opts.pdfOptions,
        enabled: true,
        env: opts.pdfOptions?.env ?? opts.env,
      });

      return new Response(new Uint8Array(rendered.bytes), {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'inline; filename="lifeos-dokumentasjon.pdf"',
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        },
      });
    } catch (err) {
      if (err instanceof PdfRenderError) {
        return errorResponse(err.status, err.code, err.message, {
          ...(err.extra ?? {}),
          fallback: "/docs/print",
        });
      }
      return errorResponse(500, "pdf_render_failed", "Failed to render documentation PDF.", {
        fallback: "/docs/print",
      });
    }
  }

  return null;
}

// ── MCP Tools & Operation Catalog Registration ──

export function getDocsPortalMcpTools(opts?: DocsPortalModuleOptions): McpToolDef[] {
  return [
    {
      name: "docs_portal_status",
      module: MODULE_NAME,
      description:
        "Check live SHA-256 source drift status, stamped commit, chapter freshness counts, and PDF availability for the LifeOS Documentation Portal.",
      write: false,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: async () => {
        const merged = resolveOpts(opts);
        const payload = await buildDocsPortalPayload(merged);
        const statusSummary = {
          summaryText: payload.drift.summaryText,
          stampedAt: payload.drift.stampedAt,
          commit: payload.drift.commit,
          totalChapters: payload.drift.totalChapters,
          freshChapters: payload.drift.freshChapters,
          driftedChapters: payload.drift.driftedChapters,
          missingSourceChapters: payload.drift.missingSourceChapters,
          pdfAvailable: payload.pdfAvailable,
          liveCounts: payload.liveCounts,
          chapters: payload.drift.chapters,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(statusSummary, null, 2) }],
          structuredContent: statusSummary,
        };
      },
    },
    {
      name: "docs_portal_read",
      module: MODULE_NAME,
      description:
        "Read structured chapters, live appendices (A-D), or glossary entries from the LifeOS Documentation Portal.",
      write: false,
      inputSchema: {
        type: "object",
        properties: {
          chapterId: {
            type: "string",
            description: "Chapter id such as '01-overview' or '03-security-privacy'.",
          },
          appendix: {
            type: "string",
            enum: ["A", "B", "C", "D"],
            description: "Read a specific auto-generated live appendix (A, B, C, or D).",
          },
          term: {
            type: "string",
            description: "Look up a glossary entry by id or term name.",
          },
          includeGlossary: {
            type: "boolean",
            description: "Include the full glossary when reading the portal overview.",
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const merged = resolveOpts(opts);
        const payload = await buildDocsPortalPayload(merged);

        if (typeof args.chapterId === "string" && args.chapterId.trim()) {
          const id = args.chapterId.trim();
          const chapter = payload.chapters.find((c) => c.id === id || c.number === id);
          if (!chapter) {
            return {
              isError: true,
              content: [{ type: "text", text: `Unknown documentation chapter '${id}'.` }],
            };
          }
          const drift = payload.drift.chapters.find((d) => d.id === chapter.id) ?? null;
          const result = { chapter, drift };
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
        }

        if (typeof args.appendix === "string" && args.appendix.trim()) {
          const letter = args.appendix.trim().toUpperCase();
          const map: Record<string, unknown> = {
            A: payload.appendices.surfaces,
            B: payload.appendices.jobs,
            C: payload.appendices.tools,
            D: payload.appendices.extensions,
          };
          const selected = map[letter];
          if (!selected) {
            return {
              isError: true,
              content: [{ type: "text", text: `Unknown appendix '${letter}'. Expected A, B, C, or D.` }],
            };
          }
          return {
            content: [{ type: "text", text: JSON.stringify(selected, null, 2) }],
            structuredContent: selected,
          };
        }

        if (typeof args.term === "string" && args.term.trim()) {
          const needle = args.term.trim().toLowerCase();
          const entry = payload.glossary.entries.find(
            (e) => e.id.toLowerCase() === needle || e.term.toLowerCase() === needle,
          );
          if (!entry) {
            return {
              isError: true,
              content: [{ type: "text", text: `Glossary term '${args.term}' not found.` }],
            };
          }
          return {
            content: [{ type: "text", text: JSON.stringify(entry, null, 2) }],
            structuredContent: entry,
          };
        }

        const overview = {
          manifest: payload.manifest,
          drift: {
            summaryText: payload.drift.summaryText,
            stampedAt: payload.drift.stampedAt,
            commit: payload.drift.commit,
            totalChapters: payload.drift.totalChapters,
            freshChapters: payload.drift.freshChapters,
            driftedChapters: payload.drift.driftedChapters,
          },
          chapters: payload.chapters.map((c) => ({
            id: c.id,
            number: c.number,
            partId: c.partId,
            title: c.title,
            summary: c.summary,
            pages: c.pages,
          })),
          ...(args.includeGlossary === true ? { glossary: payload.glossary } : {}),
        };

        return {
          content: [{ type: "text", text: JSON.stringify(overview, null, 2) }],
          structuredContent: overview,
        };
      },
    },
  ];
}

export function getDocsPortalOperations(opts?: DocsPortalModuleOptions): OperationDef[] {
  return [
    {
      id: "docs.portal",
      module: MODULE_NAME,
      method: "GET",
      path: "/api/docs/portal",
      scope: "read",
      confirm: false,
      summary: "Read the Living Documentation Portal manifest, chapters, glossary, drift, and appendices A-D.",
      paramsSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => buildDocsPortalPayload(resolveOpts(opts)),
    },
    {
      id: "docs.refresh",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/docs/refresh",
      scope: "read",
      confirm: false,
      summary: "Recompute live SHA-256 chapter drift and all four appendices without modifying code.",
      paramsSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => {
        const payload = await buildDocsPortalPayload(resolveOpts(opts));
        return {
          refreshedAt: payload.generatedAt,
          drift: payload.drift,
          liveCounts: payload.liveCounts,
        };
      },
    },
    {
      id: "docs.request_update",
      module: MODULE_NAME,
      method: "POST",
      path: "/api/docs/request-update",
      scope: "write",
      confirm: false,
      summary: "Idempotently request a documentation update wish (max 1 open purpose=documentation wish).",
      paramsSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async (_params, ctx) => requestDocumentationUpdate(ctx.actor, resolveOpts(opts)),
    },
  ];
}

export { resolveDefaultPortalRoot };
