"use client";

import type { CSSProperties } from "react";
import { useVizTipProps, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";
import { niceStep } from "./FigureBars";

export interface WishFlowWeek {
  /** ISO week string (e.g. "2026-W50"). Accepts either `week` or backend `weekKey`. */
  week?: string;
  weekKey?: string;
  isoWeek?: number;
  label?: string;
  opened: number;
  closed: number;
  done?: number;
  declined?: number;
  openAtEnd: number;
  isCurrentWeek?: boolean;
}

export interface WishFlowChartProps {
  id?: string;
  weeks: WishFlowWeek[];
  totalEvents?: number;
  medianLeadTimeHours?: number | null;
  minEvents?: number;
  /** Optional shared axis scale maximum from backend; computed automatically when omitted. */
  scale?: number;
  title?: string;
  caption?: string;
  ariaLabel?: string;
  className?: string;
}

/**
 * Formats median lead time to Done: hours when < 24h, otherwise days ("døgn").
 */
export function formatLeadTime(hours: number | null | undefined): string | null {
  if (hours == null || !Number.isFinite(hours) || hours < 0) return null;
  if (hours < 1) return "< 1 t";
  if (hours < 24) {
    const rounded = hours < 10 ? Number(hours.toFixed(1)) : Math.round(hours);
    return `${String(rounded).replace(".", ",")} t`;
  }
  const days = hours / 24;
  const roundedDays = days < 10 ? Number(days.toFixed(1)) : Math.round(days);
  return `${String(roundedDays).replace(".", ",")} døgn`;
}

function resolveWeekId(week: WishFlowWeek, index: number): string {
  return week.week ?? week.weekKey ?? (week.isoWeek != null ? `U${week.isoWeek}` : `U${index + 1}`);
}

function shortWeekLabel(week: WishFlowWeek, index: number): string {
  if (week.label) return week.label;
  if (week.isoWeek != null) return `U${week.isoWeek}`;
  const raw = resolveWeekId(week, index);
  const m = /-W(\d{1,2})$/i.exec(raw);
  if (m) return `U${Number(m[1])}`;
  return raw;
}

function formatNet(net: number): string {
  if (net === 0) return "0";
  return net > 0 ? `+${net}` : `−${Math.abs(net)}`;
}

interface WishWeekColumnProps {
  week: WishFlowWeek;
  index: number;
  slotLeft: number;
  slotWidth: number;
  barWidth: number;
  midY: number;
  halfPlotH: number;
  scaleMax: number;
  plotTop: number;
  plotHeight: number;
  labelY: number;
  showLabel: boolean;
}

function WishWeekColumn({
  week,
  index,
  slotLeft,
  slotWidth,
  barWidth,
  midY,
  halfPlotH,
  scaleMax,
  plotTop,
  plotHeight,
  labelY,
  showLabel,
}: WishWeekColumnProps) {
  const weekId = resolveWeekId(week, index);
  const opened = Math.max(0, Number.isFinite(week.opened) ? week.opened : 0);
  const closed = Math.max(0, Number.isFinite(week.closed) ? week.closed : 0);
  const openAtEnd = Math.max(0, Number.isFinite(week.openAtEnd) ? week.openAtEnd : 0);

  // Strict privacy: tooltips only carry aggregate weekly counts, never wish titles/text.
  const closedValue =
    week.done != null && week.declined != null && closed > 0
      ? `${closed} (${week.done} ferdig, ${week.declined} avvist)`
      : String(closed);

  const tip: VizTipData = {
    title: week.isCurrentWeek ? `${weekId}*` : weekId,
    subtitle: week.isCurrentWeek ? "Pågående uke (uferdig)" : undefined,
    rows: [
      { label: "Meldte", value: String(opened), color: "1" },
      { label: "Avsluttede", value: closedValue, color: "good" },
      { label: "Åpne ved ukeslutt", value: String(openAtEnd), muted: true },
    ],
  };

  const tipProps = useVizTipProps(tip);

  const cx = slotLeft + slotWidth / 2;
  const x = cx - barWidth / 2;
  const upH = scaleMax > 0 ? (opened / scaleMax) * halfPlotH : 0;
  const downH = scaleMax > 0 ? (closed / scaleMax) * halfPlotH : 0;
  const xLabel = `${shortWeekLabel(week, index)}${week.isCurrentWeek ? "*" : ""}`;
  const aria = `${weekId}${week.isCurrentWeek ? " (pågående uke)" : ""}: ${opened} meldte, ${closed} avsluttede, ${openAtEnd} åpne ved ukeslutt`;

  return (
    <g
      className={`doc-wish-week${week.isCurrentWeek ? " is-current" : ""}`}
      style={{ "--bar-index": index } as CSSProperties}
    >
      {upH > 0 ? (
        <rect
          className="doc-bar-fill doc-wish-up doc-grow-y"
          x={x}
          y={midY - upH}
          width={barWidth}
          height={upH}
          rx={1}
          strokeDasharray={week.isCurrentWeek ? "3 2" : undefined}
        />
      ) : null}
      {downH > 0 ? (
        <rect
          className="doc-bar-fill doc-wish-down doc-grow-y-down"
          x={x}
          y={midY}
          width={barWidth}
          height={downH}
          rx={1}
          strokeDasharray={week.isCurrentWeek ? "3 2" : undefined}
        />
      ) : null}
      {showLabel ? (
        <text x={cx} y={labelY} textAnchor="middle" className="doc-axis-label">
          {xLabel}
        </text>
      ) : null}
      <rect
        className="doc-bar-hit"
        x={slotLeft}
        y={plotTop}
        width={slotWidth}
        height={plotHeight}
        fill="transparent"
        tabIndex={0}
        role="img"
        aria-label={aria}
        {...tipProps}
      >
        <title>{aria}</title>
      </rect>
    </g>
  );
}

const VIEWBOX_WIDTH = 960;
const VIEWBOX_HEIGHT = 240;

export function WishFlowChart({
  id,
  weeks,
  totalEvents,
  medianLeadTimeHours = null,
  minEvents = 10,
  scale,
  title = "Inn og ut per uke",
  caption,
  ariaLabel,
  className,
}: WishFlowChartProps) {
  const computedTotal =
    totalEvents ??
    weeks.reduce(
      (sum, w) =>
        sum +
        Math.max(0, Number.isFinite(w.opened) ? w.opened : 0) +
        Math.max(0, Number.isFinite(w.closed) ? w.closed : 0),
      0
    );

  // Hidden below threshold (default 10 events)
  if (weeks.length === 0 || computedTotal < minEvents) {
    return null;
  }

  const rawMax = Math.max(
    1,
    scale && Number.isFinite(scale) && scale > 0 ? scale : 0,
    ...weeks.map((w) =>
      Math.max(
        0,
        Number.isFinite(w.opened) ? w.opened : 0,
        Number.isFinite(w.closed) ? w.closed : 0
      )
    )
  );
  const step = niceStep(rawMax, 2);
  const scaleMax = Math.max(step, Math.ceil(rawMax / step) * step);

  const positiveTicks: number[] = [];
  for (let v = step; v <= scaleMax + step * 0.001; v += step) {
    positiveTicks.push(Number(v.toPrecision(10)));
  }

  const marginLeft = 46;
  const marginRight = 14;
  const marginTop = 20;
  const marginBottom = 30;
  const plotW = VIEWBOX_WIDTH - marginLeft - marginRight;
  const plotH = VIEWBOX_HEIGHT - marginTop - marginBottom;
  const halfPlotH = plotH / 2;
  const midY = marginTop + halfPlotH;

  const slot = plotW / weeks.length;
  const barW = Math.min(24, Math.max(6, slot * 0.54));
  const every = slot >= 40 ? 1 : slot >= 20 ? 2 : 3;

  const leadLabel = formatLeadTime(medianLeadTimeHours);
  const hasCurrentWeek = weeks.some((w) => w.isCurrentWeek);
  const resolvedAria = ariaLabel ?? `${title} (${weeks.length} uker)`;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={resolvedAria} className={className}>
      <section className="doc-wish-flow" aria-label={resolvedAria}>
        <header className="doc-wish-header">
          <div className="doc-wish-title-group">
            <h3 className="doc-wish-title">{title}</h3>
            <div className="doc-wish-legend" aria-hidden="true">
              <span className="doc-wish-legend-item">
                <span className="fig-key" style={{ color: "var(--viz-1)" }} />
                <span>Meldte</span>
              </span>
              <span className="doc-wish-legend-item">
                <span className="fig-key" style={{ color: "var(--viz-good)" }} />
                <span>Avsluttede</span>
              </span>
            </div>
          </div>

          {leadLabel ? (
            <div className="doc-wish-lead">
              <span className="doc-wish-lead-label">Median ledetid til Ferdig</span>
              <span className="doc-wish-lead-value">{leadLabel}</span>
            </div>
          ) : null}
        </header>

        <div className="doc-svg-wrap">
          <svg
            className="doc-wish-svg"
            viewBox={`0 0 ${VIEWBOX_WIDTH} ${VIEWBOX_HEIGHT}`}
            role="img"
            aria-label={resolvedAria}
          >
            {/* Mirrored gridlines and shared zero baseline */}
            <g className="doc-wish-grid" aria-hidden="true">
              <line
                x1={marginLeft}
                x2={VIEWBOX_WIDTH - marginRight}
                y1={midY}
                y2={midY}
                className="doc-axis-line"
              />
              <text
                x={marginLeft - 8}
                y={midY + 4}
                textAnchor="end"
                className="doc-axis-label"
              >
                0
              </text>

              {positiveTicks.map((tick) => {
                const offset = (tick / scaleMax) * halfPlotH;
                const upY = midY - offset;
                const downY = midY + offset;
                return (
                  <g key={tick}>
                    <line
                      x1={marginLeft}
                      x2={VIEWBOX_WIDTH - marginRight}
                      y1={upY}
                      y2={upY}
                      className="doc-grid-line"
                    />
                    <text
                      x={marginLeft - 8}
                      y={upY + 4}
                      textAnchor="end"
                      className="doc-axis-label"
                    >
                      {tick}
                    </text>
                    <line
                      x1={marginLeft}
                      x2={VIEWBOX_WIDTH - marginRight}
                      y1={downY}
                      y2={downY}
                      className="doc-grid-line"
                    />
                    <text
                      x={marginLeft - 8}
                      y={downY + 4}
                      textAnchor="end"
                      className="doc-axis-label"
                    >
                      {tick}
                    </text>
                  </g>
                );
              })}

              {/* Direction labels */}
              <text x={marginLeft + 4} y={13} className="doc-axis-unit">
                Meldte ↑
              </text>
              <text
                x={VIEWBOX_WIDTH - marginRight}
                y={13}
                textAnchor="end"
                className="doc-axis-unit"
              >
                Avsluttede ↓
              </text>
            </g>

            {/* Mirrored weekly columns */}
            <g className="doc-wish-series">
              {weeks.map((week, index) => (
                <WishWeekColumn
                  key={resolveWeekId(week, index)}
                  week={week}
                  index={index}
                  slotLeft={marginLeft + index * slot}
                  slotWidth={slot}
                  barWidth={barW}
                  midY={midY}
                  halfPlotH={halfPlotH}
                  scaleMax={scaleMax}
                  plotTop={marginTop}
                  plotHeight={plotH}
                  labelY={VIEWBOX_HEIGHT - 8}
                  showLabel={index % every === 0}
                />
              ))}
            </g>
          </svg>
        </div>

        <div className="doc-wish-footer">
          {hasCurrentWeek ? (
            <p className="doc-wish-note">* Inneværende uke er ikke avsluttet ennå.</p>
          ) : null}

          <details className="doc-wish-table-wrap">
            <summary className="doc-wish-table-summary">Som tabell</summary>
            <div className="doc-wish-table-scroll">
              <table className="doc-wish-table">
                <thead>
                  <tr>
                    <th scope="col">Uke</th>
                    <th scope="col" className="is-num">Meldte</th>
                    <th scope="col" className="is-num">Avsluttede</th>
                    <th scope="col" className="is-num">Netto</th>
                    <th scope="col" className="is-num">Åpne ved ukeslutt</th>
                  </tr>
                </thead>
                <tbody>
                  {weeks.map((w, idx) => {
                    const weekId = resolveWeekId(w, idx);
                    const opened = Math.max(0, Number.isFinite(w.opened) ? w.opened : 0);
                    const closed = Math.max(0, Number.isFinite(w.closed) ? w.closed : 0);
                    const openAtEnd = Math.max(
                      0,
                      Number.isFinite(w.openAtEnd) ? w.openAtEnd : 0
                    );
                    const net = opened - closed;
                    return (
                      <tr key={weekId}>
                        <td className="mono">
                          {weekId}
                          {w.isCurrentWeek ? "*" : ""}
                        </td>
                        <td className="is-num">{opened}</td>
                        <td className="is-num">{closed}</td>
                        <td className="is-num">{formatNet(net)}</td>
                        <td className="is-num">{openAtEnd}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </section>
    </FigureFrame>
  );
}
