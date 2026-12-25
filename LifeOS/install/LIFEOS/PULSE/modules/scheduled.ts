/**
 * scheduled — unified view of every recurring job LifeOS runs, wherever it runs.
 *
 * Five executors, one ledger:
 *
 *   pulse   — LifeOS Pulse cron jobs from PULSE.toml + PULSE.user.toml joined
 *             with last-run state from state.json.
 *   systemd — Linux `systemctl --user list-timers --all --output=json` timers
 *             with a 3s timeout and fail-soft fallback on non-Linux hosts.
 *   local   — launchd on macOS. Registry from `LIFEOS/TOOLS/Services.ts`
 *             joined against live `launchctl` state.
 *   arbol   — Cloudflare Workers cron triggers from wrangler configs.
 *   hermes  — Sidecar scheduler jobs and process liveness.
 *
 * Read-only collectors: they report state and never install, start, or stop anything.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { allServices, cadenceOf, findPlist, loadedLabels } from "../../TOOLS/Services.ts";
import { checkHermesHealth, type HermesHealth } from "../../HERMES/Health.ts";
import { loadConfig, readState, USER_CRON_PATH } from "../lib";

const HOME = homedir();
const DEFAULT_PULSE_DIR = join(HOME, ".claude", "LIFEOS", "PULSE");
const ARBOL_WORKERS = join(HOME, ".claude/LIFEOS/USER/CUSTOMIZATIONS/ARBOL/Workers");
const HERMES_HOME = process.env.HERMES_HOME || join(HOME, ".hermes");
const SYSTEMD_TIMEOUT_MS = 3_000;

export type Executor = "local" | "systemd" | "pulse" | "arbol" | "hermes";
export type JobState = "running" | "installed" | "available" | "unknown";

export interface ScheduledJob {
  id: string;
  title: string;
  executor: Executor;
  cadence: string;
  state: JobState;
  purpose?: string;
  category?: string;
  /** Last observed activity, when the executor exposes one. */
  lastRun?: string;
  /** Next scheduled run timestamp (ISO-8601), when exposed by executor. */
  nextRun?: string;
  /** Raw cron or timer schedule expression when available. */
  schedule?: string;
  /** Whether the job is enabled in configuration. */
  enabled?: boolean;
  /** Config origin for Pulse jobs ("system" | "user"). */
  source?: "system" | "user";
  /** Validation error if a schedule expression was rejected. */
  scheduleError?: string;
}

// ── local (launchd) ──────────────────────────────────────────────────────────

function localJobs(): ScheduledJob[] {
  try {
    const loaded = loadedLabels();
    return allServices().map((svc) => {
      const plist = findPlist(svc.label);
      const jobState: JobState = loaded.has(svc.label)
        ? "running"
        : plist?.installed
          ? "installed"
          : "available";
      return {
        id: svc.label,
        title: svc.title,
        executor: "local" as const,
        cadence: plist ? cadenceOf(plist.path) : "—",
        state: jobState,
        purpose: svc.purpose,
        category: svc.category,
      };
    });
  } catch {
    return [];
  }
}

// ── systemd (Linux user timers) ──────────────────────────────────────────────

interface SystemdTimerJson {
  next?: number | null;
  left?: number | null;
  last?: number | null;
  passed?: number | null;
  unit?: string;
  activates?: string;
}

function systemdTimestampToIso(raw: unknown): string | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  // systemd JSON reports epoch timestamps in microseconds (e.g. 1.7e15).
  // Handle milliseconds (1e12..1e14) or seconds (1e9..1e11) gracefully too.
  let ms: number;
  if (raw >= 1e14) {
    ms = Math.floor(raw / 1000);
  } else if (raw >= 1e11) {
    ms = Math.floor(raw);
  } else if (raw >= 1e8) {
    ms = Math.floor(raw * 1000);
  } else {
    return undefined;
  }
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function describeSystemdCadence(entry: SystemdTimerJson, nextIso?: string, lastIso?: string): string {
  if (nextIso && lastIso) {
    const diffMin = Math.round((Date.parse(nextIso) - Date.parse(lastIso)) / 60_000);
    if (diffMin > 0 && diffMin < 60) return `every ${diffMin}m`;
    if (diffMin >= 60 && diffMin < 1440 && diffMin % 60 === 0) return `every ${diffMin / 60}h`;
    if (diffMin >= 1400 && diffMin <= 1480) return "daily";
    if (diffMin >= 10_000 && diffMin <= 10_200) return "weekly";
  }
  return nextIso ? "systemd timer" : "inactive timer";
}

