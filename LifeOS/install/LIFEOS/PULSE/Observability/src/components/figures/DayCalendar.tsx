"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { TONE_VAR, useVizTipProps, type FigureTone, type VizTipData } from "@/lib/viz-types";
import { cn } from "@/lib/utils";
import { FigureFrame } from "./FigureFrame";

export interface DayCalendarSeries {
  key: string;
  label: string;
  tone: FigureTone;
}

export interface DayCalendarDay {
  date: string;
  inMonth: boolean;
  isToday?: boolean;
  isWeekend?: boolean;
  values: Record<string, number>;
  total: number;
  compactTotal?: string;
  href?: string;
  tip?: VizTipData;
}

export interface DayCalendarProps {
  id?: string;
  monthLabel: string;
  series: DayCalendarSeries[];
  days: DayCalendarDay[];
  selectedDate?: string | null;
  onSelectDate?: (date: string) => void;
  showSharesAside?: boolean;
  unit?: string;
  caption?: string;
  ariaLabel?: string;
  className?: string;
}

export interface DayCalendarSharesProps {
  series: DayCalendarSeries[];
  totals: Record<string, number>;
  unit?: string;
  title?: string;
  className?: string;
}

const WEEKDAYS = ["Man", "Tir", "Ons", "Tor", "Fre", "Lør", "Søn"] as const;

/**
 * Computes the ISO-8601 week number (1..53) for an ISO date string "YYYY-MM-DD".
 */
export function isoWeekNumber(dateStr: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!match) return 0;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(dt.getTime())) return 0;
  const dayNum = (dt.getUTCDay() + 6) % 7; // Monday = 0 .. Sunday = 6
  dt.setUTCDate(dt.getUTCDate() - dayNum + 3); // Thursday of the same ISO week
  const isoYear = dt.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4 - jan4Day + 3));
  return 1 + Math.round((dt.getTime() - firstThursday.getTime()) / 604800000);
}

function dayNumberFromIso(dateStr: string): string {
  const match = /^\d{4}-\d{2}-(\d{2})/.exec(dateStr);
  return match ? String(Number(match[1])) : dateStr;
}

function formatTotal(v: number): string {
  if (!Number.isFinite(v)) return "0";
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(1)));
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

