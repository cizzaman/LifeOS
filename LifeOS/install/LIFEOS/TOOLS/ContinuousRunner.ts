#!/usr/bin/env bun
/**
 * ContinuousRunner — daily continuation engine for LifeOS continuous tasks.
 *
 * Reads Markdown trackers in LIFEOS/USER/CONTINUOUS/*.md, prevents single-iteration
 * drop-off by generating and optionally executing daily continuation passes, and
 * records quick numbered answers ("1a, 2c") permanently into
 * LIFEOS/USER/PRINCIPAL/DECISIONS_MEMORY.md so questions are never asked twice.
 *
 * Each run plans every tracker: `status` other than active skips it, `cadence`
 * (daily | weekly | monthly) decides whether it is due, and a tracker with an
 * `executor:` field belongs to another system and never gets an agent. Every due
 * tracker gets its own headless agent that may write only that tracker file.
 * Independently, follow-up mode lists the branches in each active tracker's
 * `## Awaiting approval` table that exist on origin and are not merged yet.
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts status [--json]
 *   bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts prompt [--task <slug>] [--tier local-only|cloud-allowed]
 *   bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run [--task <slug>] [--execute] [--backend hybrid|local|cloud] [--auto-start-local] [--model sonnet] [--local-model <model>] [--dry-run] [--no-fetch]
 *   bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts answer <slug> "1a, 2c"
 *
 * Environment (all optional):
 *   LIFEOS_CONTINUOUS_ALLOWED_TOOLS   extra comma-separated tool rules for the agents, added unchanged
 *   LIFEOS_CONTINUOUS_TRACKER_TOOLS   JSON from tracker slug to extra rules for that tracker's agent only
 *   LIFEOS_CONTINUOUS_PROJECTS_FILE   JSON file mapping app ids to repo paths (follow-up mode, agent read access)
 *   LIFEOS_CONTINUOUS_PROJECT_ROOTS   directories (path-delimiter separated) searched for <root>/<app> repos
 *   LIFEOS_CONTINUOUS_CONCURRENCY     agents running at the same time (default 3)
 *   LIFEOS_CONTINUOUS_BUDGET_MS       wall-clock budget for all agents (default 540000, below Pulse's 600 s)
 *   LIFEOS_CONTINUOUS_MAX_UTIL_PCT    usage ceiling before cloud agents pause (default 90)
 *
 * Usage gate: before the cloud agents start, Pulse's /api/usage/limits is asked with
 * `?refresh=1`. Windows past their reset and figures older than 15 minutes are ignored; with no
 * current figure left, usage is unknown and the agents run, as when Pulse does not answer, and
 * the digest says so; a 429 from an agent still stops further launches. `run --dry-run` shows whether the agents would pause.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";

export interface QuestionOption {
  letter: string;
  text: string;
  recommended: boolean;
}

export interface OpenQuestion {
  number: number;
  question: string;
  options: QuestionOption[];
  resolved: boolean;
}

export type PrivacyTier = "local-only" | "cloud-redacted" | "cloud-allowed";
export type BackendMode = "hybrid" | "local" | "cloud";

export interface AwaitingApprovalRow {
  week: string;
  app: string;
  branch: string;
  /** Short SHA recorded next to the branch, e.g. `branch` (`abc1234`). */
  recordedSha: string | null;
  finding: string;
  status: string;
}

export interface ContinuousTask {
  id: string;
  slug: string;
  filePath: string;
  title: string;
  goal: string;
  status: string;
  cadence: string;
  priority: string;
  privacyTier: PrivacyTier;
  iteration: number;
  lastRun: string;
  /** `last_run` exactly as written in the frontmatter, or null when the field is missing. */
  lastRunRecorded: string | null;
  /** System that owns the tracker (`executor:` frontmatter); such trackers never get an agent. */
  executor: string | null;
  /** Rows from the `## Awaiting approval` table, if the tracker has one. */
  awaitingApproval: AwaitingApprovalRow[];
  repos: string[];
  tasksDone: number;
  tasksOpen: number;
  openTaskItems: string[];
  experimentsCount: number;
  openQuestions: OpenQuestion[];
  nextHandoff: string[];
  updatedAt: string;
  body: string;
}

export interface PathsConfig {
  userDir: string;
  continuousDir: string;
  memoryDir: string;
  decisionsMemoryFile: string;
}

export interface RunnerState {
  rateLimitPausedUntil: string | null;
  lastUsagePct: number | null;
  pauseReason: string | null;
  updatedAt: string;
}

export interface UsageLimitCheck {
  allowed: boolean;
  maxPct: number | null;
  resetsAt: string | null;
  reason: string | null;
  /** Window behind maxPct, e.g. "Claude 5t". */
  label?: string | null;
  /** Why usage could not be judged (Pulse down, no current figures); agents run as if it were low. */
  unknown?: string | null;
  /** Figures left out: windows past their reset, data older than the age limit or undated. */
  ignored?: string[];
}

const DEFAULT_PULSE_BASE = "http://127.0.0.1:31337";
const DEFAULT_MAX_UTIL_PCT = 90;
const DEFAULT_PAUSE_MINUTES = 60;
/**
 * Usage figures older than this are not trusted. Pulse is asked to refresh first (`?refresh=1`),
 * so older data means the refresh failed; a 5-hour window can move a lot in 15 minutes.
 */
export const USAGE_MAX_AGE_MS = 15 * 60_000;
/** Covers a Pulse refresh of the usage cache (it waits up to 6 s for the OAuth endpoint). */
const USAGE_FETCH_TIMEOUT_MS = 10_000;

export function runnerStatePath(paths = resolvePaths()): string {
  return join(paths.memoryDir, "runner-state.json");
}

export function loadRunnerState(paths = resolvePaths()): RunnerState | null {
  const filePath = runnerStatePath(paths);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return {
      rateLimitPausedUntil: typeof raw.rateLimitPausedUntil === "string" ? raw.rateLimitPausedUntil : null,
      lastUsagePct: typeof raw.lastUsagePct === "number" && Number.isFinite(raw.lastUsagePct) ? raw.lastUsagePct : null,
      pauseReason: typeof raw.pauseReason === "string" ? raw.pauseReason : null,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveRunnerState(paths: PathsConfig, state: RunnerState): void {
  mkdirSync(paths.memoryDir, { recursive: true });
  writeFileSync(runnerStatePath(paths), JSON.stringify(state, null, 2) + "\n", "utf8");
}

function minutesOld(nowMs: number, thenMs: number): string {
  return `${Math.max(0, Math.round((nowMs - thenMs) / 60_000))} min old`;
}

/**
 * Highest usage figure that still describes the present. Windows whose resetsAt has passed are
 * skipped (they restarted after the figure was taken), and so are providers whose updatedAt is
 * missing or older than maxAgeMs. Each skipped figure is listed in `ignored`.
 */
export function extractMaxUsagePct(
  payload: unknown,
  opts: { nowMs?: number; maxAgeMs?: number } = {},
): {
  maxPct: number | null;
  resetsAt: string | null;
  label: string | null;
  ignored: string[];
} {
  const ignored: string[] = [];
  if (!payload || typeof payload !== "object") {
    return { maxPct: null, resetsAt: null, label: null, ignored };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? USAGE_MAX_AGE_MS;
  const obj = payload as Record<string, unknown>;
  let maxPct: number | null = null;
  let resetsAt: string | null = null;
  let label: string | null = null;

  /** Reason the figures from this source are too old to use, or null when they are current. */
  const staleReason = (updatedAt: unknown, source: string): string | null => {
    const ms = typeof updatedAt === "string" ? Date.parse(updatedAt) : Number.NaN;
    if (!Number.isFinite(ms)) return `${source}: no update time, figures not trusted`;
    if (nowMs - ms > maxAgeMs) {
      return `${source}: data from ${updatedAt} is ${minutesOld(nowMs, ms)} (limit ${Math.round(maxAgeMs / 60_000)} min)`;
    }
    return null;
  };

  const consider = (pctVal: unknown, resetVal: unknown, lbl: string) => {
    if (typeof pctVal !== "number" || !Number.isFinite(pctVal)) return;
    const reset = typeof resetVal === "string" && resetVal.trim() ? resetVal : null;
    const resetMs = reset ? Date.parse(reset) : Number.NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      ignored.push(`${lbl}: ${pctVal}% is from before the reset at ${reset}`);
      return;
    }
    if (maxPct === null || pctVal > maxPct) {
      maxPct = pctVal;
      resetsAt = reset;
      label = lbl;
    }
  };

  if (Array.isArray(obj.providers)) {
    for (const provider of obj.providers) {
      if (!provider || typeof provider !== "object") continue;
      const p = provider as Record<string, unknown>;
      const providerName = typeof p.name === "string" ? p.name : typeof p.id === "string" ? p.id : "provider";
      if (!Array.isArray(p.windows)) continue;
      const refreshError = p.refreshError && typeof p.refreshError === "object" ? (p.refreshError as Record<string, unknown>) : null;
      if (refreshError) {
        const status = typeof refreshError.status === "number" ? `HTTP ${refreshError.status}` : null;
        const why = [status, typeof refreshError.reason === "string" ? refreshError.reason : null].filter(Boolean).join(", ");
        ignored.push(`${providerName}: Pulse refresh failed at ${String(refreshError.at ?? "unknown time")}${why ? ` (${why})` : ""}`);
      }
      const stale = staleReason(p.updatedAt, providerName);
      if (stale) {
        ignored.push(stale);
        continue;
      }
      for (const win of p.windows) {
        if (!win || typeof win !== "object") continue;
        const w = win as Record<string, unknown>;
        const winLabel = typeof w.label === "string" ? w.label : "window";
        if (w.expired === true) {
          // Pulse already dropped the figure from before the reset.
          ignored.push(`${providerName} ${winLabel}: window reset at ${String(w.resetsAt ?? "an unknown time")}, no figure since`);
          continue;
        }
        consider(w.pct, w.resetsAt, `${providerName} ${winLabel}`);
      }
    }
  }

  if (obj.subscription && typeof obj.subscription === "object") {
    const stale = staleReason(obj.ts, "subscription");
    if (stale) {
      ignored.push(stale);
    } else {
      const sub = obj.subscription as Record<string, unknown>;
      consider(sub.fiveHourPct, null, "subscription 5h");
      consider(sub.sevenDayPct, null, "subscription 7d");
    }
  }

  return { maxPct, resetsAt, label, ignored };
}

export function resolveMaxUtilPct(override?: number): number {
  const raw = override ?? Number(process.env.LIFEOS_CONTINUOUS_MAX_UTIL_PCT);
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 100) {
    return raw;
  }
  return DEFAULT_MAX_UTIL_PCT;
}

/**
 * Asks Pulse for current subscription usage and decides whether cloud agents may start.
 *
 * Only figures that describe the present count: windows past their reset and data older than
 * USAGE_MAX_AGE_MS are ignored. When nothing current is left, usage is unknown and agents run,
 * exactly as when Pulse does not answer: the job runs once a day, so a pause on bad data costs
 * the whole day, while a real limit still stops further launches at the first 429 from an agent.
 */
export async function checkUsageLimits(opts?: {
  pulseBase?: string;
  maxUtilPct?: number;
  fetchFn?: typeof fetch;
  nowMs?: number;
  maxAgeMs?: number;
}): Promise<UsageLimitCheck> {
  const maxUtilPct = resolveMaxUtilPct(opts?.maxUtilPct);
  const pulseBase = (opts?.pulseBase ?? process.env.PULSE_URL ?? DEFAULT_PULSE_BASE).replace(/\/$/, "");
  const fetchFn = opts?.fetchFn ?? fetch;
  const nowMs = opts?.nowMs ?? Date.now();
  const unknown = (why: string, ignored: string[] = []): UsageLimitCheck => ({
    allowed: true,
    maxPct: null,
    resetsAt: null,
    reason: null,
    label: null,
    unknown: why,
    ignored,
  });

  try {
    const res = await fetchFn(`${pulseBase}/api/usage/limits?refresh=1`, {
      signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return unknown(`Pulse answered HTTP ${res.status} on /api/usage/limits`);
    const payload = (await res.json()) as unknown;
    const { maxPct, resetsAt, label, ignored } = extractMaxUsagePct(payload, { nowMs, maxAgeMs: opts?.maxAgeMs });
    if (maxPct === null) {
      return unknown(ignored.length > 0 ? "Pulse has no current usage figures" : "Pulse returned no usage figures", ignored);
    }
    if (maxPct >= maxUtilPct) {
      const winNote = label ? ` (${label})` : "";
      return {
        allowed: false,
        maxPct,
        resetsAt,
        reason: `Usage ${maxPct}% >= ${maxUtilPct}% threshold${winNote}`,
        label,
        unknown: null,
        ignored,
      };
    }
    return { allowed: true, maxPct, resetsAt, reason: null, label, unknown: null, ignored };
  } catch (err) {
    // Fail-soft when Pulse is unreachable or offline.
    const msg = (err instanceof Error ? err.message : String(err ?? "")).slice(0, 120);
    return unknown(`Pulse did not answer${msg ? ` (${msg})` : ""}`);
  }
}

/** Digest and CLI lines for a usage check; empty when no check ran. */
export function formatUsageCheck(check: UsageLimitCheck | null, maxUtilPct: number): string[] {
  if (!check) return [];
  const lines: string[] = [];
  if (check.unknown) {
    lines.push(
      `- **Usage unknown:** ${check.unknown}. Cloud agents run anyway, as when Pulse does not answer; the first 429 from an agent stops further launches and records a pause.`,
    );
  } else if (check.maxPct !== null) {
    lines.push(
      `- Highest current usage: ${check.maxPct}%${check.label ? ` (${check.label})` : ""}, threshold ${maxUtilPct}%.`,
    );
  }
  for (const why of check.ignored ?? []) lines.push(`- Ignored: ${why}.`);
  return lines;
}

/**
 * HTTP-style rate limits plus the subscription limit messages the Claude CLI prints when a
 * headless run stops ("You've hit your session limit · resets 1pm", "You've reached your weekly
 * limit", "Claude AI usage limit reached|…", "5-hour limit reached · resets …", "You're out of
 * usage credits"). Generic phrases such as "watch limit reached" or "Reached max turns" do not count.
 */
const RATE_LIMIT_PATTERN = new RegExp(
  [
    String.raw`\b429\b`,
    String.raw`rate[ _-]?limit`,
    "too many requests",
    "quota exceeded",
    "overloaded",
    "usage limit",
    String.raw`you(?:'|\u2019)?ve (?:hit|reached) your\b`,
    String.raw`hit your [a-z0-9 -]*limit`,
    String.raw`\b(?:\d+-hour|session|weekly|daily|opus|sonnet)[a-z ]* limit reached`,
    String.raw`out of (?:extra )?usage`,
  ].join("|"),
  "i",
);

export function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return RATE_LIMIT_PATTERN.test(msg);
}

export function resolvePaths(userDirOverride?: string): PathsConfig {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
  const userDir = userDirOverride
    ? resolve(userDirOverride)
    : process.env.LIFEOS_USER_DIR
      ? resolve(process.env.LIFEOS_USER_DIR)
      : join(home, ".claude", "LIFEOS", "USER");
  return {
    userDir,
    continuousDir: join(userDir, "CONTINUOUS"),
    memoryDir: join(userDir, "MEMORY", "CONTINUOUS"),
    decisionsMemoryFile: join(userDir, "PRINCIPAL", "DECISIONS_MEMORY.md"),
  };
}

export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    meta[kv[1].trim().toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2] };
}