export function parseSystemdTimersJson(raw: string): ScheduledJob[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const jobs: ScheduledJob[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const entry = item as SystemdTimerJson;
    const unit = typeof entry.unit === "string" ? entry.unit.trim() : "";
    const activates = typeof entry.activates === "string" ? entry.activates.trim() : "";
    const id = unit || activates;
    if (!id) continue;

    const nextRun = systemdTimestampToIso(entry.next);
    const lastRun = systemdTimestampToIso(entry.last);
    const title = (activates || unit).replace(/\.(service|timer)$/, "");

    jobs.push({
      id,
      title,
      executor: "systemd",
      cadence: describeSystemdCadence(entry, nextRun, lastRun),
      state: nextRun ? "running" : "installed",
      purpose: activates ? `systemd user timer -> ${activates}` : "systemd user timer",
      category: "systemd",
      lastRun,
      nextRun,
      enabled: Boolean(nextRun),
    });
  }

  return jobs.sort((a, b) => a.id.localeCompare(b.id));
}

export interface SystemdUserJobsOptions {
  /** Override platform check or command execution for hermetic tests. */
  exec?: () => { ok: boolean; stdout: string };
  timeoutMs?: number;
}

function systemdUserJobs(opts?: SystemdUserJobsOptions): ScheduledJob[] {
  if (opts?.exec) {
    try {
      const res = opts.exec();
      if (!res.ok) return [];
      return parseSystemdTimersJson(res.stdout);
    } catch {
      return [];
    }
  }

  if (process.platform !== "linux") return [];

  const systemctl = Bun.which("systemctl");
  if (!systemctl) return [];

  try {
    const proc = Bun.spawnSync(
      [systemctl, "--user", "list-timers", "--all", "--output=json"],
      {
        stdout: "pipe",
        stderr: "pipe",
        timeout: Math.max(500, opts?.timeoutMs ?? SYSTEMD_TIMEOUT_MS),
      },
    );
    if (proc.exitCode !== 0) return [];
    const stdout = new TextDecoder("utf-8", { fatal: false }).decode(proc.stdout);
    return parseSystemdTimersJson(stdout);
  } catch {
    return [];
  }
}

// ── pulse (PULSE.toml + PULSE.user.toml cron jobs) ───────────────────────────

/** Render a cron expression as something readable without lying about it. */
export function describeCron(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts;
  if (min === "*" && hour === "*" && dom === "*" && mon === "*" && dow === "*") return "every minute";
  if (min!.startsWith("*/") && hour === "*") return `every ${min!.slice(2)}m`;
  if (hour!.startsWith("*/") && dom === "*") return `every ${hour!.slice(2)}h`;
  if (min !== "*" && hour === "*") return "hourly";
  if (min !== "*" && hour !== "*" && dom === "*" && mon === "*" && dow === "*") {
    return `daily ${hour!.padStart(2, "0")}:${min!.padStart(2, "0")}`;
  }
  if (min !== "*" && hour !== "*" && dom === "*" && mon === "*" && dow !== "*") {
    return `weekly (dow ${dow}) ${hour!.padStart(2, "0")}:${min!.padStart(2, "0")}`;
  }
  return expr;
}

export interface PulseCronJobsOptions {
  userPath?: string;
  statePath?: string;
}

async function pulseCronJobs(
  daemonDir?: string,
  opts?: PulseCronJobsOptions,
): Promise<ScheduledJob[]> {
  const dir = daemonDir || process.env.LIFEOS_PULSE_DIR || DEFAULT_PULSE_DIR;
  const systemToml = join(dir, "PULSE.toml");
  if (!existsSync(systemToml)) return [];

  try {
    const config = await loadConfig(dir, opts?.userPath ?? USER_CRON_PATH);
    const statePath = opts?.statePath ?? join(dir, "state", "state.json");
    const state = await readState(statePath);

    return config.jobs.map((job) => {
      const js = state.jobs[job.name];
      const lastRun =
        js && typeof js.lastRun === "number" && js.lastRun > 0
          ? new Date(js.lastRun).toISOString()
          : undefined;
      const jobState: JobState = job.scheduleError
        ? "unknown"
        : job.enabled
          ? "running"
          : "installed";

      return {
        id: job.name,
        title: job.name,
        executor: "pulse" as const,
        cadence: job.scheduleError ? "invalid schedule" : describeCron(job.schedule),
        schedule: job.schedule,
        state: jobState,
        purpose:
          job.type === "claude"
            ? `Pulse claude job (${job.model ?? "default"})`
            : "Pulse script job",
        category: job.type,
        lastRun,
        enabled: job.enabled,
        source: job._source,
        scheduleError: job.scheduleError,
      };
    });
  } catch {
    return [];
  }
}

