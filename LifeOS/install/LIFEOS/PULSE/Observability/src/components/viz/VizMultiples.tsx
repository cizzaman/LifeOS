"use client";

/**
 * Small-multiples line grid (F-051).
 * - `sharedScale="robust"` (default): 2nd–98th percentile via `robustDomain()`.
 *   Outliers outside the clamped domain are plotted at the edge with `▲` / `▼` markers + footnote.
 * - `sharedScale="exact"` or `"independent"` also supported.
 * - Straight 1.5px line segments, gaps on `null`, dot only before `null` gap, optional red dashed `threshold`,
 *   `staleLabel` pill, and click highlight (`aria-pressed`).
 */

import { useState } from "react";
import { cn } from "@/lib/utils";
import {
  finiteNumbers,
  formatCompactNumber,
  robustDomain,
  seriesColor,
} from "@/lib/charts/scale";
import {
  TONE_VAR,
  useVizTipProps,
  type FigureTone,
  type VizTipData,
} from "@/lib/viz-types";

export interface VizMultipleSeries {
  id: string;
  label: string;
  subtitle?: string;
  values: ReadonlyArray<number | null>;
  labels?: readonly string[];
  tone?: FigureTone;
  latestFormatted?: string;
  staleLabel?: string;
  tip?: VizTipData;
}

export interface VizMultiplesProps {
  series: readonly VizMultipleSeries[];
  sharedScale?: "robust" | "exact" | "independent";
  threshold?: { value: number; label?: string };
  formatValue?: (v: number) => string;
  activeId?: string | null;
  onSelectSeries?: (id: string | null) => void;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

function resolveDomain(
  values: ReadonlyArray<number | null>,
  mode: "robust" | "exact"
): { min: number; max: number } {
  if (mode === "robust") {
    const d = robustDomain(values);
    return { min: d.min, max: d.max };
  }
  const nums = finiteNumbers(values);
  if (nums.length === 0) return { min: 0, max: 1 };
  let min = Math.min(...nums);
  let max = Math.max(...nums);
  if (min === max) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1;
    min -= pad;
    max += pad;
  }
  return { min, max };
}

