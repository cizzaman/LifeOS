"use client";

import type { CSSProperties } from "react";
import { TONE_VAR, useVizTipProps, type FigureTone, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export interface DayWindowBand {
  startMin: number;
  endMin: number;
  label: string;
  tone?: FigureTone;
}

export interface DayScheduleRow {
  id: string;
  name: string;
  schedule: string;
  minutes: number[];
  dense?: boolean;
  runsPerDay?: number;
  tone?: FigureTone;
  status?: "ok" | "warn" | "bad" | "paused";
  tip?: VizTipData;
  href?: string;
}

export interface FigureDayScheduleProps {
  id?: string;
  rows: DayScheduleRow[];
  windows?: DayWindowBand[];
  nowMinute?: number | null;
  nowLabel?: string;
  tickEveryHours?: number;
  density?: "screen" | "print";
  caption?: string;
  ariaLabel: string;
  className?: string;
}

const DENSITY_SPEC = {
  screen: {
    width: 960,
    nameWidth: 340,
    rowHeight: 26,
    maxNameChars: 34,
    headerHeight: 34,
    footerHeight: 24,
    tickHeight: 12,
    bandHeight: 8,
  },
  print: {
    width: 1400,
    nameWidth: 430,
    rowHeight: 16,
    maxNameChars: 44,
    headerHeight: 30,
    footerHeight: 22,
    tickHeight: 10,
    bandHeight: 8,
  },
} as const;

const PAD_RIGHT = 14;

const STATUS_COLOR: Record<NonNullable<DayScheduleRow["status"]>, string> = {
  ok: "var(--viz-good)",
  warn: "var(--warn)",
  bad: "var(--red)",
  paused: "var(--muted)",
};

/**
 * Splits a long schedule into print-sized sheets so each page repeats the 00-24 header.
 */
export function splitDaySheets(
  rows: DayScheduleRow[],
  maxPerSheet = 44
): DayScheduleRow[][] {
  if (rows.length === 0) return [];
  const limit = Math.max(1, Math.floor(maxPerSheet));
  const sheets: DayScheduleRow[][] = [];
  for (let i = 0; i < rows.length; i += limit) {
    sheets.push(rows.slice(i, i + limit));
  }
  return sheets;
}

function clampMinute(min: number): number {
  if (!Number.isFinite(min)) return 0;
  return Math.max(0, Math.min(1440, min));
}

function formatHHMM(min: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(min)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://")
  ) {
    return trimmed;
  }
  return undefined;
}

