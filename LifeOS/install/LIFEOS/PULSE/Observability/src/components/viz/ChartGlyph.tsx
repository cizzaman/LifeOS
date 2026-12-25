"use client";

/**
 * Compact hairline chart-type signatures (F-039).
 * Uses CSS custom properties exclusively, strokeWidth 1.5, pathLength 1,
 * in two canonical sizes: `sm` (18x12) and `md` (32x20).
 */

import { cn } from "@/lib/utils";
import { TONE_VAR, type FigureTone } from "@/lib/viz-types";

export type ChartGlyphKind =
  | "rank"
  | "line"
  | "bar"
  | "stacked"
  | "heat"
  | "table"
  | "scatter"
  | "waterfall"
  | "ring"
  | "figure";

export interface ChartGlyphProps {
  kind: ChartGlyphKind;
  size?: "sm" | "md";
  tone?: FigureTone;
  className?: string;
  ariaLabel?: string;
}

const STROKE_BASE = {
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  fill: "none",
  pathLength: 1,
};

export function ChartGlyph({
  kind,
  size = "sm",
  tone,
  className,
  ariaLabel,
}: ChartGlyphProps) {
  const width = size === "md" ? 32 : 18;
  const height = size === "md" ? 20 : 12;
  const accent = tone ? TONE_VAR[tone] : "var(--primary)";
  const muted = "var(--muted)";

  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 32 20"
      fill="none"
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      className={cn("viz-chart-glyph shrink-0", className)}
      data-glyph-kind={kind}
    >
      {kind === "rank" && (
        <>
          <line x1="3" y1="4.5" x2="29" y2="4.5" stroke={accent} {...STROKE_BASE} />
          <line x1="3" y1="10" x2="22" y2="10" stroke={muted} {...STROKE_BASE} />
          <line x1="3" y1="15.5" x2="14" y2="15.5" stroke={muted} {...STROKE_BASE} />
        </>
      )}

      {kind === "line" && (
        <>
          <path d="M3 16.5H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <path d="M3 14L10 9.5L17 11.5L23 5L29 7" stroke={accent} {...STROKE_BASE} />
        </>
      )}

      {kind === "bar" && (
        <>
          <path d="M3 17H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <rect x="5" y="10" width="4.5" height="7" rx="0.5" stroke={muted} {...STROKE_BASE} />
          <rect x="13.5" y="4.5" width="4.5" height="12.5" rx="0.5" stroke={accent} {...STROKE_BASE} />
          <rect x="22" y="8" width="4.5" height="9" rx="0.5" stroke={muted} {...STROKE_BASE} />
        </>
      )}

      {kind === "stacked" && (
        <>
          <path d="M3 17H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <rect x="5" y="11" width="5" height="6" stroke={muted} {...STROKE_BASE} />
          <rect x="5" y="6.5" width="5" height="4.5" stroke={accent} {...STROKE_BASE} />
          <rect x="13.5" y="9" width="5" height="8" stroke={muted} {...STROKE_BASE} />
          <rect x="13.5" y="3.5" width="5" height="5.5" stroke={accent} {...STROKE_BASE} />
          <rect x="22" y="12" width="5" height="5" stroke={muted} {...STROKE_BASE} />
          <rect x="22" y="8" width="5" height="4" stroke={accent} {...STROKE_BASE} />
        </>
      )}

      {kind === "heat" && (
        <>
          <rect x="3.5" y="3" width="6.5" height="5.5" rx="1" stroke={muted} {...STROKE_BASE} />
          <rect x="12.5" y="3" width="6.5" height="5.5" rx="1" stroke={accent} {...STROKE_BASE} />
          <rect x="21.5" y="3" width="6.5" height="5.5" rx="1" stroke={muted} {...STROKE_BASE} />
          <rect x="3.5" y="11" width="6.5" height="5.5" rx="1" stroke={accent} {...STROKE_BASE} />
          <rect x="12.5" y="11" width="6.5" height="5.5" rx="1" stroke={muted} {...STROKE_BASE} />
          <rect x="21.5" y="11" width="6.5" height="5.5" rx="1" stroke={accent} {...STROKE_BASE} />
        </>
      )}

      {kind === "table" && (
        <>
          <rect x="3" y="3" width="26" height="14" rx="1.5" stroke={muted} {...STROKE_BASE} />
          <path d="M3 7.8H29" stroke={accent} {...STROKE_BASE} />
          <path d="M3 12.4H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <path d="M12.5 3V17" stroke="var(--chart-axis)" {...STROKE_BASE} />
        </>
      )}

      {kind === "scatter" && (
        <>
          <path d="M3 3V17H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <circle cx="9.5" cy="12.5" r="2" stroke={muted} {...STROKE_BASE} />
          <circle cx="16" cy="8.5" r="2.2" stroke={accent} {...STROKE_BASE} />
          <circle cx="23.5" cy="6" r="2" stroke={accent} {...STROKE_BASE} />
          <circle cx="22" cy="13" r="1.8" stroke={muted} {...STROKE_BASE} />
        </>
      )}

      {kind === "waterfall" && (
        <>
          <path d="M3 17H29" stroke="var(--chart-axis)" {...STROKE_BASE} />
          <rect x="4" y="10" width="4.5" height="7" stroke={muted} {...STROKE_BASE} />
          <rect x="11" y="6" width="4.5" height="4" stroke={accent} {...STROKE_BASE} />
          <rect x="18" y="6" width="4.5" height="5" stroke={muted} {...STROKE_BASE} />
          <rect x="24.5" y="11" width="4" height="6" stroke={accent} {...STROKE_BASE} />
        </>
      )}

      {kind === "ring" && (
        <>
          <circle cx="16" cy="10" r="7" stroke={muted} {...STROKE_BASE} />
          <path d="M16 3A7 7 0 0 1 22.8 11.7" stroke={accent} {...STROKE_BASE} />
        </>
      )}

      {kind === "figure" && (
        <>
          <rect x="3" y="4.5" width="8" height="11" rx="1.5" stroke={muted} {...STROKE_BASE} />
          <path d="M11 10H20" stroke={accent} {...STROKE_BASE} />
          <path d="M17.5 7.5L20.5 10L17.5 12.5" stroke={accent} {...STROKE_BASE} />
          <rect x="21" y="4.5" width="8" height="11" rx="1.5" stroke={accent} {...STROKE_BASE} />
        </>
      )}
    </svg>
  );
}

export default ChartGlyph;
