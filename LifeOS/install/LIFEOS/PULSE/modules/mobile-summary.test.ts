import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrivatePatterns } from "../../TOOLS/PublicRepoGuard.ts";
import { loadKeyRing } from "../lib/crypto";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import { createWish } from "../lib/wishes-db";
import { requestAction } from "./approvals";
import { recordJobRun } from "./jobs";
import { emitNotification } from "./notifications";
import { recordSecuritySignal } from "./security-monitor";
import {
  buildMobileSummary,
  configureMobileSummary,
  handleRequest,
  headlineUsage,
  health,
  resetMobileSummaryForTest,
  start,
  stop,
  type MobileSummaryProviders,
  type MobileSummaryResponse,
} from "./mobile-summary";

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-mobile-"));
  tempDirs.push(dir);
  return dir;
}

function makeHealthyProviders(overrides?: Partial<MobileSummaryProviders>): MobileSummaryProviders {
  return {
    enabledModules: () => ({ telos: true, wishes: true, mcp: true, air: false }),
    isReadOnly: () => false,
    usage: () => ({
      fiveHourPct: 34,
      sevenDayPct: 62,
      providers: [
        {
          id: "claude",
          name: "Claude",
          plan: "Max",
          windows: [
            { label: "5t", pct: 34, resetsAt: "2026-12-16T10:00:00.000Z" },
            { label: "7d", pct: 62, resetsAt: "2026-12-20T00:00:00.000Z" },
          ],
        },
      ],
      updatedAt: "2026-12-16T06:00:00.000Z",
    }),
    openWishes: () => 4,
    pendingApprovals: () => 2,
    unreadNotifications: () => 7,
    failingJobs: () => 0,
    freshness: () => ({
      ok: true,
      staleCount: 0,
      updatedAt: "2026-12-16T05:55:00.000Z",
    }),
    security: () => ({
      denied24h: 1,
      rateLimited24h: 0,
      backupAgeHours: 3.5,
    }),
    now: () => new Date("2026-12-16T06:30:00.000Z"),
    ...overrides,
  };
}

