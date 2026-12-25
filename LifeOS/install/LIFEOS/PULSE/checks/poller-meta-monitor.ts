#!/usr/bin/env bun
/**
 * poller-meta-monitor — watches configured Pulse cron jobs for silent failure.
 *
 * Pulse skips jobs after repeated consecutive failures. This meta-monitor
 * loads the merged job list from PULSE.toml + PULSE.user.toml (mirroring
 * PULSE/lib.ts loadConfig / parseConfigToml) and inspects state.jobs[name]
 * in state/state.json. It emits:
 *   "NO_ACTION"     — all enabled monitored jobs are healthy
 *   "<alert text>"  — one or more jobs are stale (> 3x interval) or failing (>= 3 failures)
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Normalize env path vars that a parent runner may inject unexpanded.
for (const key of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const val = process.env[key];
  if (val && /^\$\{?HOME\}?(\/|$)/.test(val)) {
    process.env[key] = val.replace(/^\$\{?HOME\}?/, process.env.HOME ?? homedir());
  }
}

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = process.env.LIFEOS_DIR || join(HOME, ".claude", "LIFEOS");
const DEFAULT_PULSE_DIR = join(LIFEOS_DIR, "PULSE");
const DEFAULT_USER_TOML = join(LIFEOS_DIR, "USER", "CONFIG", "PULSE.user.toml");
const DEFAULT_STATE_PATH = join(DEFAULT_PULSE_DIR, "state", "state.json");

export interface MonitoredJob {
  name: string;
  schedule: string;
  enabled: boolean;
  _source?: "system" | "user";
}

export interface JobStateEntry {
  lastRun?: number | string;
  lastSuccess?: number | string;
  lastResult?: string;
  consecutiveFailures?: number;
}

export interface MonitorStateInput {
  version?: number;
  startedAt?: number;
  jobs?: Record<string, JobStateEntry>;
}

export interface JobEvaluationIssue {
  job: string;
  reason: "stale" | "failing" | "never_succeeded";
  detail: string;
}

export interface EvaluateJobsOptions {
  selfJobName?: string;
  staleMultiplier?: number;
  failureThreshold?: number;
}

function resolveEnvVars(value: string): string {
  return value.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (_, name) => process.env[name] ?? "");
}

function resolveEnvVarsDeep<T>(value: T): T {
  if (typeof value === "string") return resolveEnvVars(value) as unknown as T;
  if (Array.isArray(value)) return value.map(resolveEnvVarsDeep) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveEnvVarsDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Parse a Pulse TOML document and expand `${VAR}` / `$VAR` references in string values.
 * Mirrors PULSE/lib.ts parseConfigToml() using Bun's built-in TOML parser.
 */
export function parseConfigToml(raw: string): Record<string, unknown> {
  return resolveEnvVarsDeep(Bun.TOML.parse(raw) as Record<string, unknown>);
}

function jobsFromParsed(parsed: Record<string, unknown>, source: "system" | "user"): MonitoredJob[] {
  const { job } = parsed as { job?: Array<Record<string, unknown>> };
  if (!Array.isArray(job)) return [];
  const out: MonitoredJob[] = [];
  for (const j of job) {
    if (!j || typeof j !== "object") continue;
    const name = typeof j.name === "string" ? j.name.trim() : "";
    const schedule = typeof j.schedule === "string" ? j.schedule.trim() : "";
    if (!name || !schedule) continue;
    out.push({
      name,
      schedule,
      enabled: typeof j.enabled === "boolean" ? j.enabled : true,
      _source: source,
    });
  }
  return out;
}

/**
 * Load and merge jobs from PULSE.toml (system) and PULSE.user.toml (user overrides by name).
 * Mirrors PULSE/lib.ts loadConfig().
 */
export function loadJobsConfig(
  pulseDir = DEFAULT_PULSE_DIR,
  userTomlPath = DEFAULT_USER_TOML,
): MonitoredJob[] {
  const systemPath = join(pulseDir, "PULSE.toml");
  let systemJobs: MonitoredJob[] = [];
  if (existsSync(systemPath)) {
    try {
      systemJobs = jobsFromParsed(parseConfigToml(readFileSync(systemPath, "utf-8")), "system");
    } catch {
      systemJobs = [];
    }
  }

  let userJobs: MonitoredJob[] = [];
  if (existsSync(userTomlPath)) {
    try {
      userJobs = jobsFromParsed(parseConfigToml(readFileSync(userTomlPath, "utf-8")), "user");
    } catch {
      userJobs = [];
    }
  }

  const userByName = new Map(userJobs.map((j) => [j.name, j]));
  const overridden = new Set<string>();
  const merged: MonitoredJob[] = [];

  for (const sys of systemJobs) {
    const ov = userByName.get(sys.name);
    if (ov) {
      overridden.add(sys.name);
      merged.push(ov);
    } else {
      merged.push(sys);
    }
  }

  for (const usr of userJobs) {
    if (!overridden.has(usr.name)) merged.push(usr);
  }

  return merged;
}

export function loadPulseState(statePath = DEFAULT_STATE_PATH): MonitorStateInput {
  if (!existsSync(statePath)) return { version: 1, jobs: {} };
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf-8")) as MonitorStateInput;
    return parsed && typeof parsed === "object" ? parsed : { version: 1, jobs: {} };
  } catch {
    return { version: 1, jobs: {} };
  }
}

