/**
 * Shared statistical scale, bucketing, tick, and typographic number helpers
 * for LifeOS Pulse visualizations (`VizSparkline`, `VizRanking`, `VizHeatmap`,
 * `VizMultiples`, `VizScatter`, `VizWaterfall`, `VizCombo`, `VizRing`, `StatTile`).
 */

/** Typographic Unicode minus sign (U+2212) — never use ASCII hyphen for negative deltas. */
export const UNICODE_MINUS = "\u2212";

export interface RobustDomainOptions {
  lowPct?: number;
  highPct?: number;
  includeZero?: boolean;
}

export interface RobustDomainResult {
  min: number;
  max: number;
  clippedLow: boolean;
  clippedHigh: boolean;
}

/** Filter out null, undefined, NaN, and Infinity values. */
export function finiteNumbers(values: ReadonlyArray<number | null | undefined>): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out.push(v);
    }
  }
  return out;
}

/** Linearly interpolated percentile on an already-sorted ascending array (pct in [0, 100]). */
export function percentileSorted(sorted: readonly number[], pct: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.max(0, Math.min(100, pct));
  const idx = (clamped / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const t = idx - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * t;
}

/**
 * Compute a robust y-domain (default 2nd–98th percentile) so extreme outliers do not
 * flatten peer series in `VizMultiples`. Always returns a non-degenerate range (`min < max`).
 */
export function robustDomain(
  values: ReadonlyArray<number | null | undefined>,
  opts: RobustDomainOptions = {}
): RobustDomainResult {
  const lowPct = opts.lowPct ?? 2;
  const highPct = opts.highPct ?? 98;
  const includeZero = opts.includeZero ?? false;

  const valid = finiteNumbers(values);
  if (valid.length === 0) {
    return { min: 0, max: 1, clippedLow: false, clippedHigh: false };
  }

  valid.sort((a, b) => a - b);
  const absMin = valid[0];
  const absMax = valid[valid.length - 1];

  if (valid.length === 1 || absMin === absMax) {
    const v = valid[0];
    if (includeZero) {
      if (v === 0) return { min: 0, max: 1, clippedLow: false, clippedHigh: false };
      if (v > 0) return { min: 0, max: v, clippedLow: false, clippedHigh: false };
      return { min: v, max: 0, clippedLow: false, clippedHigh: false };
    }
    const pad = Math.abs(v) > 0 ? Math.abs(v) * 0.1 : 1;
    return { min: v - pad, max: v + pad, clippedLow: false, clippedHigh: false };
  }

  let min = percentileSorted(valid, Math.min(lowPct, highPct));
  let max = percentileSorted(valid, Math.max(lowPct, highPct));

  if (max <= min) {
    // Percentile slice collapsed (for example, >96% identical values); fall back to observed range.
    min = absMin;
    max = absMax;
  }

  if (includeZero) {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }

  if (max <= min) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1;
    min -= pad;
    max += pad;
  }

  const eps = 1e-12 * Math.max(1, Math.abs(min), Math.abs(max));
  return {
    min,
    max,
    clippedLow: absMin < min - eps,
    clippedHigh: absMax > max + eps,
  };
}

/**
 * Compute `count - 1` quantile boundary thresholds for sequential scales (default 7 steps
 * mapping to `--viz-seq-1` .. `--viz-seq-7`).
 */
export function quantileBuckets(
  values: ReadonlyArray<number | null | undefined>,
  count = 7
): number[] {
  const steps = Math.max(1, Math.floor(count));
  if (steps <= 1) return [];

  const valid = finiteNumbers(values);
  if (valid.length === 0) return [];

  valid.sort((a, b) => a - b);
  const thresholds: number[] = [];
  for (let i = 1; i < steps; i++) {
    thresholds.push(percentileSorted(valid, (i / steps) * 100));
  }
  return thresholds;
}

/**
 * Resolve a numeric value against quantile thresholds into a 1-based step index `1..(thresholds.length + 1)`.
 */
export function quantileStep(value: number, thresholds: readonly number[]): number {
  if (!Number.isFinite(value) || thresholds.length === 0) return 1;
  let step = 1;
  for (let i = 0; i < thresholds.length; i++) {
    if (value > thresholds[i]) {
      step = i + 2;
    } else {
      break;
    }
  }
  return step;
}

/**
 * Compute symmetric clamping limit for a diverging scale around zero using the `pct`-th
 * percentile of `|x|` (default 90th percentile for `--viz-neg-1..3` / `--viz-mid` / `--viz-pos-1..3`).
 */