afterEach(() => {
  resetMobileSummaryForTest();
  resetReadOnlyForTest();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GET /api/mobile/summary (F-150)", () => {
  test("returns complete compact summary schema and proper HTTP headers", async () => {
    await start(makeHealthyProviders());
    expect(health().status).toBe("healthy");

    const res = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary"),
      "/api/mobile/summary",
    ))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const body = (await res.json()) as MobileSummaryResponse;
    expect(body).toEqual({
      status: "ok",
      updatedAt: "2026-12-16T06:30:00.000Z",
      readOnly: false,
      activeModulesCount: 3,
      usage: {
        fiveHourPct: 34,
        sevenDayPct: 62,
        providers: [
          {
            id: "claude",
            name: "Claude",
            plan: "Max",
            windows: [
              { label: "5t", pct: 34, resetsAt: "2026-12-16T10:00:00.000Z" },
              { label: "7d", pct: 62, resetsAt: "2026-12-20T00:00:00.000Z" },
            ],
          },
        ],
        updatedAt: "2026-12-16T06:00:00.000Z",
      },
      counts: {
        openWishes: 4,
        pendingApprovals: 2,
        unreadNotifications: 7,
        failingJobs: 0,
      },
      freshness: {
        ok: true,
        staleCount: 0,
        updatedAt: "2026-12-16T05:55:00.000Z",
      },
      security: {
        denied24h: 1,
        rateLimited24h: 0,
        backupAgeHours: 3.5,
      },
      degradedSources: [],
    });

    // HEAD succeeds with empty body, POST returns 405
    const headRes = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary", { method: "HEAD" }),
      "/api/mobile/summary",
    ))!;
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const postRes = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary", { method: "POST" }),
      "/api/mobile/summary",
    ))!;
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toContain("GET");

    await stop();
    expect(health().status).toBe("stopped");
  });

  test("degrades fail-soft when one or more sub-sources throw without crashing response", async () => {
    configureMobileSummary(
      makeHealthyProviders({
        usage: () => {
          throw new Error("usage-cache.json corrupt");
        },
        security: async () => {
          throw new Error("ops.sqlite locked");
        },
      }),
    );

    const res = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary"),
      "/api/mobile/summary",
    ))!;
    expect(res.status).toBe(200);

    const body = (await res.json()) as MobileSummaryResponse;
    expect(body.status).toBe("degraded");
    expect(body.degradedSources).toEqual(["security", "usage"]);
    // Failed sources fall back to null
    expect(body.usage.fiveHourPct).toBeNull();
    expect(body.usage.sevenDayPct).toBeNull();
    expect(body.security).toEqual({
      denied24h: null,
      rateLimited24h: null,
      backupAgeHours: null,
    });
    // Healthy sources are unaffected
    expect(body.counts).toEqual({
      openWishes: 4,
      pendingApprovals: 2,
      unreadNotifications: 7,
      failingJobs: 0,
    });
    expect(body.freshness.ok).toBe(true);
  });

  test("enforces per-source timeout budget so slow sub-sources never stall the widget", async () => {
    const started = performance.now();
    const summary = await buildMobileSummary(
      makeHealthyProviders({
        timeoutMs: 60,
        freshness: () =>
          new Promise((resolvePromise) => {
            const t = setTimeout(
              () => resolvePromise({ ok: true, staleCount: 0, updatedAt: null }),
              5_000,
            );
            (t as unknown as { unref?: () => void }).unref?.();
          }),
      }),
    );
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(1_000);
    expect(summary.status).toBe("degraded");
    expect(summary.degradedSources).toContain("freshness");
    expect(summary.freshness.ok).toBe(false);
    expect(summary.freshness.staleCount).toBeNull();
    expect(summary.counts.openWishes).toBe(4);
  });

  test("reflects read-only mode, hides private counts in observer mode, and enforces host/tailnet guards", async () => {
    enableReadOnly(30, "demo");
    configureMobileSummary(
      makeHealthyProviders({
        isReadOnly: undefined, // read from global read-only state
      }),
    );

    const roRes = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary", {
        headers: { "X-LifeOS-Observer": "1" },
      }),
      "/api/mobile/summary",
    ))!;
    expect(roRes.status).toBe(200);
    const roBody = (await roRes.json()) as MobileSummaryResponse;
    expect(roBody.readOnly).toBe(true);
    expect(roBody.counts.openWishes).toBe(0);
    expect(roBody.counts.unreadNotifications).toBe(0);

    // Host guard rejects foreign Host header
    const badHost = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary", {
        headers: { Host: "attacker.example.com" },
      }),
      "/api/mobile/summary",
    ))!;
    expect(badHost.status).toBe(403);

    // Tailnet guard rejects unauthorized proxied login
    setEnv("LIFEOS_PULSE_ALLOWED_LOGINS", "owner@example.com");
    const badTailnet = (await handleRequest(
      new Request("http://127.0.0.1:31337/api/mobile/summary", {
        headers: {
          "X-Forwarded-For": "100.64.2.5",
          "Tailscale-User-Login": "intruder@example.com",
        },
      }),
      "/api/mobile/summary",
    ))!;
    expect(badTailnet.status).toBe(403);
  });

  test("aggregates real local SQLite counts from wishes, approvals, notifications, jobs, and security signals", async () => {
    const stateDir = makeTempStateDir();
    const keyRing = loadKeyRing({
      primaryKey: "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
    });

    createWish(
      {
        kind: "feil",
        importance: "viktig",
        placeKey: "telos",
        link: "/telos",
        title: "Open wish for mobile summary",
        description: "Counted without exposing text.",
        reporter: "local-principal",
      },
      { stateDir, keyRing },
    );

    requestAction(
      {
        actionId: "toggle_module",
        payload: { module: "air", enabled: true },
        requestedBy: "local-principal",
        requestedVia: "mcp",
      },
      { stateDir, keyRing },
    );

    emitNotification({ category: "system_notice", title: "Health ping" }, { stateDir });

    recordJobRun(
      {
        jobName: "nightly-check",
        executor: "pulse",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        status: "error",
        durationMs: 120,
        exitCode: 1,
        summary: "Simulated failure",
      },
      { stateDir },
    );

    recordSecuritySignal("denied_host", { stateDir });
    recordSecuritySignal("rate_limited", { stateDir });

    const summary = await buildMobileSummary({
      stateDir,
      backupDir: join(stateDir, "no-backups-yet"),
      enabledModules: () => ({ telos: true, mcp: true }),
      usage: () => ({ fiveHourPct: 12, sevenDayPct: 40, providers: [], updatedAt: null }),
      freshness: () => ({ ok: true, staleCount: 0, updatedAt: new Date().toISOString() }),
    });

    expect(summary.status).toBe("ok");
    expect(summary.counts.openWishes).toBe(1);
    expect(summary.counts.pendingApprovals).toBe(1);
    expect(summary.counts.unreadNotifications).toBe(1);
    expect(summary.counts.failingJobs).toBe(1);
    expect(summary.security.denied24h).toBe(1);
    expect(summary.security.rateLimited24h).toBe(1);
    // Must never leak private wish text in summary payload
    expect(JSON.stringify(summary)).not.toContain("Open wish for mobile summary");
  });
});