function fitName(name: string, maxChars: number): string {
  if (name.length <= maxChars) return name;
  return `${name.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function denseSpans(minutes: number[]): Array<{ start: number; end: number }> {
  const clean = minutes
    .filter((m) => Number.isFinite(m))
    .map((m) => Math.max(0, Math.min(1439, m)))
    .sort((a, b) => a - b);

  if (clean.length === 0) {
    return [{ start: 0, end: 1440 }];
  }

  const avgStep = 1440 / clean.length;
  const gapThreshold = Math.max(35, avgStep * 2.5);
  const spans: Array<{ start: number; end: number }> = [];
  let start = clean[0];
  let prev = clean[0];

  for (let i = 1; i < clean.length; i++) {
    const cur = clean[i];
    if (cur - prev > gapThreshold) {
      spans.push({ start, end: Math.min(1440, prev + Math.max(8, avgStep)) });
      start = cur;
    }
    prev = cur;
  }
  spans.push({ start, end: Math.min(1440, prev + Math.max(8, avgStep)) });
  return spans;
}

interface ScheduleRowItemProps {
  row: DayScheduleRow;
  y: number;
  width: number;
  nameWidth: number;
  rowHeight: number;
  maxNameChars: number;
  tickHeight: number;
  bandHeight: number;
  xAt: (min: number) => number;
}

function ScheduleRowItem({
  row,
  y,
  width,
  nameWidth,
  rowHeight,
  maxNameChars,
  tickHeight,
  bandHeight,
  xAt,
}: ScheduleRowItemProps) {
  const tipProps = useVizTipProps(row.tip, { followPointer: true });
  const isDense = row.dense ?? row.minutes.length > 48;
  const isPaused = row.status === "paused";
  const toneColor = isPaused
    ? "var(--muted)"
    : TONE_VAR[row.tone ?? "primary"];
  const midY = y + rowHeight / 2;
  const href = safeHref(row.href);
  const runsLabel =
    row.runsPerDay != null
      ? `${row.runsPerDay} per døgn`
      : `${row.minutes.length} per døgn`;
  const rowAria = `${row.name}, ${row.schedule} (${runsLabel})`;

  const content = (
    <g
      className={`doc-day-row${isPaused ? " is-paused" : ""}`}
      style={{ "--tone": toneColor } as CSSProperties}
      role="listitem"
      tabIndex={href ? undefined : 0}
      aria-label={rowAria}
      {...tipProps}
    >
      <title>{rowAria}</title>
      <rect
        className="doc-day-row-hit"
        x={0}
        y={y}
        width={width}
        height={rowHeight}
      />
      <line
        x1={0}
        x2={width - PAD_RIGHT}
        y1={y + rowHeight}
        y2={y + rowHeight}
        className="doc-day-row-rule"
      />
      {row.status ? (
        <rect
          x={4}
          y={midY - 3.5}
          width={7}
          height={7}
          fill={`color-mix(in srgb, ${STATUS_COLOR[row.status]} 20%, transparent)`}
          stroke={STATUS_COLOR[row.status]}
          strokeWidth={1}
        />
      ) : null}
      <text
        x={row.status ? 18 : 6}
        y={midY + 4}
        className="doc-day-name"
      >
        {fitName(row.name, maxNameChars)}
      </text>
      <text
        x={nameWidth - 12}
        y={midY + 4}
        textAnchor="end"
        className="doc-day-schedule"
      >
        {row.schedule}
      </text>

      {isDense ? (
        denseSpans(row.minutes).map((span, idx) => {
          const sx = xAt(span.start);
          const ex = xAt(span.end);
          return (
            <rect
              key={idx}
              className="doc-day-dense-band"
              x={sx}
              y={midY - bandHeight / 2}
              width={Math.max(4, ex - sx)}
              height={bandHeight}
              rx={2}
              strokeDasharray={isPaused ? "3 2" : undefined}
            />
          );
        })
      ) : (
        row.minutes.map((minute, idx) => {
          const x = xAt(minute);
          return (
            <rect
              key={`${minute}-${idx}`}
              className="doc-day-tick"
              x={x - 1}
              y={midY - tickHeight / 2}
              width={2}
              height={tickHeight}
              rx={0.5}
            />
          );
        })
      )}
    </g>
  );

  if (href) {
    return (
      <a href={href} className="doc-day-row-link" aria-label={rowAria}>
        {content}
      </a>
    );
  }
  return content;
}

export function FigureDaySchedule({
  id,
  rows,
  windows = [],
  nowMinute = null,
  nowLabel,
  tickEveryHours = 3,
  density = "screen",
  caption,
  ariaLabel,
  className,
}: FigureDayScheduleProps) {
  if (rows.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen planlagte kjøringer å vise.
        </div>
      </FigureFrame>
    );
  }

  const spec = DENSITY_SPEC[density];
  const { width, nameWidth, rowHeight, maxNameChars, headerHeight, footerHeight, tickHeight, bandHeight } = spec;
  const plotWidth = width - nameWidth - PAD_RIGHT;
  const xAt = (min: number) => nameWidth + (clampMinute(min) / 1440) * plotWidth;

  const bodyHeight = rows.length * rowHeight;
  const svgHeight = headerHeight + bodyHeight + footerHeight;

  const stepHours = Math.max(1, Math.min(12, Math.round(tickEveryHours)));
  const hourTicks: number[] = [];
  for (let h = 0; h <= 24; h += stepHours) {
    hourTicks.push(h);
  }
  if (hourTicks[hourTicks.length - 1] !== 24) {
    hourTicks.push(24);
  }

  const resolvedNow =
    nowMinute !== null && Number.isFinite(nowMinute)
      ? clampMinute(nowMinute)
      : null;
  const resolvedNowLabel =
    resolvedNow !== null ? (nowLabel ?? `Nå ${formatHHMM(resolvedNow)}`) : "";
  const nowX = resolvedNow !== null ? xAt(resolvedNow) : 0;
  const nowPillWidth = resolvedNow !== null
    ? Math.max(58, resolvedNowLabel.length * 7.6 + 14)
    : 0;
  const nowPillX = Math.max(
    nameWidth,
    Math.min(width - PAD_RIGHT - nowPillWidth, nowX - nowPillWidth / 2)
  );

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      <div className="doc-svg-wrap">
        <svg
          className={`doc-day-svg is-${density}`}
          viewBox={`0 0 ${width} ${svgHeight}`}
          role="img"
          aria-label={ariaLabel}
        >
          {/* Window bands in the back */}
          <g className="doc-day-windows" aria-hidden="true">
            {windows.map((band, idx) => {
              const start = clampMinute(band.startMin);
              const end = clampMinute(band.endMin);
              const segments =
                end >= start
                  ? [{ start, end }]
                  : [
                      { start, end: 1440 },
                      { start: 0, end },
                    ];
              const bandTone = TONE_VAR[band.tone ?? "1"];
              const primarySeg = segments[0];
              const labelX = xAt(primarySeg.start) + 6;
              return (
                <g
                  key={`${band.label}-${idx}`}
                  style={{ "--band-tone": bandTone } as CSSProperties}
                >
                  {segments.map((seg, sIdx) => {
                    const sx = xAt(seg.start);
                    const ex = xAt(seg.end);
                    return (
                      <rect
                        key={sIdx}
                        className="doc-day-window-band"
                        x={sx}
                        y={headerHeight}
                        width={Math.max(2, ex - sx)}
                        height={bodyHeight}
                      />
                    );
                  })}
                  {band.label ? (
                    <text
                      x={Math.min(width - PAD_RIGHT - 4, labelX)}
                      y={12}
                      className="doc-day-window-label"
                    >
                      {band.label}
                    </text>
                  ) : null}
                </g>
              );
            })}
          </g>

          {/* 00..24 hour ticks and vertical gridlines */}
          <g className="doc-day-axis" aria-hidden="true">
            <line
              x1={0}
              x2={width - PAD_RIGHT}
              y1={headerHeight}
              y2={headerHeight}
              className="doc-axis-line"
            />
            {hourTicks.map((hour) => {
              const x = xAt(hour * 60);
              const label = String(hour).padStart(2, "0");
              const anchor =
                hour === 0 ? "start" : hour === 24 ? "end" : "middle";
              return (
                <g key={hour}>
                  <line
                    x1={x}
                    x2={x}
                    y1={headerHeight}
                    y2={headerHeight + bodyHeight}
                    className="doc-day-hour-grid"
                  />
                  <text
                    x={x}
                    y={headerHeight - 8}
                    textAnchor={anchor}
                    className="doc-axis-label"
                  >
                    {label}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Job rows */}
          <g role="list" aria-label={ariaLabel}>
            {rows.map((row, idx) => (
              <ScheduleRowItem
                key={row.id}
                row={row}
                y={headerHeight + idx * rowHeight}
                width={width}
                nameWidth={nameWidth}
                rowHeight={rowHeight}
                maxNameChars={maxNameChars}
                tickHeight={tickHeight}
                bandHeight={bandHeight}
                xAt={xAt}
              />
            ))}
          </g>

          {/* Dashed red Now marker drawn on top */}
          {resolvedNow !== null ? (
            <g className="doc-day-now" aria-hidden="true">
              <line
                x1={nowX}
                x2={nowX}
                y1={headerHeight}
                y2={headerHeight + bodyHeight}
                className="doc-day-now-line"
              />
              <rect
                x={nowPillX}
                y={headerHeight + bodyHeight + 3}
                width={nowPillWidth}
                height={18}
                rx={4}
                className="doc-day-now-bg"
              />
              <text
                x={nowPillX + nowPillWidth / 2}
                y={headerHeight + bodyHeight + 16}
                textAnchor="middle"
                className="doc-day-now-label"
              >
                {resolvedNowLabel}
              </text>
            </g>
          ) : null}
        </svg>
      </div>
    </FigureFrame>
  );
}
