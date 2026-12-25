import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateJobs,
  formatMonitorOutput,
  parseCronToIntervalMs,
  runMetaMonitor,
} from "./poller-meta-monitor.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "lifeos-meta-monitor-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("poller-meta-monitor", () => {
  test("parses common cron intervals accurately", () => {
    expect(parseCronToIntervalMs("*/15 * * * *")).toBe(15 * 60 * 1000);
    expect(parseCronToIntervalMs("0 */4 * * *")).toBe(4 * 60 * 60 * 1000);
    expect(parseCronToIntervalMs("0 7 * * *")).toBe(24 * 60 * 60 * 1000);
    expect(parseCronToIntervalMs("0 4 * * 0")).toBe(7 * 24 * 60 * 60 * 1000);
  });

  test("returns NO_ACTION when enabled jobs are fresh and healthy", () => {
    const now = Date.parse("2026-12-16T12:00:00.000Z");
    const issues = evaluateJobs(
      [
        { name: "healthcheck", schedule: "*/5 * * * *", enabled: true },
        { name: "daily-brief", schedule: "0 7 * * *", enabled: true },
      ],
      {
        version: 1,
        startedAt: now - 3600_000,
        jobs: {
          healthcheck: { lastRun: now - 4 * 60_000, lastResult: "ok", consecutiveFailures: 0 },
          "daily-brief": { lastRun: now - 5 * 3_600_000, lastResult: "ok", consecutiveFailures: 0 },
        },
      },
      now,
    );
    expect(issues).toEqual([]);
    expect(formatMonitorOutput(issues)).toBe("NO_ACTION");
  });

  test("alerts when a job is silent beyond 3x its schedule interval", () => {
    const now = Date.parse("2026-12-16T12:00:00.000Z");
    const issues = evaluateJobs(
      [{ name: "cost-aggregation", schedule: "*/15 * * * *", enabled: true }],
      {
        version: 1,
        startedAt: now - 86_400_000,
        jobs: {
          // 50 minutes ago > 3 * 15m (45m)
          "cost-aggregation": { lastRun: now - 50 * 60_000, lastResult: "ok", consecutiveFailures: 0 },
        },
      },
      now,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].job).toBe("cost-aggregation");
    expect(issues[0].reason).toBe("stale");
    expect(formatMonitorOutput(issues)).toContain("cost-aggregation");
  });

  test("alerts when a job hits 3 or more consecutive failures", () => {
    const now = Date.parse("2026-12-16T12:00:00.000Z");
    const issues = evaluateJobs(
      [{ name: "sync-job", schedule: "0 */2 * * *", enabled: true }],
      {
        version: 1,
        startedAt: now - 86_400_000,
        jobs: {
          "sync-job": { lastRun: now - 10 * 60_000, lastResult: "error", consecutiveFailures: 3 },
        },
      },
      now,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].reason).toBe("failing");
    expect(issues[0].detail).toContain("3 consecutive failures");
  });

  test("ignores disabled jobs and the meta-monitor job itself", () => {
    const now = Date.parse("2026-12-16T12:00:00.000Z");
    const issues = evaluateJobs(
      [
        { name: "disabled-job", schedule: "*/5 * * * *", enabled: false },
        { name: "poller-meta-monitor", schedule: "0 */4 * * *", enabled: true },
      ],
      {
        version: 1,
        startedAt: now - 86_400_000,
        jobs: {
          "disabled-job": { lastRun: now - 10 * 3_600_000, lastResult: "error", consecutiveFailures: 9 },
          "poller-meta-monitor": { lastRun: now - 48 * 3_600_000, lastResult: "error", consecutiveFailures: 5 },
        },
      },
      now,
    );
    expect(issues).toEqual([]);
    expect(formatMonitorOutput(issues)).toBe("NO_ACTION");
  });

  test("loads merged PULSE.toml + PULSE.user.toml including the last job and reads state.jobs", async () => {
    const dir = makeTmp();
    const now = Date.parse("2026-12-16T12:00:00.000Z");

    // Two system jobs (note: last job has no 'Z', catching the old Python \Z regex bug)
    writeFileSync(
      join(dir, "PULSE.toml"),
      [
        '[[job]]',
        'name = "system-disabled-by-user"',
        'schedule = "*/5 * * * *"',
        'type = "script"',
        'command = "echo ok"',
        'output = "log"',
        'enabled = true',
        '',
        '[[job]]',
        'name = "last-system-job"',
        'schedule = "0 */1 * * *"',
        'type = "script"',
        'command = "echo ok"',
        'output = "log"',
        'enabled = true',
      ].join("\n"),
      "utf8",
    );

    const userToml = join(dir, "PULSE.user.toml");
    writeFileSync(
      userToml,
      [
        '[[job]]',
        'name = "system-disabled-by-user"',
        'schedule = "*/5 * * * *"',
        'type = "script"',
        'command = "echo ok"',
        'output = "log"',
        'enabled = false',
        '',
        '[[job]]',
        'name = "user-custom-job"',
        'schedule = "*/10 * * * *"',
        'type = "script"',
        'command = "echo ok"',
        'output = "log"',
        'enabled = true',
      ].join("\n"),
      "utf8",
    );

    const statePath = join(dir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        startedAt: now - 86_400_000,
        jobs: {
          "system-disabled-by-user": { lastRun: now - 24 * 3_600_000, lastResult: "error", consecutiveFailures: 5 },
          "last-system-job": { lastRun: now - 4 * 3_600_000, lastResult: "ok", consecutiveFailures: 0 },
          "user-custom-job": { lastRun: now - 2 * 60_000, lastResult: "error", consecutiveFailures: 4 },
        },
      }),
      "utf8",
    );

    const res = await runMetaMonitor({
      pulseDir: dir,
      userTomlPath: userToml,
      statePath,
      nowMs: now,
    });

    expect(res.issues.map((i) => `${i.job}:${i.reason}`).sort()).toEqual([
      "last-system-job:stale",
      "user-custom-job:failing",
    ]);
    expect(res.output).not.toBe("NO_ACTION");
    expect(res.output).not.toContain("system-disabled-by-user");
  });
});
