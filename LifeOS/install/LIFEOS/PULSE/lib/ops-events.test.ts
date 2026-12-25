import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  clearNotificationSinksForTest,
  emitNotificationSafe,
  EVENT_CATALOG,
  logOpsEvent,
  pruneOpsEvents,
  queryOpsEvents,
  redactObject,
  registerNotificationSink,
  stripQueryString,
} from "./ops-events";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-ops-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearNotificationSinksForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ops-events & notification bus", () => {
  test("EVENT_CATALOG contains all required core events", () => {
    const required = [
      "http.slow",
      "security.denied",
      "security.rate_limited",
      "readonly.enabled",
      "readonly.disabled",
      "wish.created",
      "wish.status_changed",
      "approval.requested",
      "approval.decided",
      "automation.ran",
      "automation.paused",
      "job.failed",
      "mcp.called",
      "backup.completed",
    ];
    for (const key of required) {
      expect(EVENT_CATALOG[key]).toBeDefined();
      expect(EVENT_CATALOG[key]!.description.length).toBeGreaterThan(5);
    }
  });

  test("redactObject recursively masks sensitive keys, strips query strings, and handles cycles", () => {
    expect(stripQueryString("/api/search?q=topsecret&limit=10#hash")).toBe("/api/search");

    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    const input = {
      token: "tok-123",
      api_key: "sk-live-secret",
      apiKey: "abc",
      password: "pw",
      passwd: "pw2",
      cookie: "sid=xyz",
      userEmail: "user@example.org",
      authorization: "Bearer raw-secret",
      oauthCode: "code-99",
      pkceVerifier: "ver-99",
      route: "/api/search?q=private-query",
      nested: {
        secretValue: "hidden",
        href: "/wishes?sok=sensitive",
        note: "Header was Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        safeCount: 42,
      },
      circular,
    };

    const redacted = redactObject(input) as Record<string, unknown>;
    expect(redacted.token).toBe("[REDACTED]");
    expect(redacted.api_key).toBe("[REDACTED]");
    expect(redacted.apiKey).toBe("[REDACTED]");
    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.passwd).toBe("[REDACTED]");
    expect(redacted.cookie).toBe("[REDACTED]");
    expect(redacted.userEmail).toBe("[REDACTED]");
    expect(redacted.authorization).toBe("[REDACTED]");
    expect(redacted.oauthCode).toBe("[REDACTED]");
    expect(redacted.pkceVerifier).toBe("[REDACTED]");
    expect(redacted.route).toBe("/api/search");

    const nested = redacted.nested as Record<string, unknown>;
    expect(nested.secretValue).toBe("[REDACTED]");
    expect(nested.href).toBe("/wishes");
    expect(nested.note).toBe("Header was Bearer [REDACTED]");
    expect(nested.safeCount).toBe(42);

    const cycOut = redacted.circular as Record<string, unknown>;
    expect(cycOut.self).toBe("[Circular]");
  });

  test("logOpsEvent persists sanitized events to ops.sqlite and queryOpsEvents/pruneOpsEvents work", () => {
    const dir = makeTempStateDir();

    const id1 = logOpsEvent({
      eventType: "http.slow",
      actor: "local-principal",
      route: "/api/search?q=never-log-this",
      durationMs: 1450.7,
      detail: {
        status: 200,
        authorization: "Bearer should-be-masked",
      },
      ts: "2020-01-01T00:00:00.000Z",
      stateDir: dir,
    });
    expect(id1).toBeGreaterThan(0);

    const id2 = logOpsEvent({
      eventType: "security.rate_limited",
      actor: "user@example.org",
      route: "/mcp?debug=1",
      detail: { group: "mcp", retryAfterSec: 15 },
      stateDir: dir,
    });
    expect(id2).toBeGreaterThan(id1!);

    const all = queryOpsEvents({ stateDir: dir });
    expect(all.length).toBe(2);
    expect(all[0]!.event_type).toBe("security.rate_limited");
    expect(all[0]!.route).toBe("/mcp");

    expect(all[1]!.event_type).toBe("http.slow");
    expect(all[1]!.category).toBe("http");
    expect(all[1]!.severity).toBe("warn");
    expect(all[1]!.route).toBe("/api/search");
    expect(all[1]!.duration_ms).toBe(1451);
    expect(all[1]!.detail).toEqual({ status: 200, authorization: "[REDACTED]" });

    const onlySec = queryOpsEvents({ category: "security", stateDir: dir });
    expect(onlySec.length).toBe(1);
    expect(onlySec[0]!.event_type).toBe("security.rate_limited");

    const pruned = pruneOpsEvents(90, dir);
    expect(pruned).toBe(1);
    expect(queryOpsEvents({ stateDir: dir }).length).toBe(1);
  });

  test("notification bus delivers to registered sinks and isolates errors into ops_events", async () => {
    const dir = makeTempStateDir();
    const received: string[] = [];

    const unsubGood = registerNotificationSink((input) => {
      received.push(`${input.category}:${input.title}`);
    });
    registerNotificationSink(() => {
      throw new Error("sync sink boom");
    });
    registerNotificationSink(async () => {
      throw new Error("async sink boom");
    });

    emitNotificationSafe(
      {
        category: "wish_created",
        title: "New change wish recorded",
        body: "Sensitive body must never appear in ops_events",
        href: "/wishes",
        severity: "info",
        source: "wishes",
      },
      { stateDir: dir },
    );

    // Wait one microtask tick for async rejection handler to persist
    await new Promise((r) => setTimeout(r, 20));

    expect(received).toEqual(["wish_created:New change wish recorded"]);

    const sinkErrors = queryOpsEvents({ eventType: "notification.sink_error", stateDir: dir });
    expect(sinkErrors.length).toBe(2);
    const serialized = JSON.stringify(sinkErrors);
    expect(serialized).toContain("sync sink boom");
    expect(serialized).toContain("async sink boom");
    expect(serialized).not.toContain("Sensitive body");

    unsubGood();
    emitNotificationSafe({ category: "system_notice", title: "After unsub" }, { stateDir: dir });
    expect(received.length).toBe(1);
  });
});
