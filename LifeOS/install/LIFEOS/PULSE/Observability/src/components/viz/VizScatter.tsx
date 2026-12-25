"use client";

/**
 * Scatter plot (F-052).
 * - Outlined circles (1.5px stroke + faint tint), optional size mapping.
 * - Hover/focus label rendered last with 3px `--surface` `paint-order: stroke` halo.
 * - Roving `tabIndex` with arrow-key traversal and `useVizTip` integration.
 */

import { useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { formatCompactNumber, niceTicks, seriesColor } from "@/lib/charts/scale";
import { TONE_VAR, useVizTip, type FigureTone, type VizTipData } from "@/lib/viz-types";

export interface VizScatterPoint {
  id: string;
  label: string;
  x: number;
  y: number;
  size?: number;
  tone?: FigureTone;
  group?: string;
  tip?: VizTipData;
}

export interface VizScatterProps {
  points: readonly VizScatterPoint[];
  xLabel?: string;
  yLabel?: string;
  formatX?: (v: number) => string;
  formatY?: (v: number) => string;
  width?: number;
  height?: number;
  emptyLabel?: string;
  ariaLabel?: string;
  onSelectPoint?: (point: VizScatterPoint) => void;
  className?: string;
}

export function VizScatter({
  points,
  xLabel,
  yLabel,
  formatX = formatCompactNumber,
  formatY = formatCompactNumber,
  width = 640,
  height = 300,
  emptyLabel = "Ingen datapunkter for spredningsdiagram",
  ariaLabel = "Spredningsdiagram",
  onSelectPoint,
  className,
}: VizScatterProps) {
  const tip = useVizTip();
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const pointRefs = useRef<Array<SVGCircleElement | null>>([]);

  const validPoints = points.filter(
    (p) => Number.isFinite(p.x) && Number.isFinite(p.y)
  );

  if (validPoints.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const margin = { top: 20, right: 20, bottom: xLabel ? 46 : 32, left: yLabel ? 64 : 50 };
  const innerW = Math.max(40, width - margin.left - margin.right);
  const innerH = Math.max(40, height - margin.top - margin.bottom);

  const xs = validPoints.map((p) => p.x);
  const ys = validPoints.map((p) => p.y);
  const xTicks = niceTicks(Math.min(...xs), Math.max(...xs), 4);
  const yTicks = niceTicks(Math.min(...ys), Math.max(...ys), 4);

  const xMin = xTicks[0];
  const xMax = xTicks[xTicks.length - 1] === xMin ? xMin + 1 : xTicks[xTicks.length - 1];
  const yMin = yTicks[0];
  const yMax = yTicks[yTicks.length - 1] === yMin ? yMin + 1 : yTicks[yTicks.length - 1];

  const xAt = (x: number) => margin.left + ((x - xMin) / (xMax - xMin)) * innerW;
  const yAt = (y: number) => margin.top + (1 - (y - yMin) / (yMax - yMin)) * innerH;

  const sizes = validPoints
    .map((p) => p.size)
    .filter((s): s is number => typeof s === "number" && Number.isFinite(s) && s > 0);
  const minSize = sizes.length > 0 ? Math.min(...sizes) : 1;
  const maxSize = sizes.length > 0 ? Math.max(...sizes) : 1;
  const radiusFor = (size?: number) => {
    if (size === undefined || !Number.isFinite(size) || maxSize === minSize) return 5.5;
    const t = Math.max(0, Math.min(1, (size - minSize) / (maxSize - minSize)));
    return 4.5 + t * 8.5;
  };

  // Assign deterministic group -> series colour
  const groups: string[] = [];
  for (const pt of validPoints) {
    if (pt.group && !groups.includes(pt.group)) groups.push(pt.group);
  }
  const colorFor = (pt: VizScatterPoint) => {
    if (pt.tone) return TONE_VAR[pt.tone];
    if (pt.group) return seriesColor(groups.indexOf(pt.group));
    return "var(--viz-1)";
  };

  const buildTip = (pt: VizScatterPoint): VizTipData =>
    pt.tip ?? {
      title: pt.label,
      subtitle: pt.group,
      rows: [
        { label: xLabel ?? "X", value: formatX(pt.x) },
        { label: yLabel ?? "Y", value: formatY(pt.y) },
      ],
    };

  const moveFocus = (nextIdx: number) => {
    const count = validPoints.length;
    const wrapped = ((nextIdx % count) + count) % count;
    setActiveIdx(wrapped);
    setHoveredIdx(wrapped);
    pointRefs.current[wrapped]?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<SVGCircleElement>, idx: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      moveFocus(idx + 1);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      moveFocus(idx - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      moveFocus(0);
    } else if (e.key === "End") {
      e.preventDefault();
      moveFocus(validPoints.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectPoint?.(validPoints[idx]);
    }
  };

  const highlightedPt = hoveredIdx !== null ? validPoints[hoveredIdx] : null;

  return (
    <div className={cn("viz-chart-shell", className)}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="viz-svg"
        role="img"
        aria-label={ariaLabel}
      >
        {/* Horizontal dashed grid & y-ticks */}
        {yTicks.map((tick) => {
          const y = yAt(tick);
          return (
            <g key={`y-${tick}`}>
              <line
                x1={margin.left}
                x2={width - margin.right}
                y1={y}
                y2={y}
                stroke={tick === 0 ? "var(--chart-axis)" : "var(--chart-grid)"}
                strokeWidth={1}
                strokeDasharray={tick === 0 ? undefined : "4 4"}
              />
              <text
                x={margin.left - 8}
                y={y + 4}
                textAnchor="end"
                className="viz-axis-text"
              >
                {formatY(tick)}
              </text>
            </g>
          );
        })}

        {/* Solid axes */}
        <line
          x1={margin.left}
          x2={width - margin.right}
          y1={height - margin.bottom}
          y2={height - margin.bottom}
          stroke="var(--chart-axis)"
          strokeWidth={1}
        />
        <line
          x1={margin.left}
          x2={margin.left}
          y1={margin.top}
          y2={height - margin.bottom}
          stroke="var(--chart-axis)"
          strokeWidth={1}
        />

        {/* X-ticks */}
        {xTicks.map((tick) => {
          const x = xAt(tick);
          return (
            <g key={`x-${tick}`}>
              <line
                x1={x}
                x2={x}
                y1={height - margin.bottom}
                y2={height - margin.bottom + 4}
                stroke="var(--chart-axis)"
                strokeWidth={1}
              />
              <text
                x={x}
                y={height - margin.bottom + 18}
                textAnchor="middle"
                className="viz-axis-text"
              >
                {formatX(tick)}
              </text>
            </g>
          );
        })}

        {xLabel && (
          <text
            x={margin.left + innerW / 2}
            y={height - 6}
            textAnchor="middle"
            className="viz-axis-label"
          >
            {xLabel}
          </text>
        )}

        {yLabel && (
          <text
            x={14}
            y={margin.top + innerH / 2}
            textAnchor="middle"
            transform={`rotate(-90 14 ${margin.top + innerH / 2})`}
            className="viz-axis-label"
          >
            {yLabel}
          </text>
        )}

        {/* Outlined scatter circles */}
        {validPoints.map((pt, idx) => {
          const cx = xAt(pt.x);
          const cy = yAt(pt.y);
          const r = radiusFor(pt.size);
          const stroke = colorFor(pt);
          const isActive = hoveredIdx === idx;
          const tipData = buildTip(pt);

          return (
            <circle
              key={pt.id}
              ref={(el) => {
                pointRefs.current[idx] = el;
              }}
              cx={cx}
              cy={cy}
              r={isActive ? r + 1.5 : r}
              className="viz-scatter-point"
              style={{
                stroke,
                fill: stroke,
                fillOpacity: isActive
                  ? "var(--chart-tint-strong)"
                  : "var(--chart-tint-alpha)",
              }}
              strokeWidth={1.5}
              tabIndex={idx === activeIdx ? 0 : -1}
              role="button"
              aria-label={`${pt.label}: ${formatX(pt.x)}, ${formatY(pt.y)}`}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              onClick={() => onSelectPoint?.(pt)}
              onPointerEnter={(e) => {
                setHoveredIdx(idx);
                tip.show({ anchor: e.currentTarget, data: tipData });
              }}
              onPointerLeave={(e) => {
                setHoveredIdx(null);
                tip.hide(e.currentTarget);
              }}
              onFocus={(e) => {
                setActiveIdx(idx);
                setHoveredIdx(idx);
                tip.show({ anchor: e.currentTarget, data: tipData });
              }}
              onBlur={(e) => {
                setHoveredIdx(null);
                tip.hide(e.currentTarget);
              }}
            />
          );
        })}

        {/* Hover / focus label rendered last with 3px --surface paint-order halo */}
        {highlightedPt && (
          <text
            x={Math.min(width - margin.right - 8, xAt(highlightedPt.x) + 10)}
            y={Math.max(margin.top + 14, yAt(highlightedPt.y) - 8)}
            className="viz-halo-label"
            style={{
              paintOrder: "stroke",
              stroke: "var(--surface)",
              strokeWidth: 3,
              strokeLinejoin: "round",
            }}
          >
            {highlightedPt.label}
          </text>
        )}
      </svg>
    </div>
  );
}

export default VizScatter;
