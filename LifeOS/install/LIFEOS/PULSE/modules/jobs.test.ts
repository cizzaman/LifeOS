import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearNotificationSinksForTest, queryOpsEvents, registerNotificationSink } from "../lib/ops-events";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  computeDayScheduleMinutes,
  handleRequest,
  pruneJobRuns,
  queryJobRuns,
  recordJobRun,
  sanitizeJobSummary,
} from "./jobs";
import { parseSystemdTimersJson, pulseCronJobs, systemdUserJobs } from "./scheduled";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_PULSE_TOML = `
[modules]
jobs = true

[[job]]
name = "healthcheck"
schedule = "*/5 * * * *"
type = "script"
command = "echo ok"
output = "log"
enabled = true

[[job]]
name = "runtime-backup"
schedule = "30 3 * * *"
type = "script"
command = "echo backup"
output = "log"
enabled = true
`;

afterEach(() => {
  clearNotificationSinksForTest();
  resetReadOnlyForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scheduled.ts collectors (systemd --user + pulse cron)", () => {
  test("parses systemd --user list-timers JSON safely and fails soft on errors", () => {
    const sampleJson = JSON.stringify([
      {
        next: 1_797_408_000_000_000, // microseconds
        last: 1_797_321_600_000_000,
        unit: "lifeos-backup.timer",
        activates: "lifeos-backup.service",
      },
      {
        next: null,
        last: null,
        unit: "inactive-job.timer",
        activates: "inactive-job.service",
      },
    ]);

    const parsed = parseSystemdTimersJson(sampleJson);
    expect(parsed.length).toBe(2);
    const active = parsed.find((j) => j.id === "lifeos-backup.timer")!;
    expect(active.executor).toBe("systemd");
    expect(active.state).toBe("running");
    expect(active.cadence).toBe("daily");
    expect(active.nextRun).toBeDefined();
    expect(active.lastRun).toBeDefined();

    const inactive = parsed.find((j) => j.id === "inactive-job.timer")!;
    expect(inactive.state).toBe("installed");

    // Fail-soft on invalid JSON or failing exec
    expect(parseSystemdTimersJson("not json")).toEqual([]);
    expect(systemdUserJobs({ exec: () => ({ ok: false, stdout: "" }) })).toEqual([]);
    expect(
      systemdUserJobs({
        exec: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual([]);
  });

  test("pulseCronJobs loads PULSE.toml + PULSE.user.toml and joins state.json lastRun", async () => {
    const daemonDir = makeTempDir("lifeos-test-daemon-");
    const stateDir = join(daemonDir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(daemonDir, "PULSE.toml"), SAMPLE_PULSE_TOML, "utf-8");
    const lastRunMs = Date.parse("2026-12-16T03:30:00.000Z");
    writeFileSync(
      join(stateDir, "state.json"),
      JSON.stringify({
        version: 1,
        startedAt: lastRunMs,
        jobs: {
          "runtime-backup": { lastRun: lastRunMs, lastResult: "ok", consecutiveFailures: 0 },
        },
      }),
      "utf-8",
    );

    const userToml = join(daemonDir, "PULSE.user.toml");
    writeFileSync(
      userToml,
      `[[job]]\nname = "custom-user-job"\nschedule = "0 8 * * *"\ntype = "script"\ncommand = "echo hi"\noutput = "log"\nenabled = true\n`,
      "utf-8",
    );

    const jobs = await pulseCronJobs(daemonDir, {
      userPath: userToml,
      statePath: join(stateDir, "state.json"),
    });
    expect(jobs.length).toBe(3);
    const backup = jobs.find((j) => j.id === "runtime-backup")!;
    expect(backup.executor).toBe("pulse");
    expect(backup.lastRun).toBe("2026-12-16T03:30:00.000Z");
    expect(backup.source).toBe("system");

    const custom = jobs.find((j) => j.id === "custom-user-job")!;
    expect(custom.source).toBe("user");
    expect(custom.cadence).toBe("daily 08:00");
  });
});

describe("jobs module API, run history, and safe PULSE.user.toml overrides", () => {
  test("computes 24h day schedule minutes and flags dense schedules (>48/day)", () => {
    expect(computeDayScheduleMinutes("30 3 * * *")).toEqual([210]);
    const every5m = computeDayScheduleMinutes("*/5 * * * *");
    expect(every5m.length).toBe(288);
    expect(computeDayScheduleMinutes("not a cron")).toEqual([]);
  });

  test("records job runs with sanitized 200-char summaries, emits ops_events & notification on failure, and prunes after 30d", () => {
    const stateDir = makeTempDir("lifeos-test-jobs-state-");
    const notices: string[] = [];
    registerNotificationSink((n) => {
      notices.push(`${n.category}:${n.source}`);
    });

    const sanitized = sanitizeJobSummary(
      `Failed with Bearer super_secret_token_xyz and api_key=abc123 ${"x".repeat(300)}`,
    );
    expect(sanitized!.length).toBeLessThanOrEqual(200);
    expect(sanitized!).not.toContain("super_secret_token_xyz");
    expect(sanitized!).not.toContain("abc123");

    const now = new Date("2026-12-16T12:00:00Z");
    const oldStart = new Date("2026-10-01T12:00:00Z").toISOString();

    recordJobRun(
      {
        jobName: "healthcheck",
        executor: "pulse",
        startedAt: oldStart,
        finishedAt: oldStart,
        status: "ok",
        durationMs: 42,
        exitCode: 0,
        summary: "all ok",
      },
      { stateDir },
    );

    recordJobRun(
      {
        jobName: "runtime-backup",
        executor: "pulse",
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        status: "error",
        durationMs: 500,
        exitCode: 2,
        summary: "Backup failed with token=secret_value_here",
      },
      { stateDir },
    );

    const recent = queryJobRuns({ days: 7, stateDir, now });
    expect(recent.length).toBe(1);
    expect(recent[0]!.job_name).toBe("runtime-backup");
    expect(recent[0]!.summary).not.toContain("secret_value_here");
    expect(notices).toEqual(["cron_failed:runtime-backup"]);

    const ops = queryOpsEvents({ eventType: "job.failed", stateDir });
    expect(ops.length).toBe(1);

    const pruned = pruneJobRuns(30, stateDir, now);
    expect(pruned).toBe(1);
  });

  test("serves GET /api/scheduled, GET /api/jobs, POST /api/jobs/:name/run, and PATCH /api/jobs/:name/schedule safely", async () => {
    const daemonDir = makeTempDir("lifeos-test-jobs-api-");
    const stateDir = join(daemonDir, "state");
    mkdirSync(stateDir, { recursive: true });

    const systemTomlPath = join(daemonDir, "PULSE.toml");
    const userTomlPath = join(daemonDir, "PULSE.user.toml");
    writeFileSync(systemTomlPath, SAMPLE_PULSE_TOML, "utf-8");
    // Pre-existing PULSE.user.toml with env var placeholder that MUST stay untouched
    writeFileSync(
      userTomlPath,
      `[modules]\nsyslog = false\n\n[notifications.ntfy]\ntopic = "\${NTFY_TOPIC}"\n`,
      "utf-8",
    );

    const opts = {
      stateDir,
      daemonDir,
      userTomlPath,
      stateJsonPath: join(stateDir, "state.json"),
      includeLocal: false,
      includeArbol: false,
      includeHermes: false,
      systemdOpts: {
        exec: () => ({
          ok: true,
          stdout: JSON.stringify([
            {
              next: 1_797_408_000_000_000,
              last: 1_797_321_600_000_000,
              unit: "sample.timer",
              activates: "sample.service",
            },
          ]),
        }),
      },
      runJob: async (job: { name: string }) => ({
        status: "ok" as const,
        exitCode: 0,
        summary: `ran ${job.name} cleanly`,
      }),
    };

    // GET /api/scheduled
    const schedRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/scheduled"),
      "/api/scheduled",
      opts,
    );
    expect(schedRes!.status).toBe(200);
    const schedBody = (await schedRes!.json()) as {
      jobs: Array<{ id: string; executor: string }>;
      daySchedule: Array<{ id: string; dense: boolean; runsPerDay: number }>;
      executors: Record<string, number>;
    };
    expect(schedBody.executors.pulse).toBe(2);
    expect(schedBody.executors.systemd).toBe(1);
    expect(schedBody.daySchedule.find((d) => d.id === "healthcheck")!.dense).toBe(true);

    // POST /api/jobs/healthcheck/run
    const runRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/healthcheck/run", { method: "POST" }),
      "/api/jobs/healthcheck/run",
      opts,
    );
    expect(runRes!.status).toBe(200);
    const runBody = (await runRes!.json()) as { ok: boolean; status: string; runId: number };
    expect(runBody.ok).toBe(true);
    expect(runBody.status).toBe("ok");
    expect(runBody.runId).toBeGreaterThan(0);

    // GET /api/jobs/runs
    const runsRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/runs?name=healthcheck&days=7"),
      "/api/jobs/runs",
      opts,
    );
    const runsBody = (await runsRes!.json()) as { runs: Array<{ job_name: string }>; count: number };
    expect(runsBody.count).toBe(1);
    expect(runsBody.runs[0]!.job_name).toBe("healthcheck");

    // PATCH invalid cron -> 400
    const badPatch = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/runtime-backup/schedule", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schedule: "*/0 * * * *" }),
      }),
      "/api/jobs/runtime-backup/schedule",
      opts,
    );
    expect(badPatch!.status).toBe(400);

    // PATCH valid cron -> writes ONLY to PULSE.user.toml, preserves PULSE.toml and ${NTFY_TOPIC}
    const okPatch = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/runtime-backup/schedule", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schedule: "15 4 * * *", enabled: true }),
      }),
      "/api/jobs/runtime-backup/schedule",
      opts,
    );
    expect(okPatch!.status).toBe(200);
    expect(readFileSync(systemTomlPath, "utf-8")).toBe(SAMPLE_PULSE_TOML);
    const userContent = readFileSync(userTomlPath, "utf-8");
    expect(userContent).toContain("15 4 * * *");
    expect(userContent).toContain("${NTFY_TOPIC}");

    // Read-only mode blocks both POST /run and PATCH /schedule
    enableReadOnly(15, "tester");
    const blockedRun = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/healthcheck/run", { method: "POST" }),
      "/api/jobs/healthcheck/run",
      opts,
    );
    expect(blockedRun!.status).toBe(403);

    const blockedPatch = await handleRequest(
      new Request("http://127.0.0.1:31337/api/jobs/runtime-backup/schedule", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ schedule: "0 5 * * *" }),
      }),
      "/api/jobs/runtime-backup/schedule",
      opts,
    );
    expect(blockedPatch!.status).toBe(403);
  });
});