/**
 * Approximate the expected interval in milliseconds for a 5-field cron schedule.
 */
export function parseCronToIntervalMs(cron: string): number {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return 24 * 60 * 60 * 1000;
  const [minPart, hourPart, domPart, , dowPart] = parts;

  // Every minute: "* * * * *"
  if (minPart === "*" && hourPart === "*" && domPart === "*" && dowPart === "*") {
    return 60 * 1000;
  }

  // Every M minutes: "*/M * * * *"
  const minStep = /^\*\/(\d+)$/.exec(minPart);
  if (minStep && hourPart === "*") {
    const mins = Math.max(1, Number(minStep[1]));
    return mins * 60 * 1000;
  }

  // Multiple minutes per hour: "0,30 * * * *"
  if (/^\d+(,\d+)+$/.test(minPart) && hourPart === "*") {
    const count = minPart.split(",").length;
    return Math.round((60 / count) * 60 * 1000);
  }

  // Every N hours: "0 */N * * *"
  const hourStep = /^\*\/(\d+)$/.exec(hourPart);
  if (hourStep) {
    const hours = Math.max(1, Number(hourStep[1]));
    return hours * 60 * 60 * 1000;
  }

  // Hourly: "15 * * * *"
  if (/^\d+$/.test(minPart) && hourPart === "*") {
    return 60 * 60 * 1000;
  }

  // Specific hours list: "0 8,20 * * *"
  if (/^\d+(,\d+)+$/.test(hourPart) && domPart === "*" && dowPart === "*") {
    const count = hourPart.split(",").length;
    return Math.round((24 / count) * 60 * 60 * 1000);
  }

  // Monthly: specific day of month
  if (/^\d+$/.test(domPart)) {
    return 31 * 24 * 60 * 60 * 1000;
  }

  // Weekly: specific day of week
  if (dowPart !== "*") {
    return 7 * 24 * 60 * 60 * 1000;
  }

  // Daily: "M H * * *"
  return 24 * 60 * 60 * 1000;
}

function toEpochMs(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function formatDuration(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 120) return `${mins}m`;
  const hours = Math.round(ms / 3_600_000);
  return `${hours}h`;
}

export function evaluateJobs(
  jobs: MonitoredJob[],
  state: MonitorStateInput,
  nowMs = Date.now(),
  opts?: EvaluateJobsOptions,
): JobEvaluationIssue[] {
  const selfJobName = opts?.selfJobName ?? "poller-meta-monitor";
  const staleMultiplier = opts?.staleMultiplier ?? 3;
  const failureThreshold = opts?.failureThreshold ?? 3;
  const jobsState = state?.jobs ?? {};
  const issues: JobEvaluationIssue[] = [];

  for (const job of jobs) {
    if (!job.enabled) continue;
    if (!job.name || job.name === selfJobName) continue;
    if (!job.schedule) continue;

    const jobState = jobsState[job.name];
    if (!jobState) {
      // Never run yet since being scheduled — tolerate initial warm-up.
      continue;
    }

    const expectedIntervalMs = parseCronToIntervalMs(job.schedule);
    const toleranceMs = staleMultiplier * expectedIntervalMs;
    const lastMs = toEpochMs(jobState.lastSuccess) ?? toEpochMs(jobState.lastRun);

    if (lastMs === null) {
      issues.push({
        job: job.name,
        reason: "never_succeeded",
        detail: `${job.name}: no valid lastRun timestamp recorded`,
      });
    } else {
      const sinceMs = nowMs - lastMs;
      if (sinceMs > toleranceMs) {
        issues.push({
          job: job.name,
          reason: "stale",
          detail: `${job.name}: last run ${formatDuration(sinceMs)} ago (expected every ${formatDuration(expectedIntervalMs)})`,
        });
      }
    }

    const failures = jobState.consecutiveFailures ?? 0;
    if (failures >= failureThreshold) {
      const lastResult = jobState.lastResult ?? "error";
      issues.push({
        job: job.name,
        reason: "failing",
        detail: `${job.name}: ${failures} consecutive failures (lastResult=${lastResult})`,
      });
    }
  }

  return issues;
}

export function formatMonitorOutput(issues: JobEvaluationIssue[]): string {
  if (issues.length === 0) return "NO_ACTION";
  const lines = [
    `Pulse meta-monitor: ${issues.length} job health issue(s) detected:`,
    "",
    ...issues.map((i) => `  - ${i.detail}`),
    "",
    "Investigate silent or repeatedly failing scheduled jobs.",
  ];
  return lines.join("\n");
}

export async function runMetaMonitor(opts?: {
  pulseDir?: string;
  userTomlPath?: string;
  statePath?: string;
  nowMs?: number;
}): Promise<{ output: string; issues: JobEvaluationIssue[] }> {
  const pulseDir = opts?.pulseDir ?? DEFAULT_PULSE_DIR;
  const userTomlPath = opts?.userTomlPath ?? DEFAULT_USER_TOML;
  const statePath = opts?.statePath ?? DEFAULT_STATE_PATH;
  const nowMs = opts?.nowMs ?? Date.now();

  const jobs = loadJobsConfig(pulseDir, userTomlPath);
  const state = loadPulseState(statePath);
  const issues = evaluateJobs(jobs, state, nowMs);
  return { output: formatMonitorOutput(issues), issues };
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  runMetaMonitor()
    .then(({ output }) => console.log(output))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
