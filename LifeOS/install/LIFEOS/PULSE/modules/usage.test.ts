import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLimits, resetUsageRefreshForTest } from "./usage";

const HOOK_HANDLER = join(import.meta.dir, "..", "..", "..", "hooks", "handlers", "UpdateCounts.ts");

// The 5-hour window reset at 08:00Z, but the cache was last written at 06:21:52Z.
const CACHED_AT = Date.parse("2026-12-23T06:21:52Z");
const AFTER_RESET = Date.parse("2026-12-23T08:01:00Z");

let dir = "";
let cachePath = "";
let codexDir = "";

function writeCache(fiveHour: number, fiveHourReset: string, writtenAtMs: number): void {
  writeFileSync(
    cachePath,
    JSON.stringify({
      five_hour: { utilization: fiveHour, resets_at: fiveHourReset },
      seven_day: { utilization: 48, resets_at: "2026-12-27T12:00:00+00:00" },
    }),
  );
  utimesSync(cachePath, writtenAtMs / 1000, writtenAtMs / 1000);
}

function claudeOf(res: Awaited<ReturnType<typeof buildLimits>>) {
  return res.providers.find((p) => p?.id === "claude")!;
}

beforeEach(() => {
  resetUsageRefreshForTest();
  dir = mkdtempSync(join(tmpdir(), "usage-limits-test-"));
  cachePath = join(dir, "usage-cache.json");
  codexDir = join(dir, "no-codex");
  writeCache(96, "2026-12-23T08:00:00+00:00", CACHED_AT);
});