export function divergingScaleLimit(
  values: ReadonlyArray<number | null | undefined>,
  pct = 90
): number {
  const valid = finiteNumbers(values);
  if (valid.length === 0) return 0;

  const magnitudes = valid.map((v) => Math.abs(v)).sort((a, b) => a - b);
  const maxAbs = magnitudes[magnitudes.length - 1];
  if (maxAbs === 0) return 0;

  const limit = percentileSorted(magnitudes, pct);
  return limit > 0 ? limit : maxAbs;
}

/**
 * Map a numeric value to a discrete diverging bucket `-3 | -2 | -1 | 0 | 1 | 2 | 3`
 * given a symmetric scale limit from `divergingScaleLimit`.
 */
export function divergingBucket(
  value: number,
  limit: number
): -3 | -2 | -1 | 0 | 1 | 2 | 3 {
  if (!Number.isFinite(value) || value === 0 || limit <= 0) return 0;
  const ratio = Math.min(1, Math.abs(value) / limit);
  if (ratio < 0.08) return 0;
  const sign = value > 0 ? 1 : -1;
  if (ratio < 0.38) return (sign * 1) as -1 | 1;
  if (ratio < 0.72) return (sign * 2) as -2 | 2;
  return (sign * 3) as -3 | 3;
}

/**
 * Replace any ASCII hyphen-minus at the start of a numeric string with typographic Unicode minus `−`.
 */
export function withTypographicMinus(text: string): string {
  return text.replace(/^-/, UNICODE_MINUS);
}

/**
 * Format a signed delta value using `+` for positive values, typographic Unicode minus `−`
 * (`\u2212`) for negative values, and unsigned zero for `0` / `-0`.
 */
export function formatSignedDelta(
  value: number,
  format?: (n: number) => string
): string {
  if (!Number.isFinite(value)) return "—";
  const fmt = format ?? ((n: number) => defaultNumberFormat(n));
  if (value === 0) {
    return fmt(0).replace(/^[+\-\u2212]/, "");
  }
  const absFormatted = fmt(Math.abs(value)).replace(/^[+\-\u2212]/, "");
  return value > 0 ? `+${absFormatted}` : `${UNICODE_MINUS}${absFormatted}`;
}

function defaultNumberFormat(n: number): string {
  const abs = Math.abs(n);
  if (Number.isInteger(n)) return String(abs);
  if (abs >= 100) return abs.toFixed(0);
  if (abs >= 10) return abs.toFixed(1).replace(/\.0$/, "");
  return abs.toFixed(2).replace(/\.?0+$/, "");
}

/** Format a number compactly with typographic minus for negative values. */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const neg = value < 0;
  const abs = Math.abs(value);
  let body: string;
  if (abs >= 1_000_000_000) {
    body = `${(abs / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  } else if (abs >= 1_000_000) {
    body = `${(abs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  } else if (abs >= 10_000) {
    body = `${(abs / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  } else if (Number.isInteger(abs)) {
    body = String(abs);
  } else if (abs >= 100) {
    body = abs.toFixed(0);
  } else {
    body = abs.toFixed(1).replace(/\.0$/, "");
  }
  return neg && abs > 0 ? `${UNICODE_MINUS}${body}` : body;
}

/** Choose a clean 1 / 2 / 2.5 / 5 × 10^k tick step for a given numeric span. */
export function niceStep(span: number, targetCount = 4): number {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const count = Math.max(1, targetCount);
  const raw = span / count;
  const exp = Math.floor(Math.log10(raw));
  const pow = Math.pow(10, exp);
  const frac = raw / pow;
  if (frac <= 1) return 1 * pow;
  if (frac <= 2) return 2 * pow;
  if (frac <= 2.5) return 2.5 * pow;
  if (frac <= 5) return 5 * pow;
  return 10 * pow;
}

/** Generate clean rounded ticks spanning `[min, max]` (typically 3–6 ticks). */
export function niceTicks(min: number, max: number, targetCount = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) {
    if (min === 0) return [0, 1];
    return min > 0 ? [0, min] : [min, 0];
  }
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const step = niceStep(hi - lo, targetCount);
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  const maxSteps = 20;
  for (let i = 0; i <= maxSteps; i++) {
    const val = Number((start + i * step).toPrecision(12));
    ticks.push(Object.is(val, -0) ? 0 : val);
    if (val >= end - step * 1e-6) break;
  }
  return ticks;
}

/** Fixed series colour sequence `--viz-1` through `--viz-8` (cyclic). */
export function seriesColor(index: number): string {
  const slot = ((index % 8) + 8) % 8;
  return `var(--viz-${slot + 1})`;
}