// ── arbol (Cloudflare) ───────────────────────────────────────────────────────

/** Strip comments/trailing commas so a .jsonc parses as JSON. */
function parseJsonc(text: string): unknown {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(stripped);
}

function arbolJobs(): ScheduledJob[] {
  if (!existsSync(ARBOL_WORKERS)) return [];
  const out: ScheduledJob[] = [];
  for (const dir of readdirSync(ARBOL_WORKERS)) {
    for (const name of ["wrangler.jsonc", "wrangler.json"]) {
      const cfg = join(ARBOL_WORKERS, dir, name);
      if (!existsSync(cfg)) continue;
      try {
        const parsed = parseJsonc(readFileSync(cfg, "utf8")) as {
          name?: string;
          triggers?: { crons?: string[] };
        };
        const crons = parsed.triggers?.crons ?? [];
        if (!crons.length) break;
        out.push({
          id: parsed.name || dir,
          title: dir.replace(/^_[AFP]_/, "").replace(/_/g, " ").toLowerCase(),
          executor: "arbol",
          cadence: crons.map(describeCron).join(", "),
          schedule: crons[0],
          state: "running",
          purpose: `Cloudflare cron — ${crons.join(", ")}`,
          category: dir.startsWith("_F_") ? "flow" : dir.startsWith("_P_") ? "pipeline" : "action",
        });
      } catch {
        out.push({
          id: dir,
          title: dir,
          executor: "arbol",
          cadence: "?",
          state: "unknown",
          purpose: "wrangler config could not be parsed",
        });
      }
      break;
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ── hermes (sidecar) ─────────────────────────────────────────────────────────

function hermesJobs(): ScheduledJob[] {
  const jobsFile = join(HERMES_HOME, "cron", "jobs.json");
  if (!existsSync(jobsFile)) return [];
  try {
    const raw = parseJsonc(readFileSync(jobsFile, "utf8")) as
      | { jobs?: Record<string, unknown>[] }
      | Record<string, unknown>[];
    const list = Array.isArray(raw) ? raw : (raw.jobs ?? []);
    return list.map((j) => {
      const job = j as {
        id?: string;
        name?: string;
        prompt?: string;
        schedule?: string | { display?: string; expr?: string; minutes?: number };
        schedule_display?: string;
        interval?: string;
        enabled?: boolean;
        no_agent?: boolean;
      };
      const rawExpr =
        typeof job.schedule === "string"
          ? job.schedule
          : job.schedule?.expr;
      const cadence =
        typeof job.schedule === "string"
          ? describeCron(job.schedule)
          : job.schedule_display ||
            job.schedule?.display ||
            (job.schedule?.expr ? describeCron(job.schedule.expr) : "") ||
            (job.schedule?.minutes ? `every ${job.schedule.minutes}m` : job.interval ?? "—");
      return {
        id: job.id || job.name || "job",
        title: job.name || job.prompt?.slice(0, 60) || "scheduled agent turn",
        executor: "hermes" as const,
        cadence,
        schedule: rawExpr,
        state: (job.enabled === false ? "installed" : "running") as JobState,
        purpose: job.prompt?.slice(0, 160),
        category: job.no_agent ? "script" : "agent",
      };
    });
  } catch {
    return [];
  }
}

function hermesHealth(): HermesHealth | null {
  try {
    return checkHermesHealth();
  } catch {
    return null;
  }
}

function hermesTicker(): { present: boolean; lastBeat?: string } {
  const beat = join(HERMES_HOME, "cron", "ticker_last_success");
  if (!existsSync(beat)) return { present: existsSync(join(HERMES_HOME, "cron")) };
  try {
    return { present: true, lastBeat: statSync(beat).mtime.toISOString() };
  } catch {
    return { present: true };
  }
}

// ── collector exports ────────────────────────────────────────────────────────

export {
  localJobs,
  systemdUserJobs,
  pulseCronJobs,
  arbolJobs,
  hermesJobs,
  hermesTicker,
  hermesHealth,
};
export type { HermesHealth };
