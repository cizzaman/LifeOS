import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logOpsEvent, openOpsDb } from "../lib/ops-events";
import { handleRequest as handleOpsEventsRequest } from "./ops-events";
import {
  classifyChannel,
  clearTrafficCacheForTest,
  getTrafficSummary,
  handleRequest,
  isTrafficRecordingEnabled,
  normalizeRoutePattern,
  pruneTrafficEvents,
  recordTrafficEvent,
} from "./traffic";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-traffic-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.LIFEOS_DISABLE_TRAFFIC;
  clearTrafficCacheForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("traffic module (privacy-preserving telemetry)", () => {
  test("is disabled by default in NODE_ENV=test and when LIFEOS_DISABLE_TRAFFIC=1", () => {
    const stateDir = makeTempStateDir();
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "test";
      expect(isTrafficRecordingEnabled()).toBe(false);
      const written = recordTrafficEvent(
        { method: "GET", path: "/api/jobs", status: 200, durationMs: 12 },
        { stateDir },
      );
      expect(written).toBe(false);

      process.env.LIFEOS_DISABLE_TRAFFIC = "1";
      expect(isTrafficRecordingEnabled({ forceRecord: true })).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  test("normalizes route IDs/UUIDs, strips query strings, and rotates visitor HMAC salt daily without storing raw IP", () => {
    expect(
      normalizeRoutePattern("/api/wishes/42/attachments/9f8e7d6c-5b4a-4321-8765-abcdef123456?q=secret&token=xyz"),
    ).toBe("/api/wishes/:id/attachments/:id");
    expect(normalizeRoutePattern("/api/runs/0123456789abcdef0123456789abcdef")).toBe(
      "/api/runs/:id",
    );
    expect(classifyChannel("/mcp")).toBe("mcp");
    expect(classifyChannel("/api/mobile/summary")).toBe("widget");
    expect(classifyChannel("/api/usage/limits")).toBe("widget");
    expect(classifyChannel("/api/jobs")).toBe("api");
    expect(classifyChannel("/wishes")).toBe("web");

    const stateDir = makeTempStateDir();
    const rawIp = "198.51.100.42";
    const day1 = new Date("2026-12-15T10:00:00Z");
    const day2 = new Date("2026-12-16T10:00:00Z");

    expect(
      recordTrafficEvent(
        {
          method: "GET",
          path: "/api/wishes/99?q=never_store_this&cookie=sid123",
          status: 200,
          durationMs: 25,
          visitorIdentity: rawIp,
          now: day1,
        },
        { stateDir, forceRecord: true },
      ),
    ).toBe(true);

    expect(
      recordTrafficEvent(
        {
          method: "GET",
          path: "/api/wishes/100",
          status: 200,
          durationMs: 30,
          visitorIdentity: rawIp,
          now: day1,
        },
        { stateDir, forceRecord: true },
      ),
    ).toBe(true);

    expect(
      recordTrafficEvent(
        {
          method: "GET",
          path: "/api/wishes/101",
          status: 200,
          durationMs: 35,
          visitorIdentity: rawIp,
          now: day2,
        },
        { stateDir, forceRecord: true },
      ),
    ).toBe(true);

    const db = openOpsDb(stateDir);
    try {
      const rows = db
        .query("SELECT day, route_pattern, visitor_hmac FROM traffic_events ORDER BY id ASC")
        .all() as Array<{ day: string; route_pattern: string; visitor_hmac: string }>;
      expect(rows.length).toBe(3);
      expect(rows[0]!.route_pattern).toBe("/api/wishes/:id");
      // Same day -> same HMAC; different day -> rotated HMAC
      expect(rows[0]!.visitor_hmac).toBe(rows[1]!.visitor_hmac);
      expect(rows[0]!.visitor_hmac).not.toBe(rows[2]!.visitor_hmac);

      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(rawIp);
      expect(serialized).not.toContain("never_store_this");
      expect(serialized).not.toContain("sid123");
    } finally {
      db.close();
    }
  });

  test("enforces daily row cap and computes summary with channels, p50/p95, errors, MCP funnel, and period comparison", async () => {
    const stateDir = makeTempStateDir();
    const now = new Date("2026-12-16T12:00:00Z");
    const prevPeriod = new Date("2026-12-08T12:00:00Z");

    // Previous period (2 requests)
    recordTrafficEvent(
      { method: "GET", path: "/wishes", status: 200, durationMs: 20, now: prevPeriod },
      { stateDir, forceRecord: true },
    );
    recordTrafficEvent(
      { method: "GET", path: "/api/jobs", status: 500, durationMs: 120, now: prevPeriod },
      { stateDir, forceRecord: true },
    );

    // Current period across all 4 channels
    const currentEvents = [
      { method: "GET", path: "/wishes", status: 200, durationMs: 10, bytesOut: 1000, visitorIdentity: "v1" },
      { method: "POST", path: "/api/search", status: 200, durationMs: 40, bytesOut: 2000, visitorIdentity: "v1" },
      { method: "GET", path: "/api/mobile/summary", status: 200, durationMs: 15, bytesOut: 500, visitorIdentity: "v2" },
      { method: "POST", path: "/mcp", status: 200, durationMs: 80, toolName: "list_change_wishes", visitorIdentity: "v3" },
      { method: "POST", path: "/mcp", status: 500, durationMs: 200, toolName: "list_change_wishes", visitorIdentity: "v3" },
      { method: "GET", path: "/api/unknown", status: 404, durationMs: 5, visitorIdentity: "v2" },
    ];

    for (const ev of currentEvents) {
      recordTrafficEvent({ ...ev, now }, { stateDir, forceRecord: true });
    }

    // Verify daily cap stops inserting once limit is reached
    const capped = recordTrafficEvent(
      { method: "GET", path: "/extra", status: 200, durationMs: 5, now },
      { stateDir, forceRecord: true, maxPerDay: 6 },
    );
    expect(capped).toBe(false);

    const summary = getTrafficSummary(7, { stateDir, now });
    expect(summary.totals.requests).toBe(6);
    expect(summary.totals.uniqueVisitors).toBe(3);
    expect(summary.totals.errors4xx).toBe(1);
    expect(summary.totals.errors5xx).toBe(1);
    expect(summary.totals.p50Ms).toBe(15);
    expect(summary.totals.p95Ms).toBe(200);

    expect(summary.byChannel.web.requests).toBe(1);
    expect(summary.byChannel.api.requests).toBe(2);
    expect(summary.byChannel.widget.requests).toBe(1);
    expect(summary.byChannel.mcp.requests).toBe(2);

    expect(summary.comparison.previousRequests).toBe(2);
    expect(summary.comparison.deltaRequests).toBe(4);
    expect(summary.comparison.deltaPct).toBe(200);
    expect(summary.comparison.previousErrors5xx).toBe(1);

    expect(summary.errorRoutes.length).toBe(2);
    expect(summary.mcpTools).toEqual([
      { toolName: "list_change_wishes", calls: 2, errors: 1, avgMs: 140 },
    ]);

    // HTTP endpoint test
    const res = await handleRequest(
      new Request("http://127.0.0.1:31337/api/traffic/summary?days=7"),
      "/api/traffic/summary",
      { stateDir },
    );
    expect(res!.status).toBe(200);
    expect(res!.headers.get("cache-control")).toBe("private, no-store");
  });

  test("prunes traffic events older than 90 days and salts older than 2 days", () => {
    const stateDir = makeTempStateDir();
    const now = new Date("2026-12-16T12:00:00Z");
    const veryOld = new Date("2026-08-01T12:00:00Z");

    recordTrafficEvent(
      { method: "GET", path: "/old", status: 200, durationMs: 10, visitorIdentity: "old-v", now: veryOld },
      { stateDir, forceRecord: true },
    );
    recordTrafficEvent(
      { method: "GET", path: "/recent", status: 200, durationMs: 10, visitorIdentity: "new-v", now },
      { stateDir, forceRecord: true },
    );

    const pruned = pruneTrafficEvents(90, stateDir, now);
    expect(pruned.eventsDeleted).toBe(1);
    expect(pruned.saltsDeleted).toBe(1);
  });

  test("slow HTTP event logging strips query strings and is exposed via /api/ops/events", async () => {
    const stateDir = makeTempStateDir();
    logOpsEvent({
      eventType: "http.slow",
      route: "/api/search?q=private_term",
      durationMs: 1420,
      detail: { method: "POST", status: 200, authorization: "Bearer secret-abc" },
      stateDir,
    });

    const res = await handleOpsEventsRequest(
      new Request("http://127.0.0.1:31337/api/ops/events?category=http&severity=warn&limit=10"),
      "/api/ops/events",
      { stateDir },
    );
    expect(res!.status).toBe(200);
    const body = (await res!.json()) as {
      events: Array<{ event_type: string; route: string; duration_ms: number; detail: Record<string, unknown> }>;
      catalog: Record<string, unknown>;
    };
    expect(body.events.length).toBe(1);
    expect(body.events[0]!.event_type).toBe("http.slow");
    expect(body.events[0]!.route).toBe("/api/search");
    expect(body.events[0]!.duration_ms).toBe(1420);
    expect(body.events[0]!.detail.authorization).toBe("[REDACTED]");
    expect(body.catalog["http.slow"]).toBeDefined();
  });
});