export function DayCalendarShares({
  series,
  totals,
  unit,
  title = "Fordeling",
  className,
}: DayCalendarSharesProps) {
  const positiveTotals = series.map((s) => Math.max(0, Number(totals[s.key]) || 0));
  const grandTotal = positiveTotals.reduce((acc, n) => acc + n, 0);

  return (
    <aside className={cn("day-cal-shares", className)} aria-label={title}>
      <div className="day-cal-shares-head">
        <span className="day-cal-shares-title">{title}</span>
        <span className="day-cal-shares-total">
          {formatTotal(grandTotal)}
          {unit ? ` ${unit}` : ""}
        </span>
      </div>

      <div className="day-cal-shares-bar" aria-hidden="true">
        {grandTotal > 0 ? (
          series.map((s, idx) => {
            const val = positiveTotals[idx];
            if (val <= 0) return null;
            const pct = (val / grandTotal) * 100;
            return (
              <span
                key={s.key}
                className="day-cal-shares-seg"
                style={
                  {
                    width: `${pct}%`,
                    "--tone": TONE_VAR[s.tone],
                  } as CSSProperties
                }
              />
            );
          })
        ) : (
          <span className="day-cal-shares-empty-bar" />
        )}
      </div>

      <ul className="day-cal-shares-list">
        {series.map((s, idx) => {
          const val = positiveTotals[idx];
          const pct = grandTotal > 0 ? Math.round((val / grandTotal) * 100) : 0;
          return (
            <li key={s.key} className="day-cal-shares-row">
              <span className="day-cal-shares-key">
                <span
                  className="fig-key"
                  aria-hidden="true"
                  style={{ color: TONE_VAR[s.tone] }}
                />
                <span className="day-cal-shares-label">{s.label}</span>
              </span>
              <span className="day-cal-shares-val">
                <span>
                  {formatTotal(val)}
                  {unit ? ` ${unit}` : ""}
                </span>
                <span className="day-cal-shares-pct">{pct}%</span>
              </span>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

interface CalendarDayCellProps {
  day: DayCalendarDay;
  index: number;
  series: DayCalendarSeries[];
  maxTotal: number;
  isSelected: boolean;
  isFocused: boolean;
  unit?: string;
  registerRef: (date: string, el: HTMLElement | null) => void;
  onFocusDate: (date: string) => void;
  onSelectDate?: (date: string) => void;
  onKeyDown: (index: number, e: KeyboardEvent<HTMLElement>) => void;
}

function CalendarDayCell({
  day,
  index,
  series,
  maxTotal,
  isSelected,
  isFocused,
  unit,
  registerRef,
  onFocusDate,
  onSelectDate,
  onKeyDown,
}: CalendarDayCellProps) {
  const tipProps = useVizTipProps(day.tip);
  const href = safeHref(day.href);
  const total = Number.isFinite(day.total) ? Math.max(0, day.total) : 0;

  // Bottom-up stacked fill: max 66% height, min 16% for non-zero values
  const fillPct =
    total > 0 && maxTotal > 0
      ? 16 + (Math.min(total, maxTotal) / maxTotal) * (66 - 16)
      : 0;

  const activeSeries = series
    .map((s) => ({
      series: s,
      value: Math.max(0, Number(day.values[s.key]) || 0),
    }))
    .filter((entry) => entry.value > 0);

  const seriesSum = activeSeries.reduce((acc, e) => acc + e.value, 0);
  const displayTotal =
    total > 0
      ? (day.compactTotal ?? formatTotal(total))
      : "";
  const cellAria = `${day.date}${day.isToday ? " (i dag)" : ""}: ${formatTotal(total)}${unit ? ` ${unit}` : ""}`;

  const className = cn(
    "day-cal-cell",
    !day.inMonth && "is-outside",
    day.isToday && "is-today",
    day.isWeekend && "is-weekend",
    isSelected && "is-selected",
    total > 0 && "has-value"
  );

  const commonProps = {
    role: "gridcell" as const,
    tabIndex: isFocused ? 0 : -1,
    "aria-label": cellAria,
    "aria-selected": isSelected || undefined,
    "aria-current": day.isToday ? ("date" as const) : undefined,
    className,
    onPointerEnter: tipProps.onPointerEnter,
    onPointerMove: tipProps.onPointerMove,
    onPointerLeave: tipProps.onPointerLeave,
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      onFocusDate(day.date);
      tipProps.onFocus?.(e);
    },
    onBlur: tipProps.onBlur,
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => onKeyDown(index, e),
  };

  const inner = (
    <>
      <div className="day-cal-cell-head">
        <span className="day-cal-daynum">{dayNumberFromIso(day.date)}</span>
        {displayTotal ? (
          <span className="day-cal-total">{displayTotal}</span>
        ) : null}
      </div>

      {fillPct > 0 ? (
        <div
          className="day-cal-stacks"
          style={{ height: `${fillPct.toFixed(1)}%` }}
          aria-hidden="true"
        >
          {activeSeries.length > 0 && seriesSum > 0 ? (
            activeSeries.map(({ series: s, value }) => (
              <span
                key={s.key}
                className="day-cal-stack-seg"
                style={
                  {
                    flexGrow: value,
                    "--tone": TONE_VAR[s.tone],
                  } as CSSProperties
                }
              />
            ))
          ) : (
            <span
              className="day-cal-stack-seg"
              style={
                {
                  flexGrow: 1,
                  "--tone": TONE_VAR[series[0]?.tone ?? "primary"],
                } as CSSProperties
              }
            />
          )}
        </div>
      ) : null}
    </>
  );

  if (href && !onSelectDate) {
    return (
      <a
        ref={(el) => registerRef(day.date, el)}
        href={href}
        {...commonProps}
      >
        {inner}
      </a>
    );
  }

  return (
    <button
      ref={(el) => registerRef(day.date, el)}
      type="button"
      onClick={() => onSelectDate?.(day.date)}
      aria-pressed={onSelectDate ? isSelected : undefined}
      {...commonProps}
    >
      {inner}
    </button>
  );
}

export function DayCalendar({
  id,
  monthLabel,
  series,
  days,
  selectedDate = null,
  onSelectDate,
  showSharesAside = true,
  unit,
  caption,
  ariaLabel,
  className,
}: DayCalendarProps) {
  const initialFocus = useMemo(() => {
    if (selectedDate && days.some((d) => d.date === selectedDate)) {
      return selectedDate;
    }
    const today = days.find((d) => d.isToday);
    if (today) return today.date;
    const firstInMonth = days.find((d) => d.inMonth);
    return firstInMonth?.date ?? days[0]?.date ?? "";
  }, [days, selectedDate]);

  const [focusedDate, setFocusedDate] = useState<string>(initialFocus);
  const cellRefs = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => {
    if (selectedDate && days.some((d) => d.date === selectedDate)) {
      setFocusedDate(selectedDate);
    } else if (!days.some((d) => d.date === focusedDate)) {
      setFocusedDate(initialFocus);
    }
  }, [days, focusedDate, initialFocus, selectedDate]);

  const registerRef = useCallback((date: string, el: HTMLElement | null) => {
    if (el) {
      cellRefs.current.set(date, el);
    } else {
      cellRefs.current.delete(date);
    }
  }, []);

  const handleKeyDown = useCallback(
    (index: number, e: KeyboardEvent<HTMLElement>) => {
      if (days.length === 0) return;
      let nextIndex: number | null = null;

      switch (e.key) {
        case "ArrowRight":
          nextIndex = Math.min(days.length - 1, index + 1);
          break;
        case "ArrowLeft":
          nextIndex = Math.max(0, index - 1);
          break;
        case "ArrowDown":
          nextIndex = Math.min(days.length - 1, index + 7);
          break;
        case "ArrowUp":
          nextIndex = Math.max(0, index - 7);
          break;
        case "Home":
          nextIndex = Math.floor(index / 7) * 7;
          break;
        case "End":
          nextIndex = Math.min(days.length - 1, Math.floor(index / 7) * 7 + 6);
          break;
        default:
          return;
      }

      if (nextIndex !== null && nextIndex !== index) {
        e.preventDefault();
        const nextDay = days[nextIndex];
        if (nextDay) {
          setFocusedDate(nextDay.date);
          cellRefs.current.get(nextDay.date)?.focus();
        }
      }
    },
    [days]
  );

  const label = ariaLabel ?? `Dagkalender for ${monthLabel}`;

  if (days.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={label} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen dager å vise for {monthLabel}.
        </div>
      </FigureFrame>
    );
  }

  const weeks: Array<{ weekNum: number; cells: Array<{ day: DayCalendarDay; index: number }> }> = [];
  for (let i = 0; i < days.length; i += 7) {
    const slice = days.slice(i, i + 7).map((day, offset) => ({
      day,
      index: i + offset,
    }));
    const firstValid = slice.find((c) => /^\d{4}-\d{2}-\d{2}/.test(c.day.date));
    const weekNum = firstValid ? isoWeekNumber(firstValid.day.date) : 0;
    weeks.push({ weekNum, cells: slice });
  }

  const inMonthDays = days.filter((d) => d.inMonth);
  const totalsSource = inMonthDays.length > 0 ? inMonthDays : days;
  const maxTotal = Math.max(
    0,
    ...days.map((d) => (Number.isFinite(d.total) ? Math.max(0, d.total) : 0))
  );

  const seriesTotals: Record<string, number> = {};
  for (const s of series) {
    seriesTotals[s.key] = totalsSource.reduce(
      (sum, d) => sum + Math.max(0, Number(d.values[s.key]) || 0),
      0
    );
  }

  const hasAside = showSharesAside && series.length > 0;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={label} className={className}>
      <div className="day-cal-wrap">
        <div className={cn("day-cal-layout", hasAside && "has-aside")}>
          <div className="day-cal-main">
            <div className="day-cal-header">
              <span className="day-cal-month">{monthLabel}</span>
              {unit ? <span className="day-cal-unit">{unit}</span> : null}
            </div>

            <div className="day-cal-grid-wrap" role="grid" aria-label={label}>
              <div className="day-cal-weekdays" role="row">
                <span className="day-cal-wk-head" role="columnheader">
                  Uke
                </span>
                {WEEKDAYS.map((wd) => (
                  <span key={wd} className="day-cal-wd-head" role="columnheader">
                    {wd}
                  </span>
                ))}
              </div>

              {weeks.map((week, wIdx) => (
                <div key={`w-${week.weekNum}-${wIdx}`} className="day-cal-week" role="row">
                  <span
                    className="day-cal-wk-num"
                    role="rowheader"
                    aria-label={week.weekNum > 0 ? `Uke ${week.weekNum}` : undefined}
                  >
                    {week.weekNum > 0 ? week.weekNum : ""}
                  </span>
                  {week.cells.map(({ day, index }) => (
                    <CalendarDayCell
                      key={day.date}
                      day={day}
                      index={index}
                      series={series}
                      maxTotal={maxTotal}
                      isSelected={selectedDate === day.date}
                      isFocused={focusedDate === day.date}
                      unit={unit}
                      registerRef={registerRef}
                      onFocusDate={setFocusedDate}
                      onSelectDate={onSelectDate}
                      onKeyDown={handleKeyDown}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>

          {hasAside ? (
            <DayCalendarShares
              series={series}
              totals={seriesTotals}
              unit={unit}
              title={`Fordeling · ${monthLabel}`}
            />
          ) : null}
        </div>
      </div>
    </FigureFrame>
  );
}