describe("headline usage", () => {
  test("an expired Claude 5h window stays unknown instead of showing the Codex 5h figure", () => {
    const providers = [
      {
        id: "claude",
        name: "Claude",
        plan: null,
        windows: [
          { label: "5t", pct: null, resetsAt: "2026-12-23T08:00:00+00:00" },
          { label: "7d", pct: 48, resetsAt: "2026-12-27T12:00:00+00:00" },
        ],
      },
      { id: "codex", name: "Codex", plan: "pro", windows: [{ label: "5t", pct: 37, resetsAt: null }] },
    ];
    expect(headlineUsage(providers)).toEqual({ fiveHourPct: null, sevenDayPct: 48 });
    // Without Claude, the first provider with the label still supplies it.
    expect(headlineUsage(providers.slice(1))).toEqual({ fiveHourPct: 37, sevenDayPct: null });
  });
});

describe("Scriptable widget PulseOverview.js & Widgets/README.md hygiene (F-150)", () => {
  test("PulseOverview.js has valid JS syntax, generic placeholder URL, restrained typography, and zero private domains", () => {
    const baseDir = dirname(fileURLToPath(import.meta.url));
    const widgetPath = resolve(baseDir, "../Widgets/PulseOverview.js");
    const readmePath = resolve(baseDir, "../Widgets/README.md");
    const widgetSrc = readFileSync(widgetPath, "utf8");
    const readmeSrc = readFileSync(readmePath, "utf8");

    // Syntax check (supports top-level await in Scriptable via AsyncFunction wrapper)
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    expect(() => new AsyncFunction("args", "config", "Script", "ListWidget", "Color", "Font", "DrawContext", "Size", "Rect", "Request", widgetSrc)).not.toThrow();

    // Generic placeholder URL & endpoint
    expect(widgetSrc).toContain('args.widgetParameter || "https://your-tailnet-host.ts.net:31337"');
    expect(widgetSrc).toContain("/api/mobile/summary");

    // Restrained typography (no semibold/bold)
    expect(widgetSrc).not.toMatch(/semiboldSystemFont|boldSystemFont|heavySystemFont/i);

    // Zero private machine names, tailnet domains or home paths in either file:
    // every URL host is a known public or placeholder host, every *.ts.net name
    // is the placeholder, and no tailnet id or user home directory appears.
    const allowedHosts = new Set(["your-tailnet-host.ts.net", "apps.apple.com"]);
    for (const src of [widgetSrc, readmeSrc]) {
      const hosts = [...src.matchAll(/https?:\/\/([^/:\s"'`)]+)/gi)].map((m) => m[1].toLowerCase());
      expect(hosts.length).toBeGreaterThan(0);
      for (const host of hosts) expect(allowedHosts.has(host)).toBe(true);
      const tailnetNames = [...src.matchAll(/[a-z0-9.-]+\.ts\.net/gi)].map((m) => m[0].toLowerCase());
      for (const name of tailnetNames) expect(name).toBe("your-tailnet-host.ts.net");
      expect(src).not.toMatch(/\btail[0-9a-f]{6}\b/i);
      expect(src).not.toMatch(/\/(?:home|Users)\/(?!user\b|you\b|anyone\b)[A-Za-z0-9._-]+/);
    }

    // The optional private blocklist (LIFEOS_REPO_GUARD_CONFIG or the default USER path) is
    // used when present: none of its patterns may match either file. Failures name the file
    // and pattern number, never the pattern itself. CI has no blocklist and skips this part.
    const privatePatterns = loadPrivatePatterns();
    const files: Array<[string, string]> = [
      ["LifeOS/install/LIFEOS/PULSE/Widgets/PulseOverview.js", widgetSrc],
      ["LifeOS/install/LIFEOS/PULSE/Widgets/README.md", readmeSrc],
    ];
    for (const [rel, src] of files) {
      if (!privatePatterns || privatePatterns.isAllowed(rel)) continue;
      privatePatterns.patterns.forEach((pattern, idx) => {
        expect({ file: rel, pattern: idx + 1, hit: pattern.test(src) }).toEqual({ file: rel, pattern: idx + 1, hit: false });
      });
    }

    // README documents PulseOverview.js
    expect(readmeSrc).toContain("PulseOverview.js");
    expect(readmeSrc).toContain("/api/mobile/summary");
  });
});