function extractSection(body: string, headingPrefix: string): string {
  const lines = body.split(/\r?\n/);
  const target = headingPrefix.toLowerCase();
  let capturing = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      const heading = line.replace(/^##\s+/, "").trim().toLowerCase();
      if (capturing) break;
      if (heading.startsWith(target)) {
        capturing = true;
        continue;
      }
    } else if (capturing) {
      out.push(line);
    }
  }
  return out.join("\n").trim();
}

export function parseOpenQuestions(section: string): OpenQuestion[] {
  if (!section) return [];
  const questions: OpenQuestion[] = [];
  let current: OpenQuestion | null = null;
  for (const rawLine of section.split(/\r?\n/)) {
    const qMatch = rawLine.match(/^\s*(\d+)\.\s+(.*)$/);
    if (qMatch) {
      if (current) questions.push(current);
      const qText = qMatch[2].trim();
      const resolved = /^~~/.test(qText) || /\[decided:/i.test(qText);
      current = {
        number: Number.parseInt(qMatch[1], 10),
        question: qText.replace(/^~~|~~$/g, "").trim(),
        options: [],
        resolved,
      };
      continue;
    }
    const optMatch = rawLine.match(/^\s*[-*]\s+`?([a-z])`?[:.)]?\s*(.*)$/i);
    if (optMatch && current) {
      const letter = optMatch[1].toLowerCase();
      const text = optMatch[2].trim();
      current.options.push({
        letter,
        text,
        recommended: /\(recommended\)/i.test(text),
      });
    }
  }
  if (current) questions.push(current);
  return questions;
}

/** Split a Markdown table row on unescaped pipes outside backtick spans. */
export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const SHORT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Parse the `## Awaiting approval` table. Columns are matched by header name
 * (Week/Uke, App, Branch/Gren, Finding/Viktigste funn, Status) and fall back to
 * that order. The branch cell holds the branch in backticks, optionally followed
 * by a short SHA in parentheses: `` `feature/x` (`abc1234`) ``.
 */
