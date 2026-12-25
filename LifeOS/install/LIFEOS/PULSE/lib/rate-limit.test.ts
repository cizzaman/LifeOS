import { describe, expect, test } from "bun:test";
import {
  createRateLimiter,
  RATE_LIMIT_GROUPS,
  rateLimitResponse,
} from "./rate-limit";

describe("rate-limit", () => {
  test("exposes all canonical rate-limit groups with expected limits", () => {
    expect(RATE_LIMIT_GROUPS.search.limit).toBe(60);
    expect(RATE_LIMIT_GROUPS["ai-regenerate"].limit).toBe(15);
    expect(RATE_LIMIT_GROUPS.mutations.limit).toBe(120);
    expect(RATE_LIMIT_GROUPS.mcp.limit).toBe(120);
    expect(RATE_LIMIT_GROUPS.workshop.limit).toBe(60);
    expect(RATE_LIMIT_GROUPS.refresh.limit).toBe(20);
  });

  test("enforces sliding-window limit per route group and actor key", () => {
    const limiter = createRateLimiter({
      search: { limit: 3, windowMs: 10_000 },
      mutations: { limit: 2, windowMs: 10_000 },
    });

    const t0 = 1_000_000;
    expect(limiter.check("search", "alice", t0)).toMatchObject({ allowed: true, remaining: 2, retryAfterSec: 0 });
    expect(limiter.check("search", "alice", t0 + 100)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.check("search", "alice", t0 + 200)).toMatchObject({ allowed: true, remaining: 0 });

    // 4th request within window is denied
    const blocked = limiter.check("search", "alice", t0 + 500);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSec).toBe(10);

    // Different actor key is unaffected
    expect(limiter.check("search", "bob", t0 + 500).allowed).toBe(true);

    // Different group for same actor is unaffected
    expect(limiter.check("mutations", "alice", t0 + 500).allowed).toBe(true);

    // After window slides past t0, one slot opens up
    const recovered = limiter.check("search", "alice", t0 + 10_001);
    expect(recovered.allowed).toBe(true);
    expect(recovered.remaining).toBe(0);
  });

  test("rateLimitResponse returns HTTP 429 with Retry-After header and standard error envelope", async () => {
    const res = rateLimitResponse(12);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("12");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("rate_limited");
    expect(body.code).toBe("rate_limited");
    expect(body.retryAfterSec).toBe(12);
  });
});
