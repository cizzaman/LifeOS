"use client";

/**
 * Combined outlined bars + 1.5px straight line chart (F-052).
 * - Bars capped at 24px width, 1px outline + faint tint.
 * - Line breaks cleanly on `null` with a dot only on the final point before a `null` gap.
 * - Optional `dualAxis`: right-side legend key carries the line's colour while axis tick labels stay neutral `--muted`.
 */

import { cn } from "@/lib/utils";
import { finiteNumbers, formatCompactNumber, niceTicks } from "@/lib/charts/scale";
import { TONE_VAR, useVizTip, type FigureTone, type VizTipData } from "@/lib/viz-types";

export interface VizComboDatum {
  label: string;
  bar: number | null;
  line: number | null;
  tip?: VizTipData;
}

export interface VizComboProps {
  data: readonly VizComboDatum[];
  barLabel: string;
  lineLabel: string;
  barTone?: FigureTone;
  lineTone?: FigureTone;
  dualAxis?: boolean;
  formatBar?: (v: number) => string;
  formatLine?: (v: number) => string;
  height?: number;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

export function VizCombo({
  data,
  barLabel,
  lineLabel,
  barTone = "1",
  lineTone = "3",
  dualAxis = false,
  formatBar = formatCompactNumber,
  formatLine = formatCompactNumber,
  height = 260,
  emptyLabel = "Ingen datapunkter å vise",
  ariaLabel = "Kombinasjonsgraf",
  className,
}: VizComboProps) {
  const tip = useVizTip();

  if (data.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const barVals = finiteNumbers(data.map((d) => d.bar));
  const lineVals = finiteNumbers(data.map((d) => d.line));

  if (barVals.length === 0 && lineVals.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const leftSource = dualAxis ? barVals : [...barVals, ...lineVals];
  const leftMinRaw = leftSource.length > 0 ? Math.min(0, ...leftSource) : 0;
  const leftMaxRaw = leftSource.length > 0 ? Math.max(0, ...leftSource) : 1;
  const leftTicks = niceTicks(leftMinRaw, leftMaxRaw === leftMinRaw ? leftMinRaw + 1 : leftMaxRaw, 4);
  const leftMin = leftTicks[0];
  const leftMax = leftTicks[leftTicks.length - 1] === leftMin ? leftMin + 1 : leftTicks[leftTicks.length - 1];

  const rightTicks = dualAxis
    ? (() => {
        const rMin = lineVals.length > 0 ? Math.min(...lineVals) : 0;
        const rMax = lineVals.length > 0 ? Math.max(...lineVals) : 1;
        return niceTicks(rMin, rMax === rMin ? rMin + 1 : rMax, 4);
      })()
    : leftTicks;
  const rightMin = rightTicks[0];
  const rightMax =
    rightTicks[rightTicks.length - 1] === rightMin
      ? rightMin + 1
      : rightTicks[rightTicks.length - 1];

  const width = 680;
  const margin = { top: 18, right: dualAxis ? 54 : 16, bottom: 34, left: 54 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const yLeft = (v: number) =>
    margin.top + (1 - (v - leftMin) / (leftMax - leftMin)) * innerH;
  const yRight = (v: number) =>
    margin.top + (1 - (v - rightMin) / (rightMax - rightMin)) * innerH;

  const slot = innerW / data.length;
  const barW = Math.min(24, Math.max(6, slot * 0.56));
  const labelEvery = slot >= 56 ? 1 : slot >= 28 ? 2 : 3;
  const zeroY = yLeft(Math.max(leftMin, Math.min(leftMax, 0)));

  const barColor = TONE_VAR[barTone];
  const lineColor = TONE_VAR[lineTone];

  // Segment line points on null gaps
  const lineSegments: Array<Array<{ x: number; y: number; index: number }>> = [];
  const gapDots: Array<{ x: number; y: number; index: number }> = [];
  let curSeg: Array<{ x: number; y: number; index: number }> = [];

  for (let i = 0; i < data.length; i++) {
    const val = data[i].line;
    if (typeof val === "number" && Number.isFinite(val)) {
      const cx = margin.left + i * slot + slot / 2;
      const cy = dualAxis ? yRight(val) : yLeft(val);
      curSeg.push({ x: cx, y: cy, index: i });
    } else if (curSeg.length > 0) {
      gapDots.push(curSeg[curSeg.length - 1]);
      lineSegments.push(curSeg);
      curSeg = [];
    }
  }
  if (curSeg.length > 0) {
    lineSegments.push(curSeg);
    if (curSeg.length === 1) gapDots.push(curSeg[0]);
  }

  return (
    <div className={cn("viz-chart-shell", className)}>
      {/* Legend header: right-axis key carries line colour while axis ticks remain neutral --muted */}
      <div className="viz-legend-bar">
        <span className="viz-legend-item">
          <span aria-hidden="true" className="fig-key" style={{ color: barColor }} />
          <span>{barLabel}</span>
        </span>
        <span className="viz-legend-item" data-dual-axis-key={dualAxis ? "right" : "shared"}>
          <span aria-hidden="true" className="fig-key is-round" style={{ color: lineColor }} />
          <span>{lineLabel}</span>
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="viz-svg"
        role="img"
        aria-label={ariaLabel}
      >
        {/* Horizontal dashed grid & left axis ticks */}
        {leftTicks.map((tick) => {
          const y = yLeft(tick);
          return (
            <g key={`l-${tick}`}>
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
                {formatBar(tick)}
              </text>
            </g>
          );
        })}

        {/* Optional right axis ticks (neutral --muted) */}
        {dualAxis &&
          rightTicks.map((tick) => {
            const y = yRight(tick);
            return (
              <text
                key={`r-${tick}`}
                x={width - margin.right + 8}
                y={y + 4}
                textAnchor="start"
                className="viz-axis-text"
              >
                {formatLine(tick)}
              </text>
            );
          })}

        {/* Outlined bars */}
        {data.map((d, idx) => {
          if (typeof d.bar !== "number" || !Number.isFinite(d.bar)) return null;
          const cx = margin.left + idx * slot + slot / 2;
          const yVal = yLeft(d.bar);
          const yTop = Math.min(yVal, zeroY);
          const barH = Math.max(1.5, Math.abs(yVal - zeroY));

          return (
            <rect
              key={`bar-${idx}`}
              x={cx - barW / 2}
              y={yTop}
              width={barW}
              height={barH}
              rx={1}
              style={{
                stroke: barColor,
                fill: barColor,
                fillOpacity: "var(--chart-tint-alpha)",
              }}
              strokeWidth={1}
            />
          );
        })}

        {/* Straight 1.5px line segments */}
        {lineSegments.map((seg, sIdx) => {
          if (seg.length < 2) return null;
          const pathD = seg
            .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
            .join(" ");
          return (
            <path
              key={`line-${sIdx}`}
              d={pathD}
              fill="none"
              stroke={lineColor}
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          );
        })}

        {gapDots.map((pt) => (
          <circle key={`dot-${pt.index}`} cx={pt.x} cy={pt.y} r={2.2} fill={lineColor} />
        ))}

        {/* X labels + full-column accessible hover/focus hit targets */}
        {data.map((d, idx) => {
          const x = margin.left + idx * slot;
          const cx = x + slot / 2;
          const showLabel = idx % labelEvery === 0 || idx === data.length - 1;
          const tipData: VizTipData = d.tip ?? {
            title: d.label,
            rows: [
              {
                label: barLabel,
                value: d.bar !== null ? formatBar(d.bar) : "Mangler data",
                color: barTone,
              },
              {
                label: lineLabel,
                value: d.line !== null ? formatLine(d.line) : "Mangler data",
                color: lineTone,
              },
            ],
          };

          return (
            <g key={`hit-${idx}`}>
              {showLabel && (
                <text
                  x={cx}
                  y={height - margin.bottom + 18}
                  textAnchor="middle"
                  className="viz-axis-text"
                >
                  {d.label}
                </text>
              )}
              <rect
                x={x}
                y={margin.top}
                width={slot}
                height={innerH}
                fill="transparent"
                tabIndex={0}
                role="img"
                aria-label={`${d.label}: ${barLabel} ${
                  d.bar !== null ? formatBar(d.bar) : "ingen data"
                }, ${lineLabel} ${d.line !== null ? formatLine(d.line) : "ingen data"}`}
                className="viz-hit-band"
                onPointerEnter={(e) => tip.show({ anchor: e.currentTarget, data: tipData })}
                onPointerLeave={(e) => tip.hide(e.currentTarget)}
                onFocus={(e) => tip.show({ anchor: e.currentTarget, data: tipData })}
                onBlur={(e) => tip.hide(e.currentTarget)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export default VizCombo;
