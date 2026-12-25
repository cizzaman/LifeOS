"use client";

/**
 * Waterfall chart (F-052).
 * - Floating outlined bars (max 24px wide) with dashed connector hairlines between steps.
 * - `start`, `subtotal`, and `total` anchor to zero; `delta` floats from running total.
 * - Subtotals/totals visually separated by a hairline in the compact `< 460px` 2-line mobile breakdown.
 */

import { cn } from "@/lib/utils";
import {
  formatCompactNumber,
  formatSignedDelta,
  niceTicks,
} from "@/lib/charts/scale";
import { TONE_VAR, useVizTip, type FigureTone, type VizTipData } from "@/lib/viz-types";

export interface VizWaterfallStep {
  id?: string;
  label: string;
  delta?: number;
  total?: number;
  kind: "start" | "delta" | "subtotal" | "total";
  tone?: FigureTone;
  tip?: VizTipData;
}

export interface VizWaterfallProps {
  steps: readonly VizWaterfallStep[];
  formatValue?: (v: number) => string;
  unit?: string;
  height?: number;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

export interface ComputedWaterfallBar {
  id: string;
  label: string;
  kind: VizWaterfallStep["kind"];
  from: number;
  to: number;
  displayValue: number;
  color: string;
  tip?: VizTipData;
}

export function computeWaterfallBars(
  steps: readonly VizWaterfallStep[]
): ComputedWaterfallBar[] {
  const result: ComputedWaterfallBar[] = [];
  let running = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const id = step.id ?? `${step.kind}-${i}`;

    if (step.kind === "start") {
      const val = step.total ?? step.delta ?? 0;
      running = val;
      result.push({
        id,
        label: step.label,
        kind: step.kind,
        from: 0,
        to: val,
        displayValue: val,
        color: step.tone ? TONE_VAR[step.tone] : "var(--viz-1)",
        tip: step.tip,
      });
    } else if (step.kind === "delta") {
      const d = step.delta ?? 0;
      const from = running;
      const to = running + d;
      running = to;
      result.push({
        id,
        label: step.label,
        kind: step.kind,
        from,
        to,
        displayValue: d,
        color: step.tone
          ? TONE_VAR[step.tone]
          : d >= 0
            ? "var(--viz-good)"
            : "var(--viz-bad)",
        tip: step.tip,
      });
    } else {
      const total = step.total ?? running;
      running = total;
      result.push({
        id,
        label: step.label,
        kind: step.kind,
        from: 0,
        to: total,
        displayValue: total,
        color: step.tone ? TONE_VAR[step.tone] : "var(--viz-2)",
        tip: step.tip,
      });
    }
  }

  return result;
}

