import { errorResponse } from "./security-headers";

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

export const RATE_LIMIT_GROUPS = {
  search: { limit: 60, windowMs: 60_000 },
  "ai-regenerate": { limit: 15, windowMs: 60_000 },
  mutations: { limit: 120, windowMs: 60_000 },
  mcp: { limit: 120, windowMs: 60_000 },
  workshop: { limit: 60, windowMs: 60_000 },
  refresh: { limit: 20, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitGroup = keyof typeof RATE_LIMIT_GROUPS;

export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  limit: number;
}

export interface RateLimiter {
  check(group: RateLimitGroup | (string & {}), key: string, nowMs?: number): RateLimitCheckResult;
  reset(): void;
}

const MAX_TRACKED_BUCKETS = 2000;

export function createRateLimiter(
  overrides?: Partial<Record<string, Partial<RateLimitRule>>>,
): RateLimiter {
  const rules = new Map<string, RateLimitRule>();
  for (const [name, rule] of Object.entries(RATE_LIMIT_GROUPS)) {
    rules.set(name, { ...rule });
  }
  if (overrides) {
    for (const [name, override] of Object.entries(overrides)) {
      if (!override) continue;
      const base = rules.get(name) ?? { limit: 60, windowMs: 60_000 };
      rules.set(name, {
        limit: Math.max(1, Math.floor(override.limit ?? base.limit)),
        windowMs: Math.max(1, Math.floor(override.windowMs ?? base.windowMs)),
      });
    }
  }

  const buckets = new Map<string, number[]>();

  function pruneStaleBuckets(nowMs: number): void {
    if (buckets.size <= MAX_TRACKED_BUCKETS) return;
    for (const [bucketKey, timestamps] of buckets) {
      const sep = bucketKey.indexOf(":");
      const groupName = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
      const rule = rules.get(groupName);
      const windowMs = rule?.windowMs ?? 60_000;
      const cutoff = nowMs - windowMs;
      while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length === 0) {
        buckets.delete(bucketKey);
      }
    }
  }

  return {
    check(group: string, key: string, nowMs = Date.now()): RateLimitCheckResult {
      const rule = rules.get(group) ?? { limit: 60, windowMs: 60_000 };
      const normalizedKey = (key || "anonymous").trim().toLowerCase();
      const bucketKey = `${group}:${normalizedKey}`;
      const cutoff = nowMs - rule.windowMs;

      let timestamps = buckets.get(bucketKey);
      if (!timestamps) {
        pruneStaleBuckets(nowMs);
        timestamps = [];
        buckets.set(bucketKey, timestamps);
      }

      while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
        timestamps.shift();
      }

      if (timestamps.length >= rule.limit) {
        const oldest = timestamps[0]!;
        const retryAfterMs = Math.max(1, oldest + rule.windowMs - nowMs);
        const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec,
          limit: rule.limit,
        };
      }

      timestamps.push(nowMs);
      return {
        allowed: true,
        remaining: Math.max(0, rule.limit - timestamps.length),
        retryAfterSec: 0,
        limit: rule.limit,
      };
    },

    reset(): void {
      buckets.clear();
    },
  };
}

export function rateLimitResponse(retryAfterSec: number): Response {
  const retrySec = Math.max(1, Math.ceil(retryAfterSec));
  const res = errorResponse(
    429,
    "rate_limited",
    `Rate limit exceeded. Retry in ${retrySec}s.`,
    { retryAfterSec: retrySec },
  );
  const headers = new Headers(res.headers);
  headers.set("Retry-After", String(retrySec));
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