export function parseAwaitingApproval(section: string): AwaitingApprovalRow[] {
  if (!section) return [];
  const lines = section
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|"));
  if (lines.length < 2) return [];
  const header = splitTableRow(lines[0]).map((h) => h.toLowerCase());
  const columns: Array<[string[], number]> = [
    [["uke", "week"], 0],
    [["app", "repo", "project", "prosjekt"], 1],
    [["gren", "branch"], 2],
    [["viktigste", "finding", "funn", "summary"], 3],
    [["status"], 4],
  ];
  const found = columns.map(([names]) => header.findIndex((h) => names.some((n) => h.startsWith(n))));
  // Unrecognised headers: fall back to the documented column order.
  const [iWeek, iApp, iBranch, iFinding, iStatus] = found.every((i) => i < 0)
    ? columns.map(([, pos]) => pos)
    : found;

  const rows: AwaitingApprovalRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitTableRow(line);
    if (cells.every((c) => /^:?-+:?$/.test(c) || c === "")) continue;
    const branchCell = cells[iBranch] ?? "";
    const spans = [...branchCell.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    const branch = spans[0] ?? branchCell.split(/\s+/)[0] ?? "";
    const recordedSha = spans.slice(1).find((s) => SHORT_SHA_RE.test(s)) ?? null;
    const app = (cells[iApp] ?? "").replace(/`/g, "").trim();
    if (!app && !branch) continue;
    rows.push({
      week: (cells[iWeek] ?? "").trim(),
      app,
      branch: branch.trim(),
      recordedSha,
      finding: (cells[iFinding] ?? "").trim(),
      status: (cells[iStatus] ?? "").trim(),
    });
  }
  return rows;
}

const SENSITIVE_TASK_RE =/\b(security|privacy|secret|audit|credential|vault|password|finance|expense|invoice|billing|support|inbox|email)\b/i;

export function resolvePrivacyTier(meta: Record<string, string>, slug: string, goal: string, repos: string[]): PrivacyTier {
  const raw = (meta.privacy_tier || meta.execution_tier || "").toLowerCase().trim();
  if (raw === "local-only" || raw === "local") return "local-only";
  if (raw === "cloud-redacted" || raw === "redacted") return "cloud-redacted";
  if (raw === "cloud-allowed" || raw === "cloud") return "cloud-allowed";
  // Default sensitive domains to cloud-redacted until stronger local GPU hardware is available.
  const haystack = `${slug} ${meta.title ?? ""} ${goal} ${repos.join(" ")}`;
  return SENSITIVE_TASK_RE.test(haystack) ? "cloud-redacted" : "cloud-allowed";
}

export function redactSecretsForCloud(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})\b/g, "[REDACTED_SECRET]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_TOKEN]")
    .replace(/((?:api[_-]?key|secret|password|passwd|refresh[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*["']?)[^\s"',}\]]{8,}/gi, "$1[REDACTED]");
}

export function assertLocalEndpointSafe(baseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid local LLM URL: ${baseUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!allowed) {
    throw new Error(
      `Security block: local LLM endpoint "${baseUrl}" must be loopback (127.0.0.1 / localhost) — refusing remote host "${host}".`,
    );
  }
}

export function assertBackendAllowed(tasks: ContinuousTask[], backend: BackendMode): void {
  if (backend !== "cloud") return;
  const blocked = tasks.filter((t) => t.privacyTier === "local-only");
  if (blocked.length > 0) {
    const names = blocked.map((t) => t.slug).join(", ");
    throw new Error(
      `Security block (fail-closed): refusing to send local-only task(s) [${names}] to centralized cloud AI lab. Use --backend local or --backend hybrid.`,
    );
  }
}

export function parseContinuousFile(filePath: string): ContinuousTask {
  const raw = readFileSync(filePath, "utf8");
  const st = statSync(filePath);
  const { meta, body } = parseFrontmatter(raw);
  const slug = basename(filePath, ".md");

  const reposRaw = (meta.repos ?? "").replace(/^\[|\]$/g, "");
  const repos = reposRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const tasksSection = extractSection(body, "Active Tasks");
  let tasksDone = 0;
  let tasksOpen = 0;
  const openTaskItems: string[] = [];
  for (const line of tasksSection.split(/\r?\n/)) {
    if (/^\s*-\s+\[[xX]\]\s+/.test(line)) {
      tasksDone++;
    } else if (/^\s*-\s+\[\s\]\s+/.test(line)) {
      tasksOpen++;
      openTaskItems.push(line.replace(/^\s*-\s+\[\s\]\s+/, "").trim());
    }
  }

  const expSection = extractSection(body, "Experiments");
  const expRows = expSection
    .split(/\r?\n/)
    .filter((l) => /^\|/.test(l.trim()) && !/^\|\s*[-:]+/.test(l.trim()));
  const experimentsCount = Math.max(0, expRows.length - 1);

  const qSection = extractSection(body, "Open Questions");
  const openQuestions = parseOpenQuestions(qSection);

  const handoffSection = extractSection(body, "Next Iteration Handoff");
  const nextHandoff = handoffSection
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*]\s+/, "").trim())
    .filter(Boolean);

  const title = meta.title || slug;
  const goal = meta.goal || "";
  const privacyTier = resolvePrivacyTier(meta, slug, goal, repos);
  const awaitingApproval = parseAwaitingApproval(extractSection(body, "Awaiting approval"));

  return {
    id: meta.id || slug,
    slug,
    filePath,
    title,
    goal,
    status: (meta.status || "active").toLowerCase(),
    cadence: (meta.cadence || "daily").toLowerCase(),
    priority: (meta.priority || "medium").toLowerCase(),
    privacyTier,
    iteration: Number.parseInt(meta.iteration || "1", 10) || 1,
    lastRun: meta.last_run || st.mtime.toISOString().slice(0, 10),
    lastRunRecorded: meta.last_run ? meta.last_run : null,
    executor: meta.executor ? meta.executor : null,
    awaitingApproval,
    repos,
    tasksDone,
    tasksOpen,
    openTaskItems,
    experimentsCount,
    openQuestions,
    nextHandoff,
    updatedAt: st.mtime.toISOString(),
    body: body.trim(),
  };
}

export function loadContinuousTasks(paths = resolvePaths()): ContinuousTask[] {
  if (!existsSync(paths.continuousDir)) return [];
  const files = readdirSync(paths.continuousDir)
    .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md" && !f.startsWith("."))
    .sort();
  return files.map((f) => parseContinuousFile(join(paths.continuousDir, f)));
}

export function buildContinuationPrompt(
  tasks: ContinuousTask[],
  paths = resolvePaths(),
  opts: { trackerPath?: string; usesGws?: boolean } = {},
): string {
  const active = tasks.filter((t) => t.status === "active");
  const decisions = existsSync(paths.decisionsMemoryFile)
    ? readFileSync(paths.decisionsMemoryFile, "utf8").trim()
    : "(No DECISIONS_MEMORY.md yet)";

  const taskBlocks = active
    .map((t) => {
      const openQ = t.openQuestions.filter((q) => !q.resolved);
      const nextItems = t.openTaskItems.slice(0, 5).map((item) => `  - [ ] ${item}`).join("\n");
      const handoff = t.nextHandoff.map((item) => `  - ${item}`).join("\n");
      return [
        `### ${t.title} (\`${t.slug}.md\`)`,
        `- **Goal:** ${t.goal}`,
        `- **Priority:** ${t.priority} | **Privacy tier:** \`${t.privacyTier}\` | **Iteration:** ${t.iteration} | **Last run:** ${t.lastRun}`,
        `- **Progress:** ${t.tasksDone} done / ${t.tasksOpen} open | **Experiments:** ${t.experimentsCount} | **Unresolved questions:** ${openQ.length}`,
        `- **Repos:** ${t.repos.join(", ") || "none"}`,
        nextItems ? `- **Top open tasks:**\n${nextItems}` : "",
        handoff ? `- **Handoff from previous iteration:**\n${handoff}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  const tracker = opts.trackerPath;
  const intro = tracker
    ? `You are continuing one of the principal's ongoing autonomous goals. Do NOT stop after a superficial check — advance concrete research or experiments, and update your tracker \`${tracker}\` before finishing.`
    : "You are continuing the principal's ongoing autonomous goals. Do NOT stop after a superficial check — advance concrete work, research, or experiments, and update the corresponding `.md` tracker file(s) under `~/.claude/LIFEOS/USER/CONTINUOUS/` before finishing.";
  const updateRule = tracker
    ? `4. **Update Only Your Tracker:** \`${tracker}\` is the only file you can write. Your first edit, before any research: set \`last_run\` to today's date (YYYY-MM-DD) and increment \`iteration\`, so a run that is cut off still counts. Then edit it in place as you go: check off completed tasks, append verified findings/experiments/results, and finish with a crisp \`## Next Iteration Handoff\`.`
    : "4. **Update the Tracker Directly:** Increment `iteration`, set `last_run` to today's date, check off completed tasks, append verified findings/experiments/results, and write a crisp `## Next Iteration Handoff` in the `.md` files under `~/.claude/LIFEOS/USER/CONTINUOUS/`.";
  const boundaryRule = tracker
    ? "5. **Read-Only Everywhere Else:** Research with file reads, read-only commands, and web sources. Writes to any other file, code changes, and git changes (commit, checkout, branch, tag, push, ...) are blocked by your permission setup, so do not attempt them. Secret files (`.env`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`) are off limits, and shell commands that mention them are denied; to search code for things like `process.env` or `.env` names, use the Grep tool instead of shell `grep` or `rg`. Record proposed code changes as tasks or handoff items in the tracker so they can go through a reviewed feature branch. Never spend money and never send emails or messages."
    : "5. **Safe Execution Boundaries:** Read-only research, live URL/log audits, and `.md` tracker updates happen autonomously; each daily agent can write only its own tracker. Route code changes via reviewed feature branches — never push directly to `main`, never spend money, never auto-send emails/messages, and never cross the workspace or machine boundaries set in the principal's own `~/.claude/LIFEOS/USER/CONFIG/OPERATIONAL_RULES.md` without explicit approval.";

  return [
    "# LifeOS Daily Continuous-Task Continuation",
    "",
    intro,
    "",
    "## Mandatory Operating Rules (Safe Autonomous Mode)",
    "1. **Deep Research First:** Back every non-trivial decision with research into how top successful operators and products solve the problem.",
    "2. **Check Decision Memory First:** Never re-ask a question already answered in `DECISIONS_MEMORY.md` below.",
    "3. **Numbered Quick-Reply Questions:** Whenever in doubt (strategy, taste, prioritization, paid vendor change), add numbered questions under `## Open Questions` with proposed best answers `a, b, c...` (recommended option first) so the principal can reply `1a, 2c`.",
    updateRule,
    boundaryRule,
    ...(opts.usesGws
      ? [
          "6. **Google Workspace CLI:** a `gws` command is denied when it contains, after a space, a word starting with delete, batchDelete, trash, untrash, emptyTrash, insert, import, modify, batchModify, patch, update, copy, clear, batchUpdate, settings or permissions, or the text `messages send`, `drafts send`, `spaces messages create`, `quickAdd`, `+send`, `+reply`, `+forward`, `+watch`, `--upload` or `--output`. This also applies inside a search query, so rephrase such searches (for example `account removal` instead of `account delete`).",
        ]
      : []),
    "",
    "## Active Continuous Trackers",
    "",
    taskBlocks || "_No active continuous tasks found._",
    "",
    "## Current Decision Memory (`DECISIONS_MEMORY.md`)",
    "",
    decisions,
  ].join("\n");
}

export function parseAnswerCodes(input: string): Array<{ number: number; letter: string }> {
  const out: Array<{ number: number; letter: string }> = [];
  const matches = input.matchAll(/(\d+)\s*([a-z])/gi);
  for (const m of matches) {
    out.push({ number: Number.parseInt(m[1], 10), letter: m[2].toLowerCase() });
  }
  return out;
}

export function recordAnswers(
  slug: string,
  codesInput: string,
  paths = resolvePaths(),
): { recorded: Array<{ number: number; letter: string; question: string; choice: string }> } {
  const filePath = join(paths.continuousDir, `${slug}.md`);
  if (!existsSync(filePath)) {
    throw new Error(`Continuous task tracker not found: ${filePath}`);
  }
  const task = parseContinuousFile(filePath);
  const pairs = parseAnswerCodes(codesInput);
  if (pairs.length === 0) {
    throw new Error(`No valid answer codes parsed from "${codesInput}". Expected format like "1a, 2c".`);
  }

  const today = new Date().toISOString().slice(0, 10);
  let trackerText = readFileSync(filePath, "utf8");
  const recorded: Array<{ number: number; letter: string; question: string; choice: string }> = [];

  const qHeadingMatch = trackerText.match(/^##\s+Open Questions[^\r\n]*$/im);
  if (!qHeadingMatch || qHeadingMatch.index === undefined) {
    throw new Error(`No "## Open Questions" section found in ${slug}.md`);
  }
  const sectionStart = qHeadingMatch.index + qHeadingMatch[0].length;
  const afterHeading = trackerText.slice(sectionStart);
  const nextHeadingMatch = afterHeading.match(/\r?\n##\s+/);
  const sectionEnd =
    nextHeadingMatch && nextHeadingMatch.index !== undefined
      ? sectionStart + nextHeadingMatch.index
      : trackerText.length;

  let qSectionText = trackerText.slice(sectionStart, sectionEnd);

  for (const { number, letter } of pairs) {
    const q = task.openQuestions.find((item) => item.number === number);
    if (!q) throw new Error(`Question ${number} not found in ${slug}.md`);
    const opt = q.options.find((o) => o.letter === letter);
    if (!opt) throw new Error(`Option '${letter}' not found for question ${number} in ${slug}.md`);

    const cleanChoice = opt.text.replace(/^\(Recommended\):\s*/i, "").trim();
    recorded.push({ number, letter, question: q.question, choice: cleanChoice });

    const lineRe = new RegExp(`^(\\s*${number}\\.\\s+)(.+)$`, "m");
    qSectionText = qSectionText.replace(lineRe, (_all, prefix: string, rest: string) => {
      const stripped = rest.replace(/^~~|~~$/g, "").replace(/\s*\[Decided:.*\]$/i, "").trim();
      return `${prefix}~~${stripped}~~ [Decided: ${letter} — ${today}]`;
    });
  }

  trackerText = `${trackerText.slice(0, sectionStart)}${qSectionText}${trackerText.slice(sectionEnd)}`;

  writeFileSync(filePath, trackerText, "utf8");

  mkdirSync(join(paths.userDir, "PRINCIPAL"), { recursive: true });
  let memText = existsSync(paths.decisionsMemoryFile)
    ? readFileSync(paths.decisionsMemoryFile, "utf8")
    : "# Decisions Memory\n\n## Decision Log\n\n| Date | Domain | Topic | Decision | Rationale / Source |\n|------|--------|-------|----------|--------------------|\n";

  const newRows = recorded
    .map((r) => {
      const safeTopic = r.question.replace(/\|/g, "/").slice(0, 140);
      const safeChoice = r.choice.replace(/\|/g, "/");
      return `| ${today} | ${task.title} | ${safeTopic} | (${r.number}${r.letter}) ${safeChoice} | Quick reply \`${r.number}${r.letter}\` on \`CONTINUOUS/${slug}.md\` |`;
    })
    .join("\n");

  const standingIdx = memText.indexOf("\n## Standing Preferences");
  if (standingIdx !== -1) {
    memText = `${memText.slice(0, standingIdx).trimEnd()}\n${newRows}\n${memText.slice(standingIdx)}`;
  } else {
    memText = `${memText.trimEnd()}\n${newRows}\n`;
  }
  writeFileSync(paths.decisionsMemoryFile, memText, "utf8");

  return { recorded };
}

/**
 * Agent permission setup.
 *
 * Each due tracker gets its own headless Claude Code session started with
 * `--restricted` (user, project and local settings files, including their hooks
 * and broad allow rules, are ignored; file tools stay inside the working
 * directories) and `--permission-mode dontAsk` (anything not pre-approved is
 * denied instead of prompting). The only write rule is `Edit(//<tracker>)`;
 * Claude Code applies `Edit` rules to Edit and Write alike and uses `//` for
 * absolute paths. Git and code stay read-only: read-only Bash commands such as
 * `git log` or `ls` are approved by Claude Code's own read-only analysis, so no
 * git, file-writing or broad `Bash(*)` rule is added here.
 */
export const AGENT_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "WebSearch", "WebFetch", "Bash"];

export const AGENT_READ_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"];

/** Built-in Bash rules: read-only status commands only. */
export const AGENT_BASH_READ_RULES = [
  "Bash(systemctl --user status*)",
  "Bash(systemctl --user is-active*)",
  "Bash(systemctl --user list-timers*)",
  "Bash(gh issue list*)",
  "Bash(gh pr list*)",
];

const GIT_CHANGE_VERBS = [
  "commit",
  "checkout",
  "switch",
  "restore",
  "reset",
  "add",
  "rm",
  "mv",
  "stash",
  "apply",
  "am",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "pull",
  "push",
  "fetch",
  "clean",
  "tag",
  "notes",
  "worktree",
  "update-ref",
  "config",
  "branch -D",
  "branch -d",
  "branch -m",
  "branch -M",
  "branch --delete",
  "branch --move",
];

const GWS_WRITE_VERBS = [
  "delete",
  "batchDelete",
  "trash",
  "untrash",
  "emptyTrash",
  "insert",
  "import",
  "modify",
  "batchModify",
  "patch",
  "update",
  "copy",
  "clear",
  "batchUpdate",
];

/**
 * Deny rules. They win over every allow rule, but they match command text only:
 * they catch the usual forms (`git commit`, `git -C dir commit`, `rm`, ...) and not
 * other programs or forms such as `git -c k=v commit` or a script started through
 * a broad allow rule. Extra rules therefore have to be exact; see auditToolRule().
 */
export const AGENT_DENY_RULES = [
  ...GIT_CHANGE_VERBS.flatMap((verb) => [`Bash(git ${verb}*)`, `Bash(git -C * ${verb}*)`]),
  "Bash(rm *)",
  "Bash(mv *)",
  "Bash(cp *)",
  "Bash(tee *)",
  "Bash(dd *)",
  "Bash(truncate *)",
  "Bash(sed -i*)",
  "Bash(chmod *)",
  "Bash(chown *)",
  "Bash(ln *)",
  "Bash(mkdir *)",
  "Bash(touch *)",
  "Bash(wget *)",
  "Bash(curl *-o *)",
  "Bash(curl *-O*)",
  "Bash(curl *--output*)",
  "Bash(curl *-T *)",
  "Bash(curl *--upload-file*)",
  "Bash(curl *-F *)",
  "Bash(curl *--form*)",
  "Bash(curl *--json*)",
  "Bash(curl *-X POST*)",
  "Bash(curl *-X PUT*)",
  "Bash(curl *-X PATCH*)",
  "Bash(curl *-X DELETE*)",
  "Bash(curl *-d *)",
  "Bash(curl *--data*)",
  // Google Workspace CLI: grant only exact read methods (plus drafts create where decided);
  // these deny rules catch sending, uploads, file output and the common write methods.
  "Bash(gws *messages send*)",
  "Bash(gws *drafts send*)",
  "Bash(gws *+send*)",
  "Bash(gws *+reply*)",
  "Bash(gws *+forward*)",
  "Bash(gws *+watch*)",
  "Bash(gws *--upload*)",
  "Bash(gws *--output*)",
  ...GWS_WRITE_VERBS.map((verb) => `Bash(gws * ${verb}*)`),
  "Bash(gws * settings *)",
  "Bash(gws * permissions *)",
  "Bash(gws *spaces messages create*)",
  "Bash(gws *quickAdd*)",
  // Secret files. The Read rules bind Claude Code's file tools (Read, and best effort Grep and
  // Glob); they do not bind shell commands. The Bash rules below are a best-effort text match
  // on the command line, not a guarantee: a command can name a file without these strings.
  "Bash(*.env*)",
  "Bash(*id_rsa*)",
  "Bash(*id_ed25519*)",
  "Bash(*.pem*)",
  "Bash(*.key*)",
  "Read(//**/.env)",
  "Read(//**/.env.*)",
  "Read(//**/*.pem)",
  "Read(//**/*.key)",
  "Read(//**/id_*)",
];

export const DEFAULT_AGENT_CONCURRENCY = 3;
export const DEFAULT_AGENT_BUDGET_MS = 540_000;
const MIN_AGENT_TIMEOUT_MS = 60_000;
const AGENT_MAX_TURNS = 40;

/** Extra rules from LIFEOS_CONTINUOUS_ALLOWED_TOOLS, passed through unchanged. */
export function resolveExtraAllowedTools(raw = process.env.LIFEOS_CONTINUOUS_ALLOWED_TOOLS ?? ""): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Extra rules per tracker from LIFEOS_CONTINUOUS_TRACKER_TOOLS: a JSON object
 * from tracker slug (the file name, which the agent cannot change) to a list of
 * rules or a comma-separated string. Never read from the tracker file itself,
 * since the agent can write it and could otherwise grant itself more tools for
 * the next run. Invalid JSON grants nothing and yields an error.
 */
export function resolveTrackerTools(
  raw = process.env.LIFEOS_CONTINUOUS_TRACKER_TOOLS ?? "",
): { bySlug: Record<string, string[]>; error: string | null } {
  if (!raw.trim()) return { bySlug: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      bySlug: {},
      error: `LIFEOS_CONTINUOUS_TRACKER_TOOLS is not valid JSON, no tracker tools granted (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { bySlug: {}, error: "LIFEOS_CONTINUOUS_TRACKER_TOOLS must be a JSON object from tracker slug to rules" };
  }
  const bySlug: Record<string, string[]> = {};
  for (const [slug, value] of Object.entries(parsed as Record<string, unknown>)) {
    const rules = Array.isArray(value)
      ? value.filter((v): v is string => typeof v === "string")
      : typeof value === "string"
        ? value.split(",")
        : [];
    const cleaned = rules.map((r) => r.trim()).filter(Boolean);
    if (cleaned.length > 0) bySlug[slug] = cleaned;
  }
  return { bySlug, error: null };
}

const GWS_READ_METHODS = new Set(["list", "get", "status", "--version", "+triage", "+read"]);

/** Programs that can run code or read any file; a trailing * on them is never exact. */
const CODE_RUNNER_RE = /^(?:bash|sh|zsh|dash|python\d*(?:\.\d+)?|node|bun|deno|perl|ruby|make|base64|find|xargs|env|cat)$/;

/**
 * Explain why an extra allow rule is broader than an exact command, or null when
 * it looks exact. Flags: bare or `*` Bash rules, rules that start with `*`, a `*`
 * in place of the first argument or in the middle of the rule, MCP wildcards and
 * whole-server MCP rules, and gws rules wider than one read method (drafts create
 * excepted).
 */
export function auditToolRule(rule: string): string | null {
  const r = rule.trim();
  if (r === "Bash" || r === "Bash(*)") return "allows every shell command";
  if (/^mcp__/.test(r)) {
    if (r.includes("*")) return "MCP wildcard: allows every matching tool, write tools included";
    if (!/^mcp__.+?__.+/.test(r)) return "names a whole MCP server: allows all its tools, write tools included";
    return null;
  }
  const m = r.match(/^Bash\((.*)\)$/s);
  if (!m) return null;
  const body = m[1].trim();
  if (body.startsWith("*")) return "starts with *, so it matches any command that contains the rest";
  const words = body.split(/\s+/);
  const firstArg = words.slice(1).find((w) => !w.startsWith("-"));
  if (firstArg !== undefined && firstArg.startsWith("*")) {
    return "* in place of the first argument: allows every subcommand or target";
  }
  const star = body.indexOf("*");
  if (star >= 0 && body.slice(star + 1).replace(/\*/g, "").trim() !== "") {
    return "* before the end of the rule: it matches any text there, other flags and targets included";
  }
  const program = basename(words[0].replace(/\*+$/, ""));
  if (CODE_RUNNER_RE.test(program) && body.endsWith("*")) {
    return `ends with * on ${program}, which can run code or read any file`;
  }
  if (words[0] === "gws" && star >= 0) {
    const literal = body.slice(0, star).trim().split(/\s+/);
    const method = literal[literal.length - 1] ?? "";
    const draftsCreate = literal.join(" ") === "gws gmail users drafts create";
    if (!GWS_READ_METHODS.has(method) && !draftsCreate) {
      return "gws rule wider than one read method (grant exact read methods, plus drafts create where decided)";
    }
  }
  return null;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** True when a path sits in a `.claude` directory, which Claude Code protects from writes in dontAsk mode. */
export function isInProtectedClaudeDir(p: string): boolean {
  return p.split(sep).includes(".claude");
}

export interface AgentPermissions {
  /** Real path of the tracker; the agent is told to edit this path. */
  trackerPath: string;
  allowedTools: string[];
  disallowedTools: string[];
  /** From LIFEOS_CONTINUOUS_ALLOWED_TOOLS, for every tracker. */
  extraAllowedTools: string[];
  /** From LIFEOS_CONTINUOUS_TRACKER_TOOLS, for this tracker only. */
  trackerAllowedTools: string[];
}

export function buildAgentPermissions(
  trackerFile: string,
  extraAllowed = resolveExtraAllowedTools(),
  trackerAllowed: string[] = [],
): AgentPermissions {
  const trackerPath = safeRealpath(trackerFile);
  const editRules = [`Edit(/${trackerPath})`];
  const requested = resolve(trackerFile);
  if (requested !== trackerPath) editRules.push(`Edit(/${requested})`);
  const extras = [...extraAllowed, ...trackerAllowed.filter((t) => !extraAllowed.includes(t))];
  return {
    trackerPath,
    allowedTools: [...AGENT_READ_TOOLS, ...editRules, ...AGENT_BASH_READ_RULES, ...extras],
    disallowedTools: [...AGENT_DENY_RULES],
    extraAllowedTools: extraAllowed,
    trackerAllowedTools: trackerAllowed,
  };
}

// ── Hooks, MCP servers and process handling for the agents ──

/**
 * LifeOS hooks re-enabled for the agents through `--settings` (which still applies
 * under `--restricted`). None of them can approve a call: PreToolGuard answers only
 * with exit 0 (no decision) or exit 2 (block), EventLogger prints nothing, and the
 * allow path in Safety exists only for PermissionRequest, which is not registered
 * here (PostToolUse runs after the call and cannot approve it).
 */
export const AGENT_HOOKS: Array<{ event: "PreToolUse" | "PostToolUse"; matcher: string; file: string }> = [
  { event: "PreToolUse", matcher: "Bash|Write|Edit", file: "PreToolGuard.hook.ts" },
  { event: "PostToolUse", matcher: "WebFetch|WebSearch|mcp__.*", file: "Safety.hook.ts" },
  { event: "PostToolUse", matcher: "", file: "EventLogger.hook.ts" },
];

function claudeConfigDir(home = homedir()): string {
  return process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
}

export function resolveHooksDir(home = homedir()): string {
  return join(claudeConfigDir(home), "hooks");
}

/** `--settings` JSON with only the agent hooks that exist on this install. */
export function buildAgentSettings(
  hooksDir = resolveHooksDir(),
  exists: (p: string) => boolean = existsSync,
): { settings: { hooks: Record<string, unknown[]> } | null; missing: string[] } {
  const hooks: Record<string, Array<{ matcher: string; hooks: Array<{ type: "command"; command: string }> }>> = {};
  const missing: string[] = [];
  for (const h of AGENT_HOOKS) {
    const file = join(hooksDir, h.file);
    if (!exists(file)) {
      missing.push(h.file);
      continue;
    }
    (hooks[h.event] ??= []).push({ matcher: h.matcher, hooks: [{ type: "command", command: JSON.stringify(file) }] });
  }
  return { settings: Object.keys(hooks).length > 0 ? { hooks } : null, missing };
}

/** MCP server names referenced by `mcp__<server>` / `mcp__<server>__<tool>` rules. */
export function mcpServersInRules(rules: string[]): string[] {
  const names: string[] = [];
  for (const rule of rules) {
    const m = rule.match(/^mcp__(.+?)(?:__|$)/);
    if (m && !m[1].includes("*") && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** User-scope MCP servers from Claude Code's `.claude.json`. */
export function loadUserMcpServers(file?: string, home = homedir()): Record<string, unknown> {
  const path = file ?? (process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json"));
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
    return raw.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : {};
  } catch {
    return {};
  }
}

export interface AgentInvocation {
  cmd: string[];
  cwd: string;
  permissions: AgentPermissions;
  addDirs: string[];
  /** Only the MCP servers the allow rules name; written to a temporary `--mcp-config`. */
  mcpConfig: { mcpServers: Record<string, unknown> } | null;
  /** MCP servers named in rules but not configured for the user. */
  missingMcpServers: string[];
  /** Agent hooks that were not found on this install. */
  missingHooks: string[];
}

/** Build the exact `claude` command for one tracker agent. */
export function buildAgentInvocation(
  task: Pick<ContinuousTask, "filePath" | "slug">,
  paths: PathsConfig,
  opts: {
    model: string;
    readDirs?: string[];
    extraAllowed?: string[];
    /** Slug → rules; defaults to LIFEOS_CONTINUOUS_TRACKER_TOOLS. */
    trackerTools?: Record<string, string[]>;
    /** User MCP servers; defaults to Claude Code's `.claude.json`. */
    userMcpServers?: Record<string, unknown>;
    hooksDir?: string;
    claudePath?: string;
    maxTurns?: number;
  },
): AgentInvocation {
  const trackerTools = opts.trackerTools ?? resolveTrackerTools().bySlug;
  const permissions = buildAgentPermissions(
    task.filePath,
    opts.extraAllowed ?? resolveExtraAllowedTools(),
    trackerTools[task.slug] ?? [],
  );
  const cwd = dirname(permissions.trackerPath);
  const addDirs: string[] = [];
  for (const dir of [paths.userDir, ...(opts.readDirs ?? [])]) {
    if (!dir || !existsSync(dir)) continue;
    const real = safeRealpath(dir);
    if (real !== cwd && !addDirs.includes(real)) addDirs.push(real);
  }
  const wanted = mcpServersInRules(permissions.allowedTools);
  const userServers = wanted.length > 0 ? (opts.userMcpServers ?? loadUserMcpServers()) : {};
  const servers: Record<string, unknown> = {};
  const missingMcpServers: string[] = [];
  for (const name of wanted) {
    if (Object.prototype.hasOwnProperty.call(userServers, name)) servers[name] = userServers[name];
    else missingMcpServers.push(name);
  }
  const { settings, missing } = buildAgentSettings(opts.hooksDir ?? resolveHooksDir());
  const claudePath = opts.claudePath ?? Bun.which("claude") ?? join(homedir(), ".local", "bin", "claude");
  const cmd = [
    claudePath,
    "--print",
    "--model",
    opts.model,
    "--output-format",
    "text",
    "--restricted",
    "--tools",
    AGENT_TOOLS.join(","),
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--max-turns",
    String(opts.maxTurns ?? AGENT_MAX_TURNS),
    "--allowedTools",
    permissions.allowedTools.join(","),
    "--disallowedTools",
    permissions.disallowedTools.join(","),
    "--strict-mcp-config",
    ...(settings ? ["--settings", JSON.stringify(settings)] : []),
    ...addDirs.flatMap((d) => ["--add-dir", d]),
  ];
  return {
    cmd,
    cwd,
    permissions,
    addDirs,
    mcpConfig: Object.keys(servers).length > 0 ? { mcpServers: servers } : null,
    missingMcpServers,
    missingHooks: missing,
  };
}

interface CollectedSpawn {
  code: number;
  stdout: string;
  stderr: string;
  /** The process ran into its time limit (or never exited before the drain deadline). */
  timedOut: boolean;
  /** The process exited on its own, but a leftover child kept stdout/stderr open past the drain deadline. */
  drainTimedOut: boolean;
}

// Process groups and temporary directories owned by this run, cleaned up on SIGINT/SIGTERM.
const activeGroups = new Set<number>();
// Groups whose leader has exited; leftovers get SIGKILL a moment later (see spawnCollect).
const lingeringGroups = new Set<number>();
const tempDirs = new Set<string>();

/** Signal a process group only, never a single pid (the leader is gone and its pid may be reused). */
function killGroupOnly(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    /* no process left in the group */
  }
}

function killProcessGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/** Kill every process group this run started and remove its temporary directories. */
export function cleanupActiveRuns(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): { groups: number; dirs: number } {
  const groups = activeGroups.size + lingeringGroups.size;
  const dirs = tempDirs.size;
  for (const pid of activeGroups) killProcessGroup(pid, signal);
  for (const pgid of lingeringGroups) killGroupOnly(pgid, signal);
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
  return { groups, dirs };
}

/**
 * Run `fn`, then SIGKILL whatever this run still owns, also when `fn` throws. The delayed
 * SIGKILL for leftovers is an unref'd timer, so without this the runner could exit before it fires.
 */
export async function withFinalCleanup<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    cleanupActiveRuns("SIGKILL");
  }
}

let signalCleanupInstalled = false;

/**
 * The agents run in their own sessions, so Ctrl+C on a manual run does not reach them.
 * On SIGINT/SIGTERM: SIGTERM to every agent group, remove temp dirs, SIGKILL after 3 s, exit.
 */
export function installSignalCleanup(): void {
  if (signalCleanupInstalled) return;
  signalCleanupInstalled = true;
  const onSignal = (signal: "SIGINT" | "SIGTERM") => {
    const { groups } = cleanupActiveRuns("SIGTERM");
    console.error(`ContinuousRunner: ${signal}, stopping ${groups} agent process group(s)`);
    setTimeout(() => {
      cleanupActiveRuns("SIGKILL");
      process.exit(signal === "SIGINT" ? 130 : 143);
    }, groups > 0 ? 3_000 : 0);
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
}

/**
 * Run a command in its own process group and collect its output. On timeout the
 * whole group gets SIGTERM, then SIGKILL after `graceMs`. Like Pulse's collectProc,
 * a drain deadline stops waiting when a grandchild keeps stdout/stderr open.
 */
export async function spawnCollect(
  cmd: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    stdin?: Blob;
    timeoutMs: number;
    graceMs?: number;
    drainMs?: number;
    /** After a clean exit, leftovers that ignore SIGTERM get SIGKILL this long after it (default 2 s). */
    lingerMs?: number;
  },
): Promise<CollectedSpawn> {
  const graceMs = opts.graceMs ?? 10_000;
  const drainMs = opts.drainMs ?? 5_000;
  const lingerMs = opts.lingerMs ?? 2_000;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env,
      stdin: opts.stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    return {
      code: 127,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      timedOut: false,
      drainTimedOut: false,
    };
  }
  const pid = proc.pid;
  activeGroups.add(pid);
  const killGroup = (signal: "SIGTERM" | "SIGKILL") => killProcessGroup(pid, signal);
  let timedOut = false;
  const termTimer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
  }, opts.timeoutMs);
  const killTimer = setTimeout(() => killGroup("SIGKILL"), opts.timeoutMs + graceMs);
  const stdoutP = new Response(proc.stdout as ReadableStream).text();
  const stderrP = new Response(proc.stderr as ReadableStream).text();
  const deadline = <T>(ms: number, value: T) => new Promise<T>((done) => setTimeout(() => done(value), ms).unref?.());
  try {
    const exit = await Promise.race([proc.exited, deadline(opts.timeoutMs + graceMs + 10_000, null)]);
    // Leftover processes in the group (tool shells, stdio MCP servers) go too: SIGTERM now and,
    // for anything that ignores it, SIGKILL shortly after. Until then the signal handler still sees the group.
    killGroup(exit === null ? "SIGKILL" : "SIGTERM");
    if (exit !== null) {
      lingeringGroups.add(pid);
      setTimeout(() => {
        killGroupOnly(pid, "SIGKILL");
        lingeringGroups.delete(pid);
      }, lingerMs).unref?.();
    }
    const drained = await Promise.race([Promise.all([stdoutP, stderrP]), deadline(drainMs, null)]);
    if (exit === null) {
      killGroup("SIGKILL");
      return {
        code: -1,
        stdout: drained?.[0] ?? "",
        stderr: "process did not exit before the drain deadline",
        timedOut: true,
        drainTimedOut: drained === null,
      };
    }
    if (drained === null) {
      // It exited on its own; only the pipes stayed open. Not a timeout.
      killGroup("SIGKILL");
      return {
        code: exit,
        stdout: "",
        stderr: "pipe drain deadline exceeded after exit: a leftover child kept stdout/stderr open",
        timedOut,
        drainTimedOut: true,
      };
    }
    return { code: exit, stdout: drained[0], stderr: drained[1], timedOut, drainTimedOut: false };
  } finally {
    clearTimeout(termTimer);
    clearTimeout(killTimer);
    activeGroups.delete(pid);
  }
}

async function runHeadlessClaude(invocation: AgentInvocation, prompt: string, timeoutMs: number): Promise<string> {
  const home = homedir();
  const env: Record<string, string> = { ...process.env, HOME: home } as Record<string, string>;
  // LifeOS billing guard: always strip API keys so subscription OAuth is used.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDECODE;
  env.LIFEOS_NOTIFICATION_CHANNEL = env.LIFEOS_NOTIFICATION_CHANNEL || "headless";

  // The MCP config can hold credentials: private temp dir, 0600 file, removed afterwards
  // (also on SIGINT/SIGTERM, see installSignalCleanup).
  let tmpDir: string | null = null;
  const cmd = [...invocation.cmd];
  if (invocation.mcpConfig) {
    tmpDir = mkdtempSync(join(tmpdir(), "lifeos-continuous-mcp-"));
    tempDirs.add(tmpDir);
    const file = join(tmpDir, "mcp.json");
    writeFileSync(file, JSON.stringify(invocation.mcpConfig), { encoding: "utf8", mode: 0o600 });
    cmd.push("--mcp-config", file);
  }
  try {
    const res = await spawnCollect(cmd, { cwd: invocation.cwd, env, stdin: new Blob([prompt]), timeoutMs });
    if (res.timedOut) throw new Error(`claude timed out after ${Math.round(timeoutMs / 1000)}s: ${res.stderr.slice(0, 160)}`);
    if (res.code !== 0) throw new Error(`claude exited ${res.code}: ${(res.stderr || res.stdout).slice(0, 240)}`);
    // A drain break after a clean exit loses the text output only; the tracker decides ok or no-update.
    return res.drainTimedOut ? "(output not collected: a leftover child kept the pipes open)" : res.stdout.trim();
  } finally {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tempDirs.delete(tmpDir);
    }
  }
}

const DEFAULT_LOCAL_LLM_URL = "http://127.0.0.1:11434";
const DEFAULT_LOCAL_LLM_MODEL = "local-model";
const DEFAULT_LOCAL_LLM_CONTAINER = "lifeos-local-llm";

function resolveLocalLlmContainer(): string {
  return process.env.LIFEOS_LOCAL_LLM_CONTAINER || DEFAULT_LOCAL_LLM_CONTAINER;
}

function runQuickLocalCmd(cmd: string[]): string {
  try {
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return new TextDecoder().decode(proc.stdout).trim();
  } catch {
    return "";
  }
}

export function collectLocalSnapshot(tasks: ContinuousTask[], homeDir = homedir()): string {
  const lines: string[] = [];
  const slugs = new Set(tasks.map((t) => t.slug));

  if (
    slugs.has("security-and-privacy") ||
    tasks.some((t) => t.privacyTier === "local-only" || t.privacyTier === "cloud-redacted")
  ) {
    const securityUnit = process.env.LIFEOS_SECURITY_TIMER || "com.lifeos.pulse.service";
    const unitStatus = runQuickLocalCmd(["systemctl", "--user", "is-active", securityUnit]) || "unknown";
    lines.push(`- ${securityUnit}: ${unitStatus}`);

    if (Bun.which("tailscale")) {
      const tsServe = runQuickLocalCmd(["tailscale", "serve", "status"]);
      const serveLines = tsServe
        .split(/\r?\n/)
        .filter((l) => /https:\/\/|proxy|Funnel/i.test(l))
        .slice(0, 12);
      if (serveLines.length > 0) {
        lines.push(`- Tailscale Serve:\n${serveLines.map((l) => `  - ${l.trim()}`).join("\n")}`);
      }
    }

    const listening = runQuickLocalCmd(["ss", "-tlnH"]);
    const nonLoopback = listening
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/\b(127\.0\.0\.1|\[::1\]):/.test(l))
      .slice(0, 12);
    lines.push(
      nonLoopback.length > 0
        ? `- Non-loopback TCP listeners (${nonLoopback.length}):\n${nonLoopback.map((l) => `  - ${l.trim()}`).join("\n")}`
        : "- Non-loopback TCP listeners: none",
    );

    const sensitiveDirs = [
      join(homeDir, ".ssh"),
      join(homeDir, ".config", "gws"),
      join(homeDir, ".config", "forgejo"),
      join(homeDir, ".claude", "LIFEOS", "PULSE", "state"),
    ];
    const permLines: string[] = [];
    for (const dir of sensitiveDirs) {
      if (!existsSync(dir)) continue;
      const mode = (statSync(dir).mode & 0o777).toString(8).padStart(3, "0");
      permLines.push(`${dir.replace(homeDir, "~")} (${mode})`);
    }
    if (permLines.length > 0) {
      lines.push(`- Sensitive directory permissions: ${permLines.join(", ")}`);
    }
  }

  if (slugs.has("handle-support") && Bun.which("gws")) {
    const gwsStatus = runQuickLocalCmd(["gws", "auth", "status"]);
    const authMatch = gwsStatus.match(/"auth_method":\s*"([^"]+)"/);
    lines.push(`- gws CLI auth_method: ${authMatch ? authMatch[1] : "installed"}`);
  }

  return lines.length > 0 ? lines.join("\n") : "- Local host snapshot collected (no external calls).";
}

async function isLocalLlmHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function withLocalLlmServer<T>(
  opts: { localBaseUrl: string; autoStartLocal: boolean },
  fn: () => Promise<T>,
): Promise<T> {
  assertLocalEndpointSafe(opts.localBaseUrl);
  const container = resolveLocalLlmContainer();
  let startedByUs = false;

  if (!(await isLocalLlmHealthy(opts.localBaseUrl))) {
    if (!opts.autoStartLocal) {
      throw new Error(
        `Local LLM server not reachable at ${opts.localBaseUrl}. Pass --auto-start-local or start ${container} first.`,
      );
    }
    const startProc = Bun.spawnSync(["docker", "start", container], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (startProc.exitCode !== 0) {
      const errTxt = new TextDecoder().decode(startProc.stderr).trim();
      throw new Error(`Failed to start local LLM container ${container}: ${errTxt}`);
    }
    Bun.spawnSync(["docker", "update", "--restart=no", container], {
      stdout: "ignore",
      stderr: "ignore",
    });
    startedByUs = true;

    let ready = false;
    for (let i = 0; i < 45; i++) {
      if (await isLocalLlmHealthy(opts.localBaseUrl)) {
        ready = true;
        break;
      }
      await Bun.sleep(1000);
    }
    if (!ready) {
      Bun.spawnSync(["docker", "stop", container], { stdout: "ignore", stderr: "ignore" });
      throw new Error(`Local LLM container ${container} did not become healthy within 45s.`);
    }
  }

  try {
    return await fn();
  } finally {
    if (startedByUs) {
      Bun.spawnSync(["docker", "stop", container], { stdout: "ignore", stderr: "ignore" });
    }
  }
}

export async function runLocalLlm(
  prompt: string,
  opts: { localBaseUrl: string; localModel: string; timeoutMs?: number },
): Promise<string> {
  assertLocalEndpointSafe(opts.localBaseUrl);
  const url = `${opts.localBaseUrl.replace(/\/$/, "")}/v1/chat/completions`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.localModel,
      temperature: 0.2,
      max_tokens: 1800,
      messages: [
        {
          role: "system",
          content:
            "You are LifeOS Local Sovereign Agent running 100% locally on this host (zero cloud AI lab access). Produce concise, high-signal, actionable security/ops/business analysis, concrete next tasks, and numbered quick-reply questions (a, b, c with recommended first) only when genuinely in doubt. Never invent facts not in the provided local snapshot.",
        },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 240_000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Local LLM HTTP ${res.status}: ${errBody.slice(0, 240)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  const msg = data.choices?.[0]?.message;
  const content = (msg?.content || "").trim();
  if (content) return content;
  return (msg?.reasoning_content || "").trim();
}

// ── Cadence ──

export type Cadence = "daily" | "weekly" | "monthly";

export interface CadenceDecision {
  cadence: Cadence;
  due: boolean;
  reason: string;
  /** Next date (YYYY-MM-DD) the tracker is due, when it is not due today. */
  nextDue: string | null;
  warning: string | null;
}

function parseIsoDay(value: string | null | undefined): number | null {
  const m = (value ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? ms : null;
}

function formatIsoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Add calendar months, clamping to the last day of the target month (Jan 31 + 1 → Feb 28/29). */
export function addCalendarMonths(dayMs: number, months: number): number {
  const d = new Date(dayMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay));
}

/**
 * daily (default when missing) runs every day; weekly runs when `last_run` is
 * missing or at least 7 days old; monthly runs when at least one calendar month
 * has passed. Unknown values warn and behave as daily.
 */
export function evaluateCadence(cadenceRaw: string | null | undefined, lastRunRecorded: string | null, today: string): CadenceDecision {
  const raw = (cadenceRaw ?? "").trim().toLowerCase();
  if (raw === "" || raw === "daily") {
    return { cadence: "daily", due: true, reason: "cadence daily", nextDue: null, warning: null };
  }
  if (raw !== "weekly" && raw !== "monthly") {
    return {
      cadence: "daily",
      due: true,
      reason: "cadence daily (fallback)",
      nextDue: null,
      warning: `unknown cadence "${cadenceRaw}", treated as daily`,
    };
  }
  const cadence: Cadence = raw;
  const todayMs = parseIsoDay(today);
  const lastMs = parseIsoDay(lastRunRecorded);
  if (todayMs === null || lastMs === null) {
    return {
      cadence,
      due: true,
      reason: lastRunRecorded ? `cadence ${cadence}, last_run "${lastRunRecorded}" unreadable` : `cadence ${cadence}, no last_run`,
      nextDue: null,
      warning: null,
    };
  }
  if (lastMs > todayMs) {
    return {
      cadence,
      due: true,
      reason: `cadence ${cadence}, last_run ${formatIsoDay(lastMs)} is in the future`,
      nextDue: null,
      warning: `last_run ${formatIsoDay(lastMs)} is in the future, treated as due`,
    };
  }
  const dueMs = cadence === "weekly" ? lastMs + 7 * 86_400_000 : addCalendarMonths(lastMs, 1);
  const days = Math.round((todayMs - lastMs) / 86_400_000);
  const since = `last run ${formatIsoDay(lastMs)} (${days} d ago)`;
  if (todayMs >= dueMs) {
    return { cadence, due: true, reason: `cadence ${cadence}, ${since}`, nextDue: null, warning: null };
  }
  return {
    cadence,
    due: false,
    reason: `cadence ${cadence}, ${since}, next due ${formatIsoDay(dueMs)}`,
    nextDue: formatIsoDay(dueMs),
    warning: null,
  };
}

// ── Daily plan ──

export type PlanAction = "agent" | "skip-status" | "skip-cadence" | "skip-unsafe" | "follow-up-only";

export interface TaskPlan {
  task: ContinuousTask;
  action: PlanAction;
  /** Where an agent runs; null when the tracker gets no agent today. */
  route: "local" | "cloud" | null;
  reason: string;
  /** True when the tracker is active and has rows under `## Awaiting approval`. */
  followUp: boolean;
  warnings: string[];
  /** Extra rules for this tracker's agent from LIFEOS_CONTINUOUS_TRACKER_TOOLS. */
  trackerTools: string[];
}

export function planContinuousTasks(
  tasks: ContinuousTask[],
  opts: { today: string; backend: BackendMode; trackerTools?: Record<string, string[]> },
): TaskPlan[] {
  return tasks.map((task): TaskPlan => {
    const trackerTools = opts.trackerTools?.[task.slug] ?? [];
    const plan = { ...planOne(task, opts), trackerTools };
    if (plan.action === "agent") {
      for (const rule of trackerTools) {
        const why = auditToolRule(rule);
        if (why) plan.warnings.push(`broad rule ${rule}: ${why}`);
      }
    }
    return plan;
  });
}

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
/** Characters with a meaning in permission path patterns or in the comma-separated rule list. */
const PATTERN_CHARS_RE = /[*?[\]{}!#,\\]/;

/** Why a cloud agent could not safely be limited to this tracker, or null. */
function unwritableReason(task: Pick<ContinuousTask, "slug" | "filePath">): string | null {
  if (!SAFE_SLUG_RE.test(task.slug)) return `tracker name "${task.slug}" is not [A-Za-z0-9._-]; no agent`;
  const real = safeRealpath(task.filePath);
  if (isInProtectedClaudeDir(real)) return "tracker resolves into a .claude directory, where agents cannot write; no agent";
  if (PATTERN_CHARS_RE.test(real)) return "tracker path contains characters with a meaning in permission rules; no agent";
  return null;
}

function planOne(task: ContinuousTask, opts: { today: string; backend: BackendMode }): Omit<TaskPlan, "trackerTools"> {
  const active = task.status === "active";
  const followUp = active && task.awaitingApproval.length > 0;
  if (!active) {
    return { task, action: "skip-status", route: null, reason: `status ${task.status}`, followUp: false, warnings: [] };
  }
  if (task.executor) {
    return {
      task,
      action: "follow-up-only",
      route: null,
      reason: `owned by executor ${task.executor}`,
      followUp,
      warnings: [],
    };
  }
  const cadence = evaluateCadence(task.cadence, task.lastRunRecorded, opts.today);
  const warnings = cadence.warning ? [cadence.warning] : [];
  if (!cadence.due) {
    return { task, action: "skip-cadence", route: null, reason: cadence.reason, followUp, warnings };
  }
  const route = opts.backend === "local" || task.privacyTier === "local-only" ? "local" : "cloud";
  if (route === "cloud") {
    const unsafe = unwritableReason(task);
    if (unsafe) {
      return { task, action: "skip-unsafe", route: null, reason: unsafe, followUp, warnings: [...warnings, unsafe] };
    }
  }
  return { task, action: "agent", route, reason: cadence.reason, followUp, warnings };
}

export function formatAgentLimits(l: { agents: number; concurrency: number; perAgentMs: number; budgetMs: number; readDirs: string[] }): string {
  return `Agent limits: ${l.agents} cloud agent(s), ${l.concurrency} at a time, at most ${Math.round(l.perAgentMs / 1000)} s each, ${Math.round(l.budgetMs / 1000)} s in total; read access to ${l.readDirs.length} director${l.readDirs.length === 1 ? "y" : "ies"} besides the tracker folder (${l.readDirs.map((d) => basename(d)).join(", ")})`;
}

export function formatPlanLine(plan: TaskPlan): string {
  const t = plan.task;
  const follow = plan.followUp ? `, follow-up ${t.awaitingApproval.length} row(s)` : "";
  const warn = plan.warnings.length > 0 ? ` [warning: ${plan.warnings.join("; ")}]` : "";
  switch (plan.action) {
    case "agent": {
      const tools = plan.trackerTools.length > 0 ? `, +${plan.trackerTools.length} tracker rule(s)` : "";
      return `- ${t.slug}: agent (${plan.route}, ${t.privacyTier}), ${plan.reason}${tools}${follow}${warn}`;
    }
    case "skip-status":
      return `- ${t.slug}: skipped, ${plan.reason}`;
    case "skip-cadence":
      return `- ${t.slug}: skipped, ${plan.reason}${follow}${warn}`;
    case "skip-unsafe":
      return `- ${t.slug}: skipped [warning: ${plan.reason}]${follow}`;
    case "follow-up-only":
      return `- ${t.slug}: follow-up only, ${plan.reason}${follow}`;
  }
}

// ── Follow-up mode (branches awaiting approval) ──

export interface ProjectEntry {
  id: string;
  name: string | null;
  repo: string;
  base: string | null;
}

function expandHome(p: string, home = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/**
 * Load an app → repo registry. Accepted shapes:
 *   { "projects": [{ "id", "name"?, "repo" | "path", "default_branch"? }] }
 *   [{ "id", "repo" | "path", ... }]
 *   { "<id>": "<repo path>" | { "repo" | "path", "default_branch"? } }
 */
export function loadProjectRegistry(filePath: string | undefined): { entries: ProjectEntry[]; error: string | null } {
  if (!filePath) return { entries: [], error: null };
  const full = expandHome(filePath);
  if (!existsSync(full)) return { entries: [], error: `projects file not found: ${full}` };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    return { entries: [], error: `projects file unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  const toEntry = (id: string | undefined, value: unknown): ProjectEntry | null => {
    if (typeof value === "string") return id ? { id, name: null, repo: expandHome(value), base: null } : null;
    if (!value || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const entryId = typeof v.id === "string" ? v.id : id;
    const repo = typeof v.repo === "string" ? v.repo : typeof v.path === "string" ? v.path : null;
    if (!entryId || !repo) return null;
    const base =
      typeof v.default_branch === "string" ? v.default_branch : typeof v.base === "string" ? v.base : null;
    return { id: entryId, name: typeof v.name === "string" ? v.name : null, repo: expandHome(repo), base };
  };
  let entries: ProjectEntry[] = [];
  if (Array.isArray(raw)) {
    entries = raw.map((v) => toEntry(undefined, v)).filter((e): e is ProjectEntry => e !== null);
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.projects)) {
      entries = obj.projects.map((v) => toEntry(undefined, v)).filter((e): e is ProjectEntry => e !== null);
    } else {
      entries = Object.entries(obj)
        .map(([k, v]) => toEntry(k, v))
        .filter((e): e is ProjectEntry => e !== null);
    }
  }
  return { entries, error: null };
}

export function resolveProjectRoots(raw = process.env.LIFEOS_CONTINUOUS_PROJECT_ROOTS ?? ""): string[] {
  return raw
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => expandHome(s));
}

const SAFE_APP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSafeBranchName(branch: string): boolean {
  return (
    /^[A-Za-z0-9._\/-]+$/.test(branch) &&
    !branch.startsWith("-") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock") &&
    !branch.includes("..") &&
    !branch.includes("//")
  );
}

/** Find the repo for an app: registry id, then registry name, then `<root>/<app>` with a `.git`. */
export function resolveAppRepo(
  app: string,
  registry: ProjectEntry[],
  roots: string[],
  exists: (p: string) => boolean = existsSync,
): { repo: string; base: string | null; source: "registry" | "root" } | null {
  const key = app.trim().toLowerCase();
  if (!key) return null;
  const hit =
    registry.find((e) => e.id.toLowerCase() === key) ?? registry.find((e) => (e.name ?? "").toLowerCase() === key);
  if (hit && exists(hit.repo)) return { repo: hit.repo, base: hit.base, source: "registry" };
  if (!SAFE_APP_RE.test(app.trim())) return null;
  for (const root of roots) {
    const candidate = join(root, app.trim());
    if (exists(join(candidate, ".git"))) return { repo: candidate, base: null, source: "root" };
  }
  return null;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type GitRunner = (repo: string, args: string[], timeoutMs: number) => Promise<GitResult>;

const GIT_FETCH_TIMEOUT_MS = 30_000;
const GIT_QUERY_TIMEOUT_MS = 10_000;

export const defaultGitRunner: GitRunner = async (repo, args, timeoutMs) => {
  const env: Record<string, string> = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  } as Record<string, string>;
  if (!env.GIT_SSH_COMMAND) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=10";
  // SIGTERM first so git can remove its lock files, SIGKILL 5 s later.
  const res = await spawnCollect(["git", "-C", repo, ...args], { env, timeoutMs, graceMs: 5_000 });
  return { code: res.code, stdout: res.stdout.trim(), stderr: res.stderr.trim(), timedOut: res.timedOut };
};

export type FollowUpState =
  | "pending"
  | "merged"
  | "missing-on-origin"
  | "repo-not-found"
  | "invalid-branch"
  | "error";

export interface FollowUpItem {
  tracker: string;
  week: string;
  app: string;
  branch: string;
  recordedSha: string | null;
  status: string;
  repo: string | null;
  base: string | null;
  state: FollowUpState;
  tipSha: string | null;
  ageDays: number | null;
  /** True when the result is based on refs that could not be refreshed by fetch. */
  stale: boolean;
  note: string | null;
}

export interface FollowUpResult {
  items: FollowUpItem[];
  pending: FollowUpItem[];
  notes: string[];
}

/**
 * Read every active tracker's `## Awaiting approval` table and check each branch
 * against origin: fetch --prune once per repo, then keep branches that exist on
 * origin and are not merged into origin/<base>. Never modifies a tracker and never
 * throws for a missing repo or network; problems become notes.
 */
export async function collectFollowUp(
  tasks: ContinuousTask[],
  opts: {
    nowMs: number;
    projectsFile?: string;
    projectRoots?: string[];
    fetch?: boolean;
    runGit?: GitRunner;
  },
): Promise<FollowUpResult> {
  const runGit = opts.runGit ?? defaultGitRunner;
  const notes: string[] = [];
  const registry = loadProjectRegistry(opts.projectsFile);
  if (registry.error) notes.push(registry.error);
  const roots = opts.projectRoots ?? [];

  const rows = tasks
    .filter((t) => t.status === "active")
    .flatMap((t) => t.awaitingApproval.map((row) => ({ tracker: t.slug, row })));
  if (rows.length === 0) return { items: [], pending: [], notes };
  if (registry.entries.length === 0 && roots.length === 0) {
    notes.push(
      "no repo lookup configured: set LIFEOS_CONTINUOUS_PROJECTS_FILE and/or LIFEOS_CONTINUOUS_PROJECT_ROOTS",
    );
  }

  const items: FollowUpItem[] = rows.map(({ tracker, row }) => {
    const base: FollowUpItem = {
      tracker,
      week: row.week,
      app: row.app,
      branch: row.branch,
      recordedSha: row.recordedSha,
      status: row.status,
      repo: null,
      base: null,
      state: "error",
      tipSha: null,
      ageDays: null,
      stale: false,
      note: null,
    };
    if (!isSafeBranchName(row.branch)) {
      return { ...base, state: "invalid-branch", note: `unusable branch name "${row.branch}"` };
    }
    const found = resolveAppRepo(row.app, registry.entries, roots);
    if (!found) return { ...base, state: "repo-not-found", note: "not in the projects file or project roots" };
    return { ...base, repo: found.repo, base: found.base };
  });

  // Fetch each repo once, in parallel.
  const repos = [...new Set(items.filter((i) => i.repo).map((i) => i.repo as string))];
  const fetchFailed = new Set<string>();
  if (opts.fetch !== false) {
    await Promise.all(
      repos.map(async (repo) => {
        const res = await runGit(repo, ["fetch", "--prune", "--quiet", "origin"], GIT_FETCH_TIMEOUT_MS);
        if (res.code !== 0 || res.timedOut) {
          fetchFailed.add(repo);
          const why = res.timedOut ? "timed out" : (res.stderr.split("\n")[0] || `exit ${res.code}`);
          notes.push(`fetch failed for ${basename(repo)} (${why}); using cached origin refs`);
        }
      }),
    );
  }

  const baseCache = new Map<string, string>();
  const resolveBase = async (repo: string, configured: string | null): Promise<string> => {
    if (configured && isSafeBranchName(configured)) return configured;
    const cached = baseCache.get(repo);
    if (cached) return cached;
    const res = await runGit(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], GIT_QUERY_TIMEOUT_MS);
    const detected = res.code === 0 ? res.stdout.replace(/^origin\//, "").trim() : "";
    const value = detected && isSafeBranchName(detected) ? detected : "main";
    baseCache.set(repo, value);
    return value;
  };

  for (const item of items) {
    if (!item.repo) continue;
    const repo = item.repo;
    item.stale = opts.fetch === false || fetchFailed.has(repo);
    try {
      const baseBranch = await resolveBase(repo, item.base);
      item.base = baseBranch;
      const tip = await runGit(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${item.branch}^{commit}`], GIT_QUERY_TIMEOUT_MS);
      if (tip.code !== 0 || !tip.stdout) {
        item.state = "missing-on-origin";
        item.note = "deleted or never pushed";
        continue;
      }
      item.tipSha = tip.stdout.slice(0, 7);
      const baseRef = await runGit(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}^{commit}`], GIT_QUERY_TIMEOUT_MS);
      if (baseRef.code !== 0 || !baseRef.stdout) {
        item.state = "error";
        item.note = `origin/${baseBranch} not found`;
        continue;
      }
      const merged = await runGit(repo, ["merge-base", "--is-ancestor", tip.stdout, baseRef.stdout], GIT_QUERY_TIMEOUT_MS);
      if (merged.code === 0) {
        item.state = "merged";
      } else if (merged.code === 1) {
        // Not an ancestor; a squash-merged branch still adds nothing to the base.
        if (await addsNothing(runGit, repo, baseRef.stdout, tip.stdout)) {
          item.state = "merged";
          item.note = "squash-merged: merging it would not change the base";
        } else {
          item.state = "pending";
        }
      } else {
        item.state = "error";
        item.note = merged.stderr.split("\n")[0] || `merge-base exit ${merged.code}`;
        continue;
      }
      const when = await runGit(repo, ["log", "-1", "--format=%ct", tip.stdout], GIT_QUERY_TIMEOUT_MS);
      const epoch = Number.parseInt(when.stdout, 10);
      if (when.code === 0 && Number.isFinite(epoch)) {
        item.ageDays = Math.max(0, Math.floor((opts.nowMs - epoch * 1000) / 86_400_000));
      }
      if (item.recordedSha && item.tipSha && !tip.stdout.toLowerCase().startsWith(item.recordedSha.toLowerCase())) {
        item.note = `tip ${item.tipSha} differs from recorded ${item.recordedSha}`;
      }
    } catch (err) {
      item.state = "error";
      item.note = err instanceof Error ? err.message : String(err);
    }
  }

  return { items, pending: items.filter((i) => i.state === "pending"), notes };
}

/**
 * True when merging `tip` into `base` would leave the base tree unchanged (empty,
 * merged or squash-merged branch). Uses `git merge-tree --write-tree`, falling back
 * to `git diff --quiet base...tip` when that is unavailable.
 */
export async function addsNothing(runGit: GitRunner, repo: string, base: string, tip: string): Promise<boolean> {
  const tree = await runGit(repo, ["merge-tree", "--write-tree", base, tip], GIT_QUERY_TIMEOUT_MS);
  if (tree.code === 0) {
    const baseTree = await runGit(repo, ["rev-parse", `${base}^{tree}`], GIT_QUERY_TIMEOUT_MS);
    return baseTree.code === 0 && tree.stdout.split("\n")[0].trim() === baseTree.stdout.trim();
  }
  if (tree.code === 1) return false; // conflicts: the branch still differs from the base
  const diff = await runGit(repo, ["diff", "--quiet", `${base}...${tip}`], GIT_QUERY_TIMEOUT_MS);
  return diff.code === 0;
}

const FOLLOW_UP_STATE_LABEL: Record<FollowUpState, string> = {
  pending: "awaiting approval",
  merged: "merged",
  "missing-on-origin": "not on origin",
  "repo-not-found": "repo not found",
  "invalid-branch": "invalid branch",
  error: "error",
};

export function formatFollowUp(result: FollowUpResult): string[] {
  if (result.items.length === 0 && result.notes.length === 0) return ["- No branches awaiting approval."];
  const lines: string[] = [];
  if (result.pending.length === 0) {
    lines.push("- No unmerged branches awaiting approval.");
  }
  for (const i of result.pending) {
    const age = i.ageDays === null ? "age unknown" : `${i.ageDays} d`;
    const sha = i.tipSha ? ` @ ${i.tipSha}` : "";
    const stale = i.stale ? " (cached refs)" : "";
    const note = i.note ? ` (${i.note})` : "";
    lines.push(
      `- ${i.app}: \`${i.branch}\`${sha}, ${age}, status: ${i.status || "-"}${stale}${note} [${i.tracker}${i.week ? `, ${i.week}` : ""}]`,
    );
  }
  const others = result.items.filter((i) => i.state !== "pending");
  if (others.length > 0) {
    lines.push("", "Other rows:");
    for (const i of others) {
      const stale = i.stale && i.repo ? " (cached refs)" : "";
      lines.push(`- ${i.app || "?"}: \`${i.branch}\` ${FOLLOW_UP_STATE_LABEL[i.state]}${stale}${i.note ? ` (${i.note})` : ""} [${i.tracker}]`);
    }
  }
  if (result.notes.length > 0) {
    lines.push("", "Notes:");
    for (const n of result.notes) lines.push(`- ${n}`);
  }
  return lines;
}

/** Directories agents may read besides USER: configured project roots and registry repos. */
export function resolveAgentReadDirs(projectsFile: string | undefined, roots: string[]): string[] {
  const dirs = [...roots];
  for (const e of loadProjectRegistry(projectsFile).entries) {
    if (!dirs.some((d) => e.repo === d || e.repo.startsWith(d.endsWith(sep) ? d : d + sep))) dirs.push(e.repo);
  }
  return dirs.filter((d) => existsSync(d));
}

async function runWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(lanes);
  return results;
}

function resolvePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export interface TrackerStamp {
  mtimeMs: number | null;
  lastRun: string | null;
}

/** What tells whether an agent touched its tracker: mtime and the recorded last_run. */
export function trackerStamp(filePath: string): TrackerStamp {
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    const lastRun = parseFrontmatter(readFileSync(filePath, "utf8")).meta.last_run || null;
    return { mtimeMs, lastRun };
  } catch {
    return { mtimeMs: null, lastRun: null };
  }
}

interface RunHistoryEntry {
  ts?: string;
  agentResults?: Array<{ slug: string; status: string }>;
  trackerMeta?: Record<string, { status: string; executor: string | null; privacyTier: string }>;
}

function readRunHistory(paths: PathsConfig): RunHistoryEntry[] {
  const file = join(paths.memoryDir, "runs.jsonl");
  if (!existsSync(file)) return [];
  const out: RunHistoryEntry[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as RunHistoryEntry);
    } catch {
      /* skip a broken line */
    }
  }
  return out;
}

/** Last time each tracker's agent was actually started (any status but skipped). */
export function lastAgentAttempts(history: RunHistoryEntry[]): Record<string, string> {
  const last: Record<string, string> = {};
  for (const entry of history) {
    if (!entry.ts || !Array.isArray(entry.agentResults)) continue;
    for (const r of entry.agentResults) {
      if (r && typeof r.slug === "string" && r.status !== "skipped") last[r.slug] = entry.ts;
    }
  }
  return last;
}

/** Changes to status, executor and privacy_tier since the previous recorded run. */
export function trackerMetaChanges(
  history: RunHistoryEntry[],
  tasks: Array<Pick<ContinuousTask, "slug" | "status" | "executor" | "privacyTier">>,
): string[] {
  const prev = [...history].reverse().find((e) => e.trackerMeta)?.trackerMeta;
  if (!prev) return [];
  const lines: string[] = [];
  for (const t of tasks) {
    const before = prev[t.slug];
    if (!before) {
      lines.push(`${t.slug}: new tracker (status ${t.status})`);
      continue;
    }
    if (before.status !== t.status) lines.push(`${t.slug}: status ${before.status} -> ${t.status}`);
    if ((before.executor ?? null) !== (t.executor ?? null)) {
      lines.push(`${t.slug}: executor ${before.executor ?? "(none)"} -> ${t.executor ?? "(none)"}`);
    }
    if (before.privacyTier !== t.privacyTier) lines.push(`${t.slug}: privacy_tier ${before.privacyTier} -> ${t.privacyTier}`);
  }
  return lines;
}

export interface AgentRunResult {
  slug: string;
  /**
   * no-update: the agent finished but neither the tracker's mtime nor last_run changed.
   * cut-off: the agent was interrupted (timeout, max turns, non-zero exit) after changing its tracker.
   */
  status: "ok" | "cut-off" | "no-update" | "failed" | "rate-limited" | "skipped";
  output: string;
  error: string | null;
  durationMs: number;
}

interface CloudGate {
  paused: boolean;
  pausedUntil: string | null;
  reason: string | null;
  lastUsagePct: number | null;
  /** An earlier run's pause is still active; Pulse was not asked. */
  storedPause: boolean;
  existingState: RunnerState | null;
  usage: UsageLimitCheck | null;
}

/** Whether cloud agents may start: an active stored pause wins, otherwise the usage probe decides. */
async function decideCloudGate(
  paths: PathsConfig,
  nowMs: number,
  pauseMinutes: number,
  probe: (() => Promise<UsageLimitCheck>) | null,
): Promise<CloudGate> {
  const existingState = loadRunnerState(paths);
  const existingPauseMs = existingState?.rateLimitPausedUntil ? Date.parse(existingState.rateLimitPausedUntil) : Number.NaN;
  if (existingState && Number.isFinite(existingPauseMs) && existingPauseMs > nowMs) {
    return {
      paused: true,
      pausedUntil: existingState.rateLimitPausedUntil,
      reason: existingState.pauseReason ?? "Active rate-limit pause window",
      lastUsagePct: existingState.lastUsagePct,
      storedPause: true,
      existingState,
      usage: null,
    };
  }
  const usage = probe ? await probe() : null;
  if (usage && !usage.allowed) {
    const resetMs = usage.resetsAt ? Date.parse(usage.resetsAt) : Number.NaN;
    return {
      paused: true,
      pausedUntil:
        Number.isFinite(resetMs) && resetMs > nowMs ? usage.resetsAt : new Date(nowMs + pauseMinutes * 60_000).toISOString(),
      reason: usage.reason ?? "Usage threshold exceeded",
      lastUsagePct: usage.maxPct,
      storedPause: false,
      existingState,
      usage,
    };
  }
  return {
    paused: false,
    pausedUntil: null,
    reason: null,
    lastUsagePct: usage?.maxPct ?? null,
    storedPause: false,
    existingState,
    usage,
  };
}

export async function runDailyContinuation(opts: {
  taskSlug?: string;
  execute?: boolean;
  backend?: BackendMode;
  autoStartLocal?: boolean;
  model?: string;
  localModel?: string;
  localBaseUrl?: string;
  pulseBase?: string;
  maxUtilPct?: number;
  fetchFn?: typeof fetch;
  nowMs?: number;
  defaultPauseMinutes?: number;
  dryRun?: boolean;
  paths?: PathsConfig;
  localRunner?: (prompt: string, tasks: ContinuousTask[]) => Promise<string>;
  /** Called once per due cloud tracker with that tracker's prompt. */
  cloudRunner?: (prompt: string, tasks: ContinuousTask[]) => Promise<string>;
  /** Follow-up lookup; defaults come from LIFEOS_CONTINUOUS_PROJECTS_FILE / _PROJECT_ROOTS. */
  projectsFile?: string;
  projectRoots?: string[];
  /** Set false to skip `git fetch` in follow-up mode. */
  fetchRemotes?: boolean;
  runGit?: GitRunner;
  concurrency?: number;
  budgetMs?: number;
  /** Raw LIFEOS_CONTINUOUS_TRACKER_TOOLS value; defaults to the environment. */
  trackerToolsRaw?: string;
  /** Raw LIFEOS_CONTINUOUS_ALLOWED_TOOLS value; defaults to the environment. */
  allowedToolsRaw?: string;
  userMcpServers?: Record<string, unknown>;
  hooksDir?: string;
}): Promise<{
  date: string;
  activeCount: number;
  unresolvedQuestions: number;
  digestPath: string;
  executed: boolean;
  backend: BackendMode;
  localTaskSlugs: string[];
  cloudTaskSlugs: string[];
  rateLimitPaused: boolean;
  rateLimitPausedUntil: string | null;
  lastUsagePct: number | null;
  pauseReason: string | null;
  /** Usage probe before the cloud agents (also in a dry run); null when none ran. */
  usage: UsageLimitCheck | null;
  plans: TaskPlan[];
  followUp: FollowUpResult;
  agentResults: AgentRunResult[];
  /** Configuration problems worth showing (e.g. invalid LIFEOS_CONTINUOUS_TRACKER_TOOLS). */
  warnings: string[];
  /** status, executor or privacy_tier changes since the previous run. */
  metaChanges: string[];
  /** Limits for the cloud agents, and the directories they may read besides their tracker's folder. */
  agentLimits: { agents: number; concurrency: number; perAgentMs: number; budgetMs: number; readDirs: string[] } | null;
  /**
   * Agents that failed without changing their tracker or did not update it, and a failed local run;
   * non-empty means exit 1. Cut-off agents are warnings only.
   */
  problems: string[];
  summary: string;
}> {
  const startedAt = Date.now();
  const paths = opts.paths ?? resolvePaths();
  const backend: BackendMode = opts.backend ?? "hybrid";
  const localBaseUrl = opts.localBaseUrl ?? process.env.LIFEOS_LOCAL_LLM_URL ?? DEFAULT_LOCAL_LLM_URL;
  const localModel = opts.localModel ?? process.env.LIFEOS_LOCAL_LLM_MODEL ?? DEFAULT_LOCAL_LLM_MODEL;
  const nowMs = opts.nowMs ?? Date.now();
  const pauseMinutes = opts.defaultPauseMinutes ?? DEFAULT_PAUSE_MINUTES;
  const projectsFile = opts.projectsFile ?? (process.env.LIFEOS_CONTINUOUS_PROJECTS_FILE || undefined);
  const projectRoots = opts.projectRoots ?? resolveProjectRoots();
  const concurrency = opts.concurrency ?? resolvePositiveInt(process.env.LIFEOS_CONTINUOUS_CONCURRENCY, DEFAULT_AGENT_CONCURRENCY);
  const budgetMs = opts.budgetMs ?? resolvePositiveInt(process.env.LIFEOS_CONTINUOUS_BUDGET_MS, DEFAULT_AGENT_BUDGET_MS);
  const model = opts.model || "sonnet";

  let allTasks = loadContinuousTasks(paths);
  if (opts.taskSlug) {
    allTasks = allTasks.filter((t) => t.slug === opts.taskSlug || t.id === opts.taskSlug);
  }
  const tasks = allTasks.filter((t) => t.status === "active");

  const date = new Date(nowMs).toISOString().slice(0, 10);
  const digestPath = join(paths.memoryDir, `daily-${date}.md`);
  const trackerToolsConfig = resolveTrackerTools(opts.trackerToolsRaw ?? process.env.LIFEOS_CONTINUOUS_TRACKER_TOOLS ?? "");
  const trackerTools = trackerToolsConfig.bySlug;
  const warnings: string[] = [];
  if (trackerToolsConfig.error) warnings.push(trackerToolsConfig.error);
  if (!opts.taskSlug) {
    const known = new Set(allTasks.map((t) => t.slug));
    for (const slug of Object.keys(trackerTools)) {
      if (!known.has(slug)) warnings.push(`LIFEOS_CONTINUOUS_TRACKER_TOOLS names unknown tracker "${slug}"`);
    }
  }
  const extraAllowed = resolveExtraAllowedTools(opts.allowedToolsRaw ?? process.env.LIFEOS_CONTINUOUS_ALLOWED_TOOLS ?? "");
  for (const rule of extraAllowed) {
    const why = auditToolRule(rule);
    if (why) warnings.push(`broad rule ${rule} in LIFEOS_CONTINUOUS_ALLOWED_TOOLS (every agent): ${why}`);
  }
  const plans = planContinuousTasks(allTasks, { today: date, backend, trackerTools });
  const history = readRunHistory(paths);
  const metaChanges = trackerMetaChanges(history, allTasks);

  if (tasks.length === 0) {
    return {
      date,
      activeCount: 0,
      unresolvedQuestions: 0,
      digestPath,
      executed: false,
      backend,
      localTaskSlugs: [],
      cloudTaskSlugs: [],
      rateLimitPaused: false,
      rateLimitPausedUntil: null,
      lastUsagePct: null,
      pauseReason: null,
      usage: null,
      plans,
      followUp: { items: [], pending: [], notes: [] },
      agentResults: [],
      warnings,
      metaChanges,
      agentLimits: null,
      problems: [],
      summary: "NO_ACTION",
    };
  }

  const agentPlans = plans.filter((p) => p.action === "agent");
  const agentTasks = agentPlans.map((p) => p.task);
  const localTasks = agentPlans.filter((p) => p.route === "local").map((p) => p.task);
  // Least recently attempted first (from runs.jsonl), then oldest last_run, then priority,
  // so a tracker cut off by the time budget goes first next day.
  const attempts = lastAgentAttempts(history);
  const priorityRank = (t: ContinuousTask) => (t.priority === "high" ? 0 : t.priority === "medium" ? 1 : 2);
  const cloudTasks = agentPlans
    .filter((p) => p.route === "cloud")
    .map((p) => p.task)
    .sort(
      (a, b) =>
        (attempts[a.slug] ?? "").localeCompare(attempts[b.slug] ?? "") ||
        (a.lastRunRecorded ?? "").localeCompare(b.lastRunRecorded ?? "") ||
        priorityRank(a) - priorityRank(b),
    );

  // Each agent gets at most its share of the budget, so one slow tracker cannot starve the rest.
  const slotMs =
    cloudTasks.length > 0
      ? Math.max(MIN_AGENT_TIMEOUT_MS, Math.floor(budgetMs / Math.ceil(cloudTasks.length / concurrency)))
      : 0;
  const agentLimits =
    cloudTasks.length > 0
      ? {
          agents: cloudTasks.length,
          concurrency,
          perAgentMs: slotMs,
          budgetMs,
          readDirs: [paths.userDir, ...resolveAgentReadDirs(projectsFile, projectRoots)].filter((d) => existsSync(d)),
        }
      : null;

  // MCP servers and hooks the agents will get; missing ones are worth a warning.
  if (cloudTasks.length > 0) {
    const named = mcpServersInRules([...extraAllowed, ...cloudTasks.flatMap((t) => trackerTools[t.slug] ?? [])]);
    if (named.length > 0) {
      const configured = opts.userMcpServers ?? loadUserMcpServers();
      for (const name of named) {
        if (!Object.prototype.hasOwnProperty.call(configured, name)) {
          warnings.push(`MCP server "${name}" is named in rules but not configured for this user; its tools are unavailable`);
        }
      }
    }
    for (const file of buildAgentSettings(opts.hooksDir ?? resolveHooksDir()).missing) {
      warnings.push(`agent hook ${file} not found; agents run without it`);
    }
  }

  // Fail-closed privacy boundary: never allow local-only tasks on --backend cloud.
  assertBackendAllowed(agentTasks, backend);

  // Follow-up mode never starts an agent and never edits a tracker.
  const followUp = await collectFollowUp(tasks, {
    nowMs,
    projectsFile,
    projectRoots,
    fetch: opts.fetchRemotes,
    runGit: opts.runGit,
  });

  const prompt = buildContinuationPrompt(agentTasks, paths);
  const unresolvedQuestions = tasks.reduce(
    (sum, t) => sum + t.openQuestions.filter((q) => !q.resolved).length,
    0,
  );

  let localOutput = "";
  let localError: string | null = null;
  let executed = false;
  let rateLimitPaused = false;
  let rateLimitPausedUntil: string | null = null;
  let lastUsagePct: number | null = null;
  let pauseReason: string | null = null;
  let usageCheck: UsageLimitCheck | null = null;
  const agentResults: AgentRunResult[] = [];
  const maxUtilPct = resolveMaxUtilPct(opts.maxUtilPct);
  // Pulse is asked only for a real run (no injected cloud runner, outside `bun test`) or when a
  // fetch or base URL is injected, so tests never reach the live Pulse. The clock is read at probe
  // time: with --execute the probe comes after the local phase.
  const probeUsage =
    opts.fetchFn || opts.pulseBase || (!opts.cloudRunner && process.env.NODE_ENV !== "test")
      ? () =>
          checkUsageLimits({ pulseBase: opts.pulseBase, maxUtilPct, fetchFn: opts.fetchFn, nowMs: opts.nowMs ?? Date.now() })
      : null;

  if (opts.dryRun && cloudTasks.length > 0) {
    // Same gate as a real run, read-only: shows whether the cloud agents would pause.
    const gate = await decideCloudGate(paths, nowMs, pauseMinutes, probeUsage);
    usageCheck = gate.usage;
    lastUsagePct = gate.lastUsagePct;
    rateLimitPaused = gate.paused;
    rateLimitPausedUntil = gate.pausedUntil;
    pauseReason = gate.reason;
  }

  if (opts.execute && !opts.dryRun) {
    if (localTasks.length > 0) {
      const snapshot = collectLocalSnapshot(localTasks);
      const localPrompt = [
        buildContinuationPrompt(localTasks, paths),
        "",
        "## Live Local Host Snapshot (Collected Locally — Zero Cloud Egress)",
        "",
        snapshot,
      ].join("\n");

      // A failing local run is recorded and must not stop the cloud agents.
      try {
        if (opts.localRunner) {
          localOutput = await opts.localRunner(localPrompt, localTasks);
        } else {
          localOutput = await withLocalLlmServer(
            { localBaseUrl, autoStartLocal: Boolean(opts.autoStartLocal) },
            () => runLocalLlm(localPrompt, { localBaseUrl, localModel }),
          );
        }
        executed = true;
      } catch (err) {
        localError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      }
    }

    if (cloudTasks.length > 0) {
      const gate = await decideCloudGate(paths, nowMs, pauseMinutes, probeUsage);
      const existingState = gate.existingState;
      usageCheck = gate.usage;
      lastUsagePct = gate.lastUsagePct;

      if (gate.paused) {
        rateLimitPaused = true;
        rateLimitPausedUntil = gate.pausedUntil;
        pauseReason = gate.reason;
        if (!gate.storedPause) {
          saveRunnerState(paths, {
            rateLimitPausedUntil,
            lastUsagePct,
            pauseReason,
            updatedAt: new Date(nowMs).toISOString(),
          });
        }
      } else {
        const readDirs = resolveAgentReadDirs(projectsFile, projectRoots);
        const deadline = startedAt + budgetMs;
        let stopLaunching = false;

        const results = await runWithConcurrency(cloudTasks, concurrency, async (task): Promise<AgentRunResult> => {
          const began = Date.now();
          if (stopLaunching) {
            return { slug: task.slug, status: "skipped", output: "", error: "rate limit hit earlier in this run", durationMs: 0 };
          }
          const remaining = deadline - began;
          if (!opts.cloudRunner && remaining < MIN_AGENT_TIMEOUT_MS) {
            return { slug: task.slug, status: "skipped", output: "", error: "time budget used up", durationMs: 0 };
          }
          const agentTimeoutMs = Math.min(slotMs, remaining);
          const invocation = buildAgentInvocation(task, paths, {
            model,
            readDirs,
            trackerTools,
            extraAllowed,
            userMcpServers: opts.userMcpServers,
            hooksDir: opts.hooksDir,
          });
          const trackerPrompt = buildContinuationPrompt([task], paths, {
            trackerPath: invocation.permissions.trackerPath,
            usesGws: invocation.permissions.allowedTools.some((r) => /^Bash\(\s*gws\b/.test(r)),
          });
          const rawPrompt =
            task.privacyTier === "cloud-redacted"
              ? [
                  trackerPrompt,
                  "",
                  "## Local Host Metadata Snapshot (Redacted — Zero Raw Secrets)",
                  "",
                  collectLocalSnapshot([task]),
                ].join("\n")
              : trackerPrompt;
          const cloudPrompt = redactSecretsForCloud(rawPrompt);
          const before = trackerStamp(task.filePath);
          try {
            const output = opts.cloudRunner
              ? await opts.cloudRunner(cloudPrompt, [task])
              : await runHeadlessClaude(invocation, cloudPrompt, agentTimeoutMs);
            const after = trackerStamp(task.filePath);
            if (after.mtimeMs === before.mtimeMs && after.lastRun === before.lastRun) {
              return {
                slug: task.slug,
                status: "no-update",
                output,
                error: "the tracker was not changed (same mtime and last_run)",
                durationMs: Date.now() - began,
              };
            }
            return { slug: task.slug, status: "ok", output, error: null, durationMs: Date.now() - began };
          } catch (err) {
            const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
            if (isRateLimitError(err)) {
              stopLaunching = true;
              return { slug: task.slug, status: "rate-limited", output: "", error: message, durationMs: Date.now() - began };
            }
            // Interrupted (timeout, max turns, non-zero exit) after it already updated its tracker:
            // a partial run that counts, reported as a warning rather than a problem.
            const after = trackerStamp(task.filePath);
            const changed = after.mtimeMs !== before.mtimeMs || after.lastRun !== before.lastRun;
            return {
              slug: task.slug,
              status: changed ? "cut-off" : "failed",
              output: "",
              error: message,
              durationMs: Date.now() - began,
            };
          }
        });
        agentResults.push(...results);

        if (results.some((r) => r.status === "ok" || r.status === "no-update" || r.status === "cut-off")) executed = true;
        for (const r of results.filter((x) => x.status === "cut-off")) {
          warnings.push(`agent ${r.slug} was cut off after updating its tracker (${r.error ?? "interrupted"}); partial run, not a problem`);
        }
        const limited = results.find((r) => r.status === "rate-limited");
        if (limited) {
          rateLimitPaused = true;
          rateLimitPausedUntil = new Date(nowMs + pauseMinutes * 60_000).toISOString();
          pauseReason = (limited.error ?? "rate limit").slice(0, 200);
          saveRunnerState(paths, {
            rateLimitPausedUntil,
            lastUsagePct,
            pauseReason,
            updatedAt: new Date(nowMs).toISOString(),
          });
        } else if (existingState?.rateLimitPausedUntil || lastUsagePct !== null) {
          saveRunnerState(paths, {
            rateLimitPausedUntil: null,
            lastUsagePct,
            pauseReason: null,
            updatedAt: new Date(nowMs).toISOString(),
          });
        }
      }
    }
  }

  const routeOf = (slug: string) => agentPlans.find((p) => p.task.slug === slug)?.route ?? null;
  const failedAgents = agentResults.filter((r) => r.status === "failed");
  const noUpdateAgents = agentResults.filter((r) => r.status === "no-update");
  const cutOffAgents = agentResults.filter((r) => r.status === "cut-off");
  const problems: string[] = [];
  if (failedAgents.length > 0) problems.push(`failed: ${failedAgents.map((r) => r.slug).join(", ")}`);
  if (noUpdateAgents.length > 0) problems.push(`did not update their tracker: ${noUpdateAgents.map((r) => r.slug).join(", ")}`);
  if (localError) problems.push(`local run failed for ${localTasks.map((t) => t.slug).join(", ")}: ${localError}`);

  const digest = [
    `---`,
    `date: ${date}`,
    `active_tasks: ${tasks.length}`,
    `unresolved_questions: ${unresolvedQuestions}`,
    `executed: ${executed}`,
    `backend: ${backend}`,
    `local_tasks: [${localTasks.map((t) => t.slug).join(", ")}]`,
    `cloud_tasks: [${cloudTasks.map((t) => t.slug).join(", ")}]`,
    `skipped_tasks: [${plans.filter((p) => p.action === "skip-cadence" || p.action === "skip-status").map((p) => p.task.slug).join(", ")}]`,
    `follow_up_only: [${plans.filter((p) => p.action === "follow-up-only").map((p) => p.task.slug).join(", ")}]`,
    `awaiting_approval: ${followUp.pending.length}`,
    `local_model: ${localModel}`,
    `rate_limit_paused: ${rateLimitPaused}`,
    ...(rateLimitPausedUntil ? [`rate_limit_paused_until: ${rateLimitPausedUntil}`] : []),
    ...(usageCheck ? [`usage_known: ${!usageCheck.unknown}`] : []),
    `---`,
    "",
    `# Continuous Tasks Daily Continuation — ${date}`,
    "",
    ...(problems.length > 0 ? ["## Problems (job exits 1)", "", ...problems.map((p) => `- ${p}`), ""] : []),
    "## Summary",
    ...tasks.map((t) => {
      const uq = t.openQuestions.filter((q) => !q.resolved).length;
      const route = routeOf(t.slug) ?? "no agent";
      return `- **${t.title}** (\`${t.slug}\`, \`${t.privacyTier}\` → **${route}**): ${t.tasksDone} done / ${t.tasksOpen} open, ${t.experimentsCount} experiments, ${uq} open questions (iter ${t.iteration})`;
    }),
    "",
    "## Plan",
    ...plans.map(formatPlanLine),
    ...(agentLimits ? ["", formatAgentLimits(agentLimits)] : []),
    "",
    ...(usageCheck ? ["## Usage", "", ...formatUsageCheck(usageCheck, maxUtilPct), ""] : []),
    ...(warnings.length > 0 ? ["## Warnings", "", ...warnings.map((w) => `- ${w}`), ""] : []),
    ...(metaChanges.length > 0 ? ["## Tracker Changes Since Last Run", "", ...metaChanges.map((c) => `- ${c}`), ""] : []),
    "## Awaiting Approval",
    "",
    ...formatFollowUp(followUp),
    "",
    ...(rateLimitPaused
      ? [
          "## Cloud Execution Paused (Usage / Rate Limit)",
          "",
          `- **Reason:** ${pauseReason ?? "Usage threshold exceeded"}`,
          ...(lastUsagePct !== null ? [`- **Last observed usage:** ${lastUsagePct}%`] : []),
          ...(rateLimitPausedUntil ? [`- **Paused until:** ${rateLimitPausedUntil}`] : []),
          "",
        ]
      : []),
    ...(localOutput
      ? [`## Local Sovereign Execution Output (${localModel} @ ${localBaseUrl})`, "", localOutput, ""]
      : []),
    ...(localError ? ["## Local Execution Error", "", `- ${localError}`, ""] : []),
    ...(agentResults.length > 0
      ? [
          `## Cloud Agent Runs (${model})`,
          "",
          ...agentResults.flatMap((r) => [
            `### ${r.slug}: ${r.status}${r.durationMs ? ` (${Math.round(r.durationMs / 1000)} s)` : ""}`,
            "",
            ...(r.error ? [`- **Error:** ${r.error}`, ""] : []),
            ...(r.output ? [r.output, ""] : []),
          ]),
        ]
      : []),
    "## Continuation Prompt",
    "",
    prompt,
    "",
  ].join("\n");

  if (!opts.dryRun) {
    mkdirSync(paths.memoryDir, { recursive: true });
    writeFileSync(digestPath, digest, "utf8");
    appendFileSync(
      join(paths.memoryDir, "runs.jsonl"),
      JSON.stringify({
        ts: new Date(nowMs).toISOString(),
        date,
        tasks: tasks.map((t) => t.slug),
        localTasks: localTasks.map((t) => t.slug),
        cloudTasks: cloudTasks.map((t) => t.slug),
        skippedTasks: plans.filter((p) => p.action === "skip-cadence").map((p) => p.task.slug),
        followUpOnly: plans.filter((p) => p.action === "follow-up-only").map((p) => p.task.slug),
        awaitingApproval: followUp.pending.map((i) => ({ app: i.app, branch: i.branch, ageDays: i.ageDays })),
        agentResults: agentResults.map((r) => ({ slug: r.slug, status: r.status, error: r.error })),
        localError,
        trackerMeta: Object.fromEntries(
          allTasks.map((t) => [t.slug, { status: t.status, executor: t.executor, privacyTier: t.privacyTier }]),
        ),
        backend,
        localModel: localTasks.length > 0 ? localModel : null,
        activeCount: tasks.length,
        unresolvedQuestions,
        executed,
        rateLimitPaused,
        rateLimitPausedUntil,
        lastUsagePct,
        pauseReason,
        usageUnknown: usageCheck?.unknown ?? null,
        digestPath,
      }) + "\n",
      "utf8",
    );
  }

  const okAgents = agentResults.filter((r) => r.status === "ok").length;
  const routeNote = rateLimitPaused
    ? ` [${opts.dryRun ? "would pause" : "paused"} until ${rateLimitPausedUntil ?? "later"}: ${pauseReason ?? "usage limit"}]`
    : executed
      ? ` [executed: ${localTasks.length} local, ${okAgents}/${cloudTasks.length} cloud agents ok${cutOffAgents.length ? `, ${cutOffAgents.length} cut off` : ""}${failedAgents.length ? `, ${failedAgents.length} failed` : ""}${noUpdateAgents.length ? `, ${noUpdateAgents.length} no-update` : ""}${usageCheck?.unknown ? ", usage unknown" : ""}]`
      : ` [brief ready: ${localTasks.length} local, ${cloudTasks.length} cloud]`;
  const skipped = plans.filter((p) => p.task.status === "active" && p.action !== "agent").length;
  const problemNote = problems.length > 0 ? ` PROBLEMS: ${problems.join("; ")}` : "";
  const summary = `Continuous tasks (${date}): ${tasks.length} active, ${agentTasks.length} due for an agent, ${skipped} without agent today, ${followUp.pending.length} branch(es) awaiting approval, ${unresolvedQuestions} open numbered questions${routeNote}${problemNote}`;

  return {
    date,
    activeCount: tasks.length,
    unresolvedQuestions,
    digestPath,
    executed,
    backend,
    localTaskSlugs: localTasks.map((t) => t.slug),
    cloudTaskSlugs: cloudTasks.map((t) => t.slug),
    rateLimitPaused,
    rateLimitPausedUntil,
    lastUsagePct,
    pauseReason,
    usage: usageCheck,
    plans,
    followUp,
    agentResults,
    warnings,
    metaChanges,
    agentLimits,
    problems,
    summary,
  };
}

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function parseBackendFlag(raw: string | undefined): BackendMode {
  if (!raw || raw === "hybrid") return "hybrid";
  if (raw === "local" || raw === "cloud") return raw;
  throw new Error(`Invalid --backend "${raw}". Expected: hybrid | local | cloud`);
}

async function main() {
  installSignalCleanup();
  const args = process.argv.slice(2);
  const cmd = args[0] || "status";
  const paths = resolvePaths();

  if (cmd === "status") {
    const tasks = loadContinuousTasks(paths);
    const runnerState = loadRunnerState(paths);
    if (args.includes("--json")) {
      console.log(JSON.stringify({ count: tasks.length, tasks, runnerState }, null, 2));
      return;
    }
    if (runnerState?.rateLimitPausedUntil && Date.parse(runnerState.rateLimitPausedUntil) > Date.now()) {
      console.log(
        `[PAUSED until ${runnerState.rateLimitPausedUntil}] ${runnerState.pauseReason ?? "usage limit"}${runnerState.lastUsagePct !== null ? ` (usage ${runnerState.lastUsagePct}%)` : ""}`,
      );
    }
    if (tasks.length === 0) {
      console.log(`No continuous trackers found in ${paths.continuousDir}`);
      return;
    }
    for (const t of tasks) {
      const uq = t.openQuestions.filter((q) => !q.resolved).length;
      console.log(
        `${t.slug.padEnd(32)} [${t.status}] (${t.privacyTier.padEnd(13)}) cadence=${t.cadence}${t.executor ? ` executor=${t.executor}` : ""} iter=${t.iteration} tasks=${t.tasksDone}/${t.tasksDone + t.tasksOpen} exp=${t.experimentsCount} q=${uq} last=${t.lastRun}`,
      );
    }
    return;
  }

  if (cmd === "prompt") {
    const slug = parseFlag(args, "--task");
    const tier = parseFlag(args, "--tier");
    let tasks = loadContinuousTasks(paths);
    if (slug) tasks = tasks.filter((t) => t.slug === slug || t.id === slug);
    if (tier) tasks = tasks.filter((t) => t.privacyTier === tier);
    console.log(buildContinuationPrompt(tasks, paths));
    return;
  }

  if (cmd === "run") {
    const res = await runDailyContinuation({
      taskSlug: parseFlag(args, "--task"),
      execute: args.includes("--execute"),
      backend: parseBackendFlag(parseFlag(args, "--backend")),
      autoStartLocal: args.includes("--auto-start-local"),
      model: parseFlag(args, "--model") || "sonnet",
      localModel: parseFlag(args, "--local-model"),
      localBaseUrl: parseFlag(args, "--local-url"),
      dryRun: args.includes("--dry-run"),
      fetchRemotes: !args.includes("--no-fetch"),
      paths,
    });
    const dryRun = args.includes("--dry-run");
    const lines = [res.summary];
    if (res.plans.length > 0) {
      lines.push(
        "",
        `Plan for ${res.date}${dryRun ? " (dry run: no agents started, no digest written)" : ""}:`,
        ...res.plans.map(formatPlanLine),
        ...(res.agentLimits ? [formatAgentLimits(res.agentLimits)] : []),
      );
    }
    if (res.activeCount > 0) {
      lines.push("", "Awaiting approval:", ...formatFollowUp(res.followUp));
    }
    if (dryRun && res.cloudTaskSlugs.length > 0) {
      lines.push(
        "",
        res.rateLimitPaused
          ? `Cloud agents would pause until ${res.rateLimitPausedUntil ?? "later"}: ${res.pauseReason ?? "usage limit"}`
          : "Cloud agents would start.",
        ...formatUsageCheck(res.usage, resolveMaxUtilPct()),
      );
    }
    for (const w of res.warnings) lines.push(`Warning: ${w}`);
    for (const c of res.metaChanges) lines.push(`Changed since last run: ${c}`);
    for (const r of res.agentResults.filter((a) => a.status !== "ok")) {
      lines.push(`Agent ${r.slug}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
    }
    console.log(lines.join("\n"));
    if (res.problems.length > 0) {
      // Pulse records the job as failed and shows stderr; the digest has the details.
      console.error(`continuous-tasks-daily problems: ${res.problems.join("; ")} (digest ${res.digestPath})`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "answer") {
    const slug = args[1];
    const codes = args.slice(2).join(" ").trim();
    if (!slug || !codes) {
      console.error('Usage: ContinuousRunner.ts answer <slug> "1a, 2c"');
      process.exit(1);
    }
    const { recorded } = recordAnswers(slug, codes, paths);
    for (const r of recorded) {
      console.log(`Recorded ${r.number}${r.letter} → ${r.choice}`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}. Use: status | prompt | run | answer`);
  process.exit(1);
}

if (import.meta.main) {
  withFinalCleanup(main).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
