"use client";

/**
 * Compact inline sparkline (F-048).
 * - Straight 1.5px line segments (`vectorEffect="non-scaling-stroke"`).
 * - Gaps on `null` (never coerced to 0).
 * - Zero permanent point markers except a round dot (`r=2.2`) on the final point before a `null` gap
 *   (or an isolated single point surrounded by gaps).
 * - Dashed zero baseline when zero falls inside the data domain.
 * - One-shot reveal clip animation on mount (disabled by `data-motion="off"` and `@media print`).
 */

import { useId } from "react";
import { cn } from "@/lib/utils";
import {
  TONE_VAR,
  useVizTipProps,
  type FigureTone,
  type VizTipData,
} from "@/lib/viz-types";

export interface VizSparklineProps {
  values: ReadonlyArray<number | null>;
  width?: number;
  height?: number;
  tone?: FigureTone;
  showZeroLine?: boolean;
  tip?: VizTipData;
  ariaLabel?: string;
  className?: string;
}

export interface SparklineGeometry {
  segments: Array<Array<{ x: number; y: number; index: number; value: number }>>;
  gapEndDots: Array<{ x: number; y: number; index: number; value: number }>;
  zeroY: number | null;
  hasData: boolean;
}

export function buildSparklineGeometry(
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
  showZeroLine: boolean
): SparklineGeometry {
  const padX = 2.5;
  const padY = 3;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);

  const validValues: number[] = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      validValues.push(v);
    }
  }

  if (validValues.length === 0) {
    return { segments: [], gapEndDots: [], zeroY: null, hasData: false };
  }

  let min = Math.min(...validValues);
  let max = Math.max(...validValues);
  if (min === max) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1;
    min -= pad;
    max += pad;
  }

  const span = max - min;
  const n = values.length;
  const xAt = (idx: number) =>
    n <= 1 ? padX + innerW / 2 : padX + (idx / (n - 1)) * innerW;
  const yAt = (val: number) => padY + (1 - (val - min) / span) * innerH;

  const segments: SparklineGeometry["segments"] = [];
  const gapEndDots: SparklineGeometry["gapEndDots"] = [];
  let current: SparklineGeometry["segments"][number] = [];

  for (let i = 0; i < n; i++) {
    const raw = values[i];
    const isValid = typeof raw === "number" && Number.isFinite(raw);
    if (isValid) {
      current.push({ x: xAt(i), y: yAt(raw), index: i, value: raw });
    } else if (current.length > 0) {
      // Null gap encountered immediately after a valid segment: mark the last point before the gap.
      gapEndDots.push(current[current.length - 1]);
      segments.push(current);
      current = [];
    }
  }

  if (current.length > 0) {
    segments.push(current);
    // An isolated single valid point cannot render as a line segment, so give it a dot.
    if (current.length === 1 && gapEndDots[gapEndDots.length - 1] !== current[0]) {
      gapEndDots.push(current[0]);
    }
  }

  const zeroY = showZeroLine && min <= 0 && max >= 0 ? yAt(0) : null;

  return { segments, gapEndDots, zeroY, hasData: true };
}

export function VizSparkline({
  values,
  width = 92,
  height = 24,
  tone = "1",
  showZeroLine = true,
  tip,
  ariaLabel,
  className,
}: VizSparklineProps) {
  const clipId = useId();
  const tipProps = useVizTipProps(tip);
  const strokeColor = TONE_VAR[tone] ?? TONE_VAR["1"];
  const geom = buildSparklineGeometry(values, width, height, showZeroLine);

  const resolvedLabel =
    ariaLabel ??
    (geom.hasData
      ? `Trendlinje med ${values.filter((v) => v !== null).length} punkter`
      : "Ingen datapunkter");

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={resolvedLabel}
      tabIndex={tip ? 0 : undefined}
      className={cn("viz-sparkline", tip && "viz-interactive", className)}
      {...tipProps}
    >
      <defs>
        <clipPath id={clipId}>
          <rect
            className="viz-spark-clip-rect"
            x={0}
            y={0}
            width={width}
            height={height}
          />
        </clipPath>
      </defs>

      {!geom.hasData && (
        <line
          x1={2}
          x2={width - 2}
          y1={height / 2}
          y2={height / 2}
          stroke="var(--chart-axis)"
          strokeWidth={1}
          strokeDasharray="2 3"
          vectorEffect="non-scaling-stroke"
        />
      )}

      {geom.zeroY !== null && (
        <line
          x1={2}
          x2={width - 2}
          y1={geom.zeroY}
          y2={geom.zeroY}
          stroke="var(--chart-axis)"
          strokeWidth={1}
          strokeDasharray="2 3"
          vectorEffect="non-scaling-stroke"
        />
      )}

      {geom.hasData && (
        <g clipPath={`url(#${clipId})`}>
          {geom.segments.map((seg, sIdx) => {
            if (seg.length < 2) return null;
            const d = seg
              .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
              .join(" ");
            return (
              <path
                key={sIdx}
                d={d}
                fill="none"
                stroke={strokeColor}
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {geom.gapEndDots.map((pt) => (
            <circle
              key={`gap-dot-${pt.index}`}
              cx={pt.x}
              cy={pt.y}
              r={2.2}
              fill={strokeColor}
              data-gap-dot="true"
            />
          ))}
        </g>
      )}
    </svg>
  );
}

export default VizSparkline;