export function VizWaterfall({
  steps,
  formatValue = formatCompactNumber,
  unit,
  height = 260,
  emptyLabel = "Ingen steg å vise",
  ariaLabel = "Fossefallsdiagram",
  className,
}: VizWaterfallProps) {
  const tip = useVizTip();

  if (steps.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const bars = computeWaterfallBars(steps);
  const allVals = [0, ...bars.flatMap((b) => [b.from, b.to])];
  const ticks = niceTicks(Math.min(...allVals), Math.max(...allVals), 4);
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1] === yMin ? yMin + 1 : ticks[ticks.length - 1];

  const width = 680;
  const margin = { top: 20, right: 16, bottom: 38, left: 54 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const yAt = (v: number) => margin.top + (1 - (v - yMin) / (yMax - yMin)) * innerH;
  const slot = innerW / bars.length;
  const barW = Math.min(24, Math.max(8, slot * 0.56));
  const labelEvery = slot >= 56 ? 1 : slot >= 30 ? 2 : 3;

  const fmtStepVal = (bar: ComputedWaterfallBar) => {
    const raw =
      bar.kind === "delta"
        ? formatSignedDelta(bar.displayValue, formatValue)
        : formatValue(bar.displayValue);
    return unit ? `${raw} ${unit}` : raw;
  };

  const buildTip = (bar: ComputedWaterfallBar): VizTipData =>
    bar.tip ?? {
      title: bar.label,
      rows: [
        {
          label: bar.kind === "delta" ? "Endring" : "Sum",
          value: fmtStepVal(bar),
          color: bar.color,
        },
        ...(bar.kind === "delta"
          ? [{ label: "Ny sum", value: unit ? `${formatValue(bar.to)} ${unit}` : formatValue(bar.to), muted: true }]
          : []),
      ],
    };

  return (
    <div className={cn("viz-waterfall-wrap", className)}>
      {/* Desktop / tablet SVG chart */}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="viz-svg viz-waterfall-svg"
        role="img"
        aria-label={ariaLabel}
      >
        {/* Horizontal grid & y-axis */}
        {ticks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={`wf-y-${tick}`}>
              <line
                x1={margin.left}
                x2={width - margin.right}
                y1={y}
                y2={y}
                stroke={tick === 0 ? "var(--chart-axis)" : "var(--chart-grid)"}
                strokeWidth={1}
                strokeDasharray={tick === 0 ? undefined : "4 4"}
              />
              <text x={margin.left - 8} y={y + 4} textAnchor="end" className="viz-axis-text">
                {formatValue(tick)}
              </text>
            </g>
          );
        })}

        {/* Connector hairlines between consecutive bars */}
        {bars.map((bar, idx) => {
          if (idx >= bars.length - 1) return null;
          const x1 = margin.left + idx * slot + slot / 2 + barW / 2;
          const x2 = margin.left + (idx + 1) * slot + slot / 2 - barW / 2;
          const y = yAt(bar.to);
          return (
            <line
              key={`conn-${bar.id}`}
              x1={x1}
              x2={x2}
              y1={y}
              y2={y}
              stroke="var(--chart-axis)"
              strokeWidth={1}
              strokeDasharray="2 2"
            />
          );
        })}

        {/* Floating bars + focus targets */}
        {bars.map((bar, idx) => {
          const cx = margin.left + idx * slot + slot / 2;
          const x = cx - barW / 2;
          const yTop = Math.min(yAt(bar.from), yAt(bar.to));
          const yBot = Math.max(yAt(bar.from), yAt(bar.to));
          const barH = Math.max(2, yBot - yTop);
          const tipData = buildTip(bar);
          const showLabel = idx % labelEvery === 0 || idx === bars.length - 1;

          return (
            <g key={bar.id}>
              <rect
                x={x}
                y={yTop}
                width={barW}
                height={barH}
                rx={1}
                style={{
                  stroke: bar.color,
                  fill: bar.color,
                  fillOpacity: "var(--chart-tint-alpha)",
                }}
                strokeWidth={1}
                className="viz-waterfall-bar"
                tabIndex={0}
                role="img"
                aria-label={`${bar.label}: ${fmtStepVal(bar)}`}
                onPointerEnter={(e) => tip.show({ anchor: e.currentTarget, data: tipData })}
                onPointerLeave={(e) => tip.hide(e.currentTarget)}
                onFocus={(e) => tip.show({ anchor: e.currentTarget, data: tipData })}
                onBlur={(e) => tip.hide(e.currentTarget)}
              />
              {showLabel && (
                <text
                  x={cx}
                  y={height - margin.bottom + 18}
                  textAnchor="middle"
                  className="viz-axis-text"
                >
                  {bar.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {/* Narrow-container 2-line breakdown (< 460px via container query) */}
      <ol className="viz-waterfall-mobile" aria-label={`${ariaLabel} (liste)`}>
        {bars.map((bar) => {
          const isSummary = bar.kind === "subtotal" || bar.kind === "total";
          return (
            <li
              key={`mob-${bar.id}`}
              className={cn("viz-waterfall-mobile-row", isSummary && "is-summary")}
            >
              <div className="viz-waterfall-mobile-top">
                <span className="viz-waterfall-mobile-label">
                  <span aria-hidden="true" className="fig-key" style={{ color: bar.color }} />
                  <span>{bar.label}</span>
                </span>
                <span className="viz-waterfall-mobile-val tabular-nums">
                  {fmtStepVal(bar)}
                </span>
              </div>
              {bar.kind === "delta" && (
                <div className="viz-waterfall-mobile-sub tabular-nums">
                  Sum etter steg: {formatValue(bar.to)}
                  {unit ? ` ${unit}` : ""}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default VizWaterfall;