afterEach(() => {
  resetUsageRefreshForTest();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("usage limits freshness", () => {
  test("a cache from before the window reset is refreshed before answering", async () => {
    let calls = 0;
    const res = await buildLimits({
      nowMs: AFTER_RESET,
      cachePath,
      codexSessionsDir: codexDir,
      refresher: async () => {
        calls++;
        writeCache(3, "2026-12-23T13:00:00+00:00", AFTER_RESET);
      },
    });
    const claude = claudeOf(res);
    expect(calls).toBe(1);
    expect(claude.updatedAt).toBe(new Date(AFTER_RESET).toISOString());
    expect(claude.stale).toBe(false);
    expect(claude.windows[0]).toEqual({ label: "5t", pct: 3, resetsAt: "2026-12-23T13:00:00+00:00", expired: false });
  });

  test("when the refresh fails, the reset window is unknown and the provider is stale", async () => {
    const res = await buildLimits({
      nowMs: AFTER_RESET,
      cachePath,
      codexSessionsDir: codexDir,
      refresher: async () => {
        throw new Error("HTTP 429");
      },
    });
    const claude = claudeOf(res);
    expect(claude.stale).toBe(true);
    expect(claude.updatedAt).toBe(new Date(CACHED_AT).toISOString());
    expect(claude.windows[0]).toEqual({ label: "5t", pct: null, resetsAt: "2026-12-23T08:00:00+00:00", expired: true });
    expect(claude.windows[1].pct).toBe(48);
    expect(claude.windows[1].expired).toBe(false);
  });

  test("without a refresher the figures are only flagged", async () => {
    const res = await buildLimits({ nowMs: AFTER_RESET, cachePath, codexSessionsDir: codexDir, refresher: null });
    const claude = claudeOf(res);
    expect(claude.stale).toBe(true);
    expect(claude.windows[0].pct).toBeNull();
    expect(claude.windows[0].expired).toBe(true);
  });

  test("attempts are throttled; ?refresh=1 uses a shorter age limit and gap", async () => {
    let calls = 0;
    const refresher = async () => {
      calls++;
    };
    const base = { cachePath, codexSessionsDir: codexDir, refresher };

    await buildLimits({ ...base, nowMs: AFTER_RESET });
    expect(calls).toBe(1);
    // Failed refresh four minutes ago: a passive caller does not retry yet.
    await buildLimits({ ...base, nowMs: AFTER_RESET + 4 * 60_000 });
    expect(calls).toBe(1);
    // A caller that asks for fresh data may retry after one minute.
    await buildLimits({ ...base, nowMs: AFTER_RESET + 4 * 60_000, forceRefresh: true });
    expect(calls).toBe(2);
    await buildLimits({ ...base, nowMs: AFTER_RESET + 4 * 60_000 + 30_000, forceRefresh: true });
    expect(calls).toBe(2);
  });

  test("current figures are left alone unless the caller asks for fresh data", async () => {
    writeCache(40, "2026-12-23T12:00:00+00:00", AFTER_RESET - 2 * 60_000);
    let calls = 0;
    const base = {
      cachePath,
      codexSessionsDir: codexDir,
      nowMs: AFTER_RESET,
      refresher: async () => {
        calls++;
      },
    };
    const passive = await buildLimits(base);
    expect(calls).toBe(0);
    expect(claudeOf(passive).stale).toBe(false);
    expect(claudeOf(passive).windows[0].pct).toBe(40);
    await buildLimits({ ...base, forceRefresh: true });
    expect(calls).toBe(1);
  });

  test("a hanging refresh does not hold the request, and a second request joins it", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const refresher = () =>
      new Promise<void>((resolve) => {
        calls++;
        release = () => {
          writeCache(5, "2026-12-23T13:00:00+00:00", AFTER_RESET);
          resolve();
        };
      });
    const base = { cachePath, codexSessionsDir: codexDir, nowMs: AFTER_RESET, refresher };

    const began = Date.now();
    const first = await buildLimits(base);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(claudeOf(first).windows[0].pct).toBeNull();

    const second = buildLimits(base);
    release();
    expect(claudeOf(await second).windows[0].pct).toBe(5);
    expect(calls).toBe(1);
  });

  test("a failed attempt after the cache was written shows as refreshError; an older one does not", async () => {
    const statusPath = join(dir, "usage-refresh.json");
    writeFileSync(statusPath, JSON.stringify({ at: "2026-12-23T08:00:55Z", ok: false, status: 429, reason: "usage endpoint answered with an error" }));
    const failed = await buildLimits({ nowMs: AFTER_RESET, cachePath, codexSessionsDir: codexDir, refresher: null });
    expect(claudeOf(failed).refreshError).toEqual({ at: "2026-12-23T08:00:55Z", status: 429, reason: "usage endpoint answered with an error" });

    writeFileSync(statusPath, JSON.stringify({ at: "2026-12-23T06:00:00Z", ok: false, status: 401, reason: "old" }));
    const older = await buildLimits({ nowMs: AFTER_RESET, cachePath, codexSessionsDir: codexDir, refresher: null });
    expect(claudeOf(older).refreshError).toBeNull();
  });

  test.skipIf(process.platform === "darwin")(
    "the hook handler records an expired token without calling the API, and Pulse reports it without the token",
    async () => {
      // Run the real handler the way Pulse does: a subprocess with its own HOME and LIFEOS_DIR
      // (Bun caches homedir(), so an in-process run would read the real credentials). A preload
      // makes any fetch fail and leaves a marker, so a regression cannot reach the network.
      const home = join(dir, "home");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(
        join(home, ".claude", ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "test-token-must-not-leak", expiresAt: Date.parse("2026-12-23T00:00:00Z") } }),
      );
      const lifeosDir = join(dir, "LIFEOS");
      const stateDir = join(lifeosDir, "MEMORY", "STATE");
      mkdirSync(stateDir, { recursive: true });
      const hookCache = join(stateDir, "usage-cache.json");
      writeFileSync(hookCache, readFileSync(cachePath));
      utimesSync(hookCache, CACHED_AT / 1000, CACHED_AT / 1000);
      const marker = join(dir, "fetch-called");
      const preload = join(dir, "no-fetch.ts");
      writeFileSync(
        preload,
        `import { writeFileSync } from "node:fs";\nglobalThis.fetch = (async () => { writeFileSync(${JSON.stringify(marker)}, "1"); throw new Error("no network in tests"); }) as typeof fetch;\n`,
      );

      const refresher = async () => {
        const proc = Bun.spawn([process.execPath, "--preload", preload, HOOK_HANDLER], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LIFEOS_DIR: lifeosDir },
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
        });
        await proc.exited;
      };
      const res = await buildLimits({ nowMs: AFTER_RESET, cachePath: hookCache, codexSessionsDir: codexDir, refresher });
      const claude = claudeOf(res);
      expect(existsSync(marker)).toBe(false);
      expect(claude.refreshError?.reason).toBe("access token expired; a Claude Code session renews it");
      expect(claude.refreshError?.status).toBeNull();
      expect(claude.windows[0].expired).toBe(true);
      expect(JSON.stringify(res)).not.toContain("test-token-must-not-leak");
      expect(readFileSync(join(stateDir, "usage-refresh.json"), "utf8")).not.toContain("test-token-must-not-leak");
      expect(readdirSync(stateDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    },
    15_000,
  );
});
