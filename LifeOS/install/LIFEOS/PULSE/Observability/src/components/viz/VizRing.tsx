"use client";

/**
 * Outlined donut / ring composition chart (F-052).
 * - Caps visible slices at `maxSlices` (default 7, maximum 7) by aggregating excess slices into "Øvrige".
 * - Outlined arcs (1px stroke + faint tint), `Outfit 500` center total inside the ring hole.
 * - Clean tabular legend placed beside the ring (`> 560px` container) or below on narrower widths.
 */

import { useState } from "react";
import { cn } from "@/lib/utils";
import { formatCompactNumber, seriesColor } from "@/lib/charts/scale";
import { TONE_VAR, useVizTip, type FigureTone, type VizTipData } from "@/lib/viz-types";

export interface VizRingSlice {
  id: string;
  label: string;
  value: number;
  tone?: FigureTone;
  tip?: VizTipData;
}

export interface VizRingProps {
  slices: readonly VizRingSlice[];
  centerValue: string;
  centerLabel?: string;
  maxSlices?: number;
  formatValue?: (v: number) => string;
  size?: number;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

export interface PreparedRingSlice {
  id: string;
  label: string;
  value: number;
  share: number;
  color: string;
  tip?: VizTipData;
}

/** Filter positive finite slices, sort descending if needed, and collapse overflow beyond `maxSlices` (<= 7). */
export function prepareRingSlices(
  slices: readonly VizRingSlice[],
  maxSlices = 7
): PreparedRingSlice[] {
  const cap = Math.max(1, Math.min(7, maxSlices));
  const positive = slices.filter(
    (s) => typeof s.value === "number" && Number.isFinite(s.value) && s.value > 0
  );
  const total = positive.reduce((acc, s) => acc + s.value, 0);
  if (positive.length === 0 || total <= 0) return [];

  let kept = positive;
  if (positive.length > cap) {
    const primary = positive.slice(0, cap - 1);
    const rest = positive.slice(cap - 1);
    const restSum = rest.reduce((acc, s) => acc + s.value, 0);
    kept = [
      ...primary,
      {
        id: "__other__",
        label: "Øvrige",
        value: restSum,
        tone: "8",
      },
    ];
  }

  return kept.map((slice, idx) => ({
    id: slice.id,
    label: slice.label,
    value: slice.value,
    share: (slice.value / total) * 100,
    color: slice.tone ? TONE_VAR[slice.tone] : seriesColor(idx),
    tip: slice.tip,
  }));
}

function describeRingArc(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number
): string {
  // Handle single full-circle slice cleanly by clamping just below 2π
  const span = Math.min(endAngle - startAngle, Math.PI * 2 - 0.001);
  const end = startAngle + span;
  const largeArc = span > Math.PI ? 1 : 0;

  const ox1 = cx + outerR * Math.cos(startAngle);
  const oy1 = cy + outerR * Math.sin(startAngle);
  const ox2 = cx + outerR * Math.cos(end);
  const oy2 = cy + outerR * Math.sin(end);

  const ix1 = cx + innerR * Math.cos(end);
  const iy1 = cy + innerR * Math.sin(end);
  const ix2 = cx + innerR * Math.cos(startAngle);
  const iy2 = cy + innerR * Math.sin(startAngle);

  return [
    `M ${ox1.toFixed(2)} ${oy1.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${ox2.toFixed(2)} ${oy2.toFixed(2)}`,
    `L ${ix1.toFixed(2)} ${iy1.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${ix2.toFixed(2)} ${iy2.toFixed(2)}`,
    "Z",
  ].join(" ");
}

export function VizRing({
  slices,
  centerValue,
  centerLabel,
  maxSlices = 7,
  formatValue = formatCompactNumber,
  size = 188,
  emptyLabel = "Ingen fordeling å vise",
  ariaLabel = "Fordelingsring",
  className,
}: VizRingProps) {
  const tip = useVizTip();
  const [activeId, setActiveId] = useState<string | null>(null);

  const prepared = prepareRingSlices(slices, maxSlices);
  if (prepared.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const cx = size / 2;
  const cy = size / 2;
  const outerR = size / 2 - 4;
  const innerR = outerR * 0.64;

  let cursor = -Math.PI / 2;
  const gapRad = prepared.length > 1 ? 0.025 : 0;
  const arcs = prepared.map((slice) => {
    const angle = (slice.share / 100) * Math.PI * 2;
    const start = cursor + gapRad / 2;
    const end = cursor + Math.max(angle - gapRad / 2, 0.01);
    cursor += angle;
    return {
      ...slice,
      d: describeRingArc(cx, cy, outerR, innerR, start, end),
    };
  });

  const buildTip = (slice: PreparedRingSlice): VizTipData =>
    slice.tip ?? {
      title: slice.label,
      rows: [
        { label: "Verdi", value: formatValue(slice.value), color: slice.color },
        { label: "Andel", value: `${slice.share.toFixed(1)} %`, muted: true },
      ],
    };

  return (
    <div className={cn("viz-ring-wrap", className)}>
      <div className="viz-ring-layout">
        <div className="viz-ring-figure" style={{ width: size, height: size }}>
          <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            role="img"
            aria-label={ariaLabel}
          >
            {arcs.map((arc) => {
              const isActive = activeId === arc.id;
              const tipData = buildTip(arc);
              return (
                <path
                  key={arc.id}
                  d={arc.d}
                  style={{
                    stroke: arc.color,
                    fill: arc.color,
                    fillOpacity: isActive
                      ? "var(--chart-tint-strong)"
                      : "var(--chart-tint-alpha)",
                  }}
                  strokeWidth={isActive ? 1.5 : 1}
                  className="viz-ring-arc"
                  tabIndex={0}
                  role="img"
                  aria-label={`${arc.label}: ${formatValue(arc.value)} (${arc.share.toFixed(1)} %)`}
                  onPointerEnter={(e) => {
                    setActiveId(arc.id);
                    tip.show({ anchor: e.currentTarget, data: tipData });
                  }}
                  onPointerLeave={(e) => {
                    setActiveId(null);
                    tip.hide(e.currentTarget);
                  }}
                  onFocus={(e) => {
                    setActiveId(arc.id);
                    tip.show({ anchor: e.currentTarget, data: tipData });
                  }}
                  onBlur={(e) => {
                    setActiveId(null);
                    tip.hide(e.currentTarget);
                  }}
                />
              );
            })}
          </svg>

          <div className="viz-ring-center">
            <span className="viz-ring-center-value">{centerValue}</span>
            {centerLabel && <span className="viz-ring-center-label">{centerLabel}</span>}
          </div>
        </div>

        {/* Clean tabular legend */}
        <table className="viz-ring-legend" aria-label={`${ariaLabel} tegnforklaring`}>
          <tbody>
            {prepared.map((slice) => {
              const isActive = activeId === slice.id;
              return (
                <tr
                  key={slice.id}
                  className={cn("viz-ring-legend-row", isActive && "is-active")}
                  onMouseEnter={() => setActiveId(slice.id)}
                  onMouseLeave={() => setActiveId(null)}
                >
                  <td className="viz-ring-legend-name">
                    <span aria-hidden="true" className="fig-key" style={{ color: slice.color }} />
                    <span>{slice.label}</span>
                  </td>
                  <td className="viz-ring-legend-val tabular-nums">{formatValue(slice.value)}</td>
                  <td className="viz-ring-legend-share tabular-nums">
                    {slice.share.toFixed(1)} %
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default VizRing;