function MultipleTile({
  item,
  index,
  domain,
  threshold,
  formatVal,
  isSelected,
  isDimmed,
  onToggle,
}: {
  item: VizMultipleSeries;
  index: number;
  domain: { min: number; max: number };
  threshold?: { value: number; label?: string };
  formatVal: (v: number) => string;
  isSelected: boolean;
  isDimmed: boolean;
  onToggle: () => void;
}) {
  const w = 220;
  const h = 72;
  const padL = 6;
  const padR = 6;
  const padT = 14;
  const padB = 14;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const span = Math.max(domain.max - domain.min, 1e-9);

  const n = item.values.length;
  const xAt = (i: number) => (n <= 1 ? padL + innerW / 2 : padL + (i / (n - 1)) * innerW);
  const yAt = (v: number) => {
    const clamped = Math.max(domain.min, Math.min(domain.max, v));
    return padT + (1 - (clamped - domain.min) / span) * innerH;
  };

  const segments: Array<Array<{ x: number; y: number; index: number }>> = [];
  const gapDots: Array<{ x: number; y: number; index: number }> = [];
  const clippedHighPts: Array<{ x: number; index: number; value: number }> = [];
  const clippedLowPts: Array<{ x: number; index: number; value: number }> = [];

  let current: Array<{ x: number; y: number; index: number }> = [];
  let latestValue: number | null = null;

  for (let i = 0; i < n; i++) {
    const v = item.values[i];
    if (typeof v === "number" && Number.isFinite(v)) {
      latestValue = v;
      const x = xAt(i);
      const y = yAt(v);
      current.push({ x, y, index: i });
      if (v > domain.max) clippedHighPts.push({ x, index: i, value: v });
      else if (v < domain.min) clippedLowPts.push({ x, index: i, value: v });
    } else if (current.length > 0) {
      gapDots.push(current[current.length - 1]);
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    segments.push(current);
    if (current.length === 1) {
      gapDots.push(current[0]);
    }
  }

  const stroke = item.tone ? TONE_VAR[item.tone] : seriesColor(index);
  const thresholdY =
    threshold && threshold.value >= domain.min && threshold.value <= domain.max
      ? yAt(threshold.value)
      : null;

  const autoTip: VizTipData = item.tip ?? {
    title: item.label,
    subtitle: item.subtitle,
    rows: [
      {
        label: "Siste verdi",
        value:
          item.latestFormatted ?? (latestValue !== null ? formatVal(latestValue) : "Ingen data"),
        color: item.tone ?? (String((index % 8) + 1) as FigureTone),
      },
      ...(clippedHighPts.length > 0
        ? [
            {
              label: "Over øvre grense (▲)",
              value: formatVal(Math.max(...clippedHighPts.map((p) => p.value))),
              muted: true,
            },
          ]
        : []),
      ...(clippedLowPts.length > 0
        ? [
            {
              label: "Under nedre grense (▼)",
              value: formatVal(Math.min(...clippedLowPts.map((p) => p.value))),
              muted: true,
            },
          ]
        : []),
    ],
  };

  const tipProps = useVizTipProps(autoTip);

  return (
    <button
      type="button"
      aria-pressed={isSelected}
      onClick={onToggle}
      className={cn(
        "viz-multiple-card",
        isSelected && "is-selected",
        isDimmed && "is-dimmed"
      )}
      data-series-id={item.id}
      {...tipProps}
    >
      <div className="viz-multiple-head">
        <div className="viz-multiple-title-wrap">
          <span aria-hidden="true" className="fig-key" style={{ color: stroke }} />
          <span className="viz-multiple-title">{item.label}</span>
        </div>
        <div className="viz-multiple-meta">
          {item.staleLabel && (
            <span className="viz-multiple-stale" data-stale-label="true">
              {item.staleLabel}
            </span>
          )}
          <span className="viz-multiple-latest tabular-nums">
            {item.latestFormatted ?? (latestValue !== null ? formatVal(latestValue) : "—")}
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="viz-multiple-svg"
        role="img"
        aria-label={`${item.label} serie`}
      >
        {/* Horizontal dashed grid */}
        <line
          x1={padL}
          x2={w - padR}
          y1={padT}
          y2={padT}
          stroke="var(--chart-grid)"
          strokeWidth={1}
          strokeDasharray="4 4"
        />
        <line
          x1={padL}
          x2={w - padR}
          y1={padT + innerH / 2}
          y2={padT + innerH / 2}
          stroke="var(--chart-grid)"
          strokeWidth={1}
          strokeDasharray="4 4"
        />
        <line
          x1={padL}
          x2={w - padR}
          y1={h - padB}
          y2={h - padB}
          stroke="var(--chart-axis)"
          strokeWidth={1}
        />

        {thresholdY !== null && (
          <line
            x1={padL}
            x2={w - padR}
            y1={thresholdY}
            y2={thresholdY}
            stroke="var(--red)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        )}

        {segments.map((seg, sIdx) => {
          if (seg.length < 2) return null;
          const d = seg
            .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
            .join(" ");
          return (
            <path
              key={sIdx}
              d={d}
              fill="none"
              stroke={stroke}
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          );
        })}

        {gapDots.map((pt) => (
          <circle key={`gap-${pt.index}`} cx={pt.x} cy={pt.y} r={2.2} fill={stroke} />
        ))}

        {clippedHighPts.map((pt) => (
          <text
            key={`hi-${pt.index}`}
            x={pt.x}
            y={padT - 2}
            textAnchor="middle"
            fill={stroke}
            className="viz-outlier-mark"
            data-outlier="high"
          >
            ▲
          </text>
        ))}

        {clippedLowPts.map((pt) => (
          <text
            key={`lo-${pt.index}`}
            x={pt.x}
            y={h - 2}
            textAnchor="middle"
            fill={stroke}
            className="viz-outlier-mark"
            data-outlier="low"
          >
            ▼
          </text>
        ))}
      </svg>
    </button>
  );
}

export function VizMultiples({
  series,
  sharedScale = "robust",
  threshold,
  formatValue,
  activeId,
  onSelectSeries,
  emptyLabel = "Ingen serier å vise",
  ariaLabel = "Små multipler",
  className,
}: VizMultiplesProps) {
  const [internalActive, setInternalActive] = useState<string | null>(null);

  if (series.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const selectedId = activeId !== undefined ? activeId : internalActive;
  const formatVal = formatValue ?? formatCompactNumber;

  const allValues = series.flatMap((s) => s.values);
  const sharedRobust = sharedScale === "robust" ? robustDomain(allValues) : null;
  const sharedExact = sharedScale === "exact" ? resolveDomain(allValues, "exact") : null;

  const hasClippedOutliers =
    sharedRobust !== null && (sharedRobust.clippedLow || sharedRobust.clippedHigh);

  const handleToggle = (id: string) => {
    const next = selectedId === id ? null : id;
    if (activeId === undefined) setInternalActive(next);
    onSelectSeries?.(next);
  };

  return (
    <div className={cn("viz-multiples", className)} aria-label={ariaLabel}>
      <div className="viz-multiples-grid">
        {series.map((item, idx) => {
          const domain =
            sharedScale === "independent"
              ? resolveDomain(item.values, "exact")
              : sharedScale === "robust" && sharedRobust
                ? { min: sharedRobust.min, max: sharedRobust.max }
                : (sharedExact ?? { min: 0, max: 1 });

          return (
            <MultipleTile
              key={item.id}
              item={item}
              index={idx}
              domain={domain}
              threshold={threshold}
              formatVal={formatVal}
              isSelected={selectedId === item.id}
              isDimmed={selectedId !== null && selectedId !== item.id}
              onToggle={() => handleToggle(item.id)}
            />
          );
        })}
      </div>

      {hasClippedOutliers && (
        <p className="viz-footnote" data-outlier-footnote="true">
          Felles skala (2.–98. persentil): uteliggere markert med ▲ / ▼ ved kanten.
        </p>
      )}
    </div>
  );
}

export default VizMultiples;
