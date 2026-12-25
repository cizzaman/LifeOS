import { describe, expect, test } from "bun:test";
import {
  UNICODE_MINUS,
  divergingBucket,
  divergingScaleLimit,
  formatCompactNumber,
  formatSignedDelta,
  niceStep,
  niceTicks,
  quantileBuckets,
  quantileStep,
  robustDomain,
  seriesColor,
} from "./scale";

describe("robustDomain", () => {
  test("handles empty and all-null arrays without NaN or degenerate range", () => {
    expect(robustDomain([])).toEqual({
      min: 0,
      max: 1,
      clippedLow: false,
      clippedHigh: false,
    });
    expect(robustDomain([null, null, undefined, Number.NaN, Number.POSITIVE_INFINITY])).toEqual({
      min: 0,
      max: 1,
      clippedLow: false,
      clippedHigh: false,
    });
  });

  test("handles single value with and without includeZero", () => {
    const single = robustDomain([42]);
    expect(single.min).toBeLessThan(42);
    expect(single.max).toBeGreaterThan(42);
    expect(single.clippedLow).toBe(false);
    expect(single.clippedHigh).toBe(false);

    expect(robustDomain([42], { includeZero: true })).toEqual({
      min: 0,
      max: 42,
      clippedLow: false,
      clippedHigh: false,
    });
    expect(robustDomain([-15], { includeZero: true })).toEqual({
      min: -15,
      max: 0,
      clippedLow: false,
      clippedHigh: false,
    });
    expect(robustDomain([0], { includeZero: true })).toEqual({
      min: 0,
      max: 1,
      clippedLow: false,
      clippedHigh: false,
    });
  });

  test("clips extreme high and low outliers at 2nd–98th percentile", () => {
    const normal = Array.from({ length: 100 }, (_, i) => i + 1);
    const withOutliers = [-5000, ...normal, 99999];
    const domain = robustDomain(withOutliers);
    expect(domain.clippedLow).toBe(true);
    expect(domain.clippedHigh).toBe(true);
    expect(domain.min).toBeGreaterThan(-5000);
    expect(domain.max).toBeLessThan(99999);
    expect(domain.min).toBeLessThan(domain.max);
  });

  test("falls back to observed bounds when percentile slice collapses on mostly constant values", () => {
    const mostlyConstant = [...Array(98).fill(10), 50];
    const domain = robustDomain(mostlyConstant);
    expect(domain.min).toBe(10);
    expect(domain.max).toBe(50);
  });

  test("includeZero expands domain to include zero", () => {
    const domain = robustDomain([50, 60, 70, 80, 90], { includeZero: true });
    expect(domain.min).toBe(0);
    expect(domain.max).toBeGreaterThan(80);
  });
});

describe("quantileBuckets & quantileStep", () => {
  test("handles empty and single values safely", () => {
    expect(quantileBuckets([])).toEqual([]);
    expect(quantileBuckets([null])).toEqual([]);
    expect(quantileBuckets([7], 7)).toEqual([7, 7, 7, 7, 7, 7]);
    expect(quantileBuckets([1, 2, 3], 1)).toEqual([]);
  });

  test("produces 6 monotonic boundaries for 7 sequential buckets", () => {
    const vals = Array.from({ length: 70 }, (_, i) => i + 1);
    const thresholds = quantileBuckets(vals, 7);
    expect(thresholds).toHaveLength(6);
    for (let i = 1; i < thresholds.length; i++) {
      expect(thresholds[i]).toBeGreaterThanOrEqual(thresholds[i - 1]);
    }
    expect(quantileStep(1, thresholds)).toBe(1);
    expect(quantileStep(70, thresholds)).toBe(7);
    expect(quantileStep(35, thresholds)).toBe(4);
  });
});

describe("divergingScaleLimit & divergingBucket", () => {
  test("handles empty, null, and all-zero inputs", () => {
    expect(divergingScaleLimit([])).toBe(0);
    expect(divergingScaleLimit([null, 0, 0])).toBe(0);
    expect(divergingBucket(5, 0)).toBe(0);
  });

  test("clamps at 90th percentile of |x| so a single outlier does not wash out normal changes", () => {
    const vals = [-10, -8, -5, -2, 0, 2, 4, 6, 8, 10, 500];
    const limit = divergingScaleLimit(vals, 90);
    expect(limit).toBeLessThan(50);
    expect(limit).toBeGreaterThanOrEqual(8);
    expect(divergingBucket(0, limit)).toBe(0);
    expect(divergingBucket(limit, limit)).toBe(3);
    expect(divergingBucket(-limit, limit)).toBe(-3);
    expect(divergingBucket(limit * 0.2, limit)).toBe(1);
    expect(divergingBucket(-limit * 0.55, limit)).toBe(-2);
  });

  test("falls back to maxAbs when 90th percentile is zero on sparse series", () => {
    const sparse = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 12];
    expect(divergingScaleLimit(sparse, 90)).toBe(12);
  });
});

describe("formatSignedDelta", () => {
  test("always uses typographic Unicode minus U+2212 for negative numbers", () => {
    const neg = formatSignedDelta(-12.5);
    expect(neg).toBe(`${UNICODE_MINUS}12.5`);
    expect(neg.startsWith("-")).toBe(false);
    expect(neg.startsWith("\u2212")).toBe(true);
  });

  test("formats positive, zero, negative-zero, and custom formatters cleanly", () => {
    expect(formatSignedDelta(4.2)).toBe("+4.2");
    expect(formatSignedDelta(0)).toBe("0");
    expect(formatSignedDelta(-0)).toBe("0");
    expect(formatSignedDelta(Number.NaN)).toBe("—");
    expect(formatSignedDelta(-8, (n) => `${n}%`)).toBe(`${UNICODE_MINUS}8%`);
    expect(formatSignedDelta(15, (n) => `${n} ms`)).toBe("+15 ms");
  });
});

describe("niceStep, niceTicks, formatCompactNumber & seriesColor", () => {
  test("computes clean ticks and compact numbers with typographic minus", () => {
    expect(niceStep(100, 4)).toBe(25);
    const ticks = niceTicks(0, 93, 4);
    expect(ticks[0]).toBe(0);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(93);
    expect(formatCompactNumber(-12500)).toBe(`${UNICODE_MINUS}12.5k`);
    expect(formatCompactNumber(1500000)).toBe("1.5M");
    expect(seriesColor(0)).toBe("var(--viz-1)");
    expect(seriesColor(7)).toBe("var(--viz-8)");
    expect(seriesColor(8)).toBe("var(--viz-1)");
  });
});
