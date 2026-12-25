"use client";

/**
 * Portal DatePicker (F-030).
 * - Monday-first 6-week fixed-height calendar grid (42 cells) with ISO 8601 week numbers.
 * - Renders in a flat hairline portal (`anchor.closest("dialog[open]") ?? document.body`), zero shadow.
 * - Supports `min` / `max` bounds (`YYYY-MM-DD`), today ring, selected fill, "I dag" shortcut,
 *   and full keyboard navigation (`Arrow*`, `PageUp`/`PageDown`, `Home`/`End`, `Enter`/`Escape`).
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export interface DatePickerProps {
  value: string | null;
  onChange: (isoDate: string) => void;
  min?: string;
  max?: string;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
}

export interface CalendarDayCell {
  iso: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
  isoWeek: number;
}

export const NB_MONTHS = [
  "Januar",
  "Februar",
  "Mars",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Desember",
] as const;

export const NB_WEEKDAYS_SHORT = ["Ma", "Ti", "On", "To", "Fr", "Lø", "Sø"] as const;

/** Format a local Date as `YYYY-MM-DD`. */
export function formatIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Parse a `YYYY-MM-DD` string into a local noon Date (avoids DST midnight shifts). */
export function parseIsoDate(iso: string | null | undefined): Date | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return null;
  }
  return dt;
}

/**
 * Compute ISO 8601 week number (1..53).
 * Week 1 is the week containing the year's first Thursday (Monday-first).
 */
export function getIsoWeek(date: Date): number {
  const utc = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/** Build a fixed 6-week (42-cell) Monday-first grid for `year`, `monthIndex` (0..11). */
export function buildMonthGrid(
  year: number,
  monthIndex: number,
  todayIso?: string
): CalendarDayCell[] {
  const today = todayIso ?? formatIsoDate(new Date());
  const firstOfMonth = new Date(year, monthIndex, 1, 12, 0, 0, 0);
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const start = new Date(year, monthIndex, 1 - mondayOffset, 12, 0, 0, 0);

  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < 42; i++) {
    const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12, 0, 0, 0);
    const iso = formatIsoDate(dt);
    cells.push({
      iso,
      day: dt.getDate(),
      inMonth: dt.getMonth() === monthIndex,
      isToday: iso === today,
      isoWeek: getIsoWeek(dt),
    });
  }
  return cells;
}

function isOutOfRange(iso: string, min?: string, max?: string): boolean {
  if (min && iso < min) return true;
  if (max && iso > max) return true;
  return false;
}

export function DatePicker({
  value,
  onChange,
  min,
  max,
  label,
  placeholder = "Velg dato",
  disabled = false,
  id,
  className,
}: DatePickerProps) {
  const generatedId = useId();
  const baseId = id ?? generatedId;
  const panelId = `${baseId}-panel`;

  const todayIso = useMemo(() => formatIsoDate(new Date()), []);
  const initialDate = parseIsoDate(value) ?? parseIsoDate(todayIso) ?? new Date();

  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [viewYear, setViewYear] = useState(initialDate.getFullYear());
  const [viewMonth, setViewMonth] = useState(initialDate.getMonth());
  const [focusIso, setFocusIso] = useState(value ?? todayIso);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dayRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    setMounted(true);
  }, []);

  const cells = useMemo(
    () => buildMonthGrid(viewYear, viewMonth, todayIso),
    [viewYear, viewMonth, todayIso]
  );

  const weeks = useMemo(() => {
    const rows: Array<{ isoWeek: number; days: CalendarDayCell[] }> = [];
    for (let w = 0; w < 6; w++) {
      const slice = cells.slice(w * 7, w * 7 + 7);
      rows.push({ isoWeek: slice[0].isoWeek, days: slice });
    }
    return rows;
  }, [cells]);

  const updatePos = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const pRect = panel.getBoundingClientRect();
    const pw = pRect.width || 308;
    const ph = pRect.height || 320;
    const pad = 8;
    const left = Math.max(pad, Math.min(rect.left, window.innerWidth - pw - pad));
    let top = rect.bottom + 6;
    if (top + ph > window.innerHeight - pad && rect.top - ph - 6 >= pad) {
      top = rect.top - ph - 6;
    } else {
      top = Math.max(pad, Math.min(top, window.innerHeight - ph - pad));
    }
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open || !mounted) {
      setPos(null);
      return;
    }
    updatePos();
    const raf = window.requestAnimationFrame(() => {
      updatePos();
      dayRefs.current.get(focusIso)?.focus();
    });
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", updatePos, true);
      window.removeEventListener("resize", updatePos);
    };
  }, [open, mounted, updatePos, focusIso]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        panelRef.current &&
        !panelRef.current.contains(target) &&
        triggerRef.current &&
        !triggerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const openPanel = () => {
    if (disabled) return;
    const base = parseIsoDate(value) ?? parseIsoDate(todayIso) ?? new Date();
    setViewYear(base.getFullYear());
    setViewMonth(base.getMonth());
    setFocusIso(formatIsoDate(base));
    setOpen(true);
  };

  const shiftFocusDays = (deltaDays: number) => {
    const dt = parseIsoDate(focusIso) ?? new Date(viewYear, viewMonth, 1, 12);
    dt.setDate(dt.getDate() + deltaDays);
    const nextIso = formatIsoDate(dt);
    setViewYear(dt.getFullYear());
    setViewMonth(dt.getMonth());
    setFocusIso(nextIso);
    window.requestAnimationFrame(() => dayRefs.current.get(nextIso)?.focus());
  };

  const shiftViewMonth = (deltaMonths: number) => {
    const dt = parseIsoDate(focusIso) ?? new Date(viewYear, viewMonth, 1, 12);
    const targetDay = dt.getDate();
    const moved = new Date(viewYear, viewMonth + deltaMonths, 1, 12);
    const maxDay = new Date(moved.getFullYear(), moved.getMonth() + 1, 0).getDate();
    moved.setDate(Math.min(targetDay, maxDay));
    const nextIso = formatIsoDate(moved);
    setViewYear(moved.getFullYear());
    setViewMonth(moved.getMonth());
    setFocusIso(nextIso);
    window.requestAnimationFrame(() => dayRefs.current.get(nextIso)?.focus());
  };

  const handleDayKeyDown = (e: KeyboardEvent<HTMLButtonElement>, cell: CalendarDayCell) => {
    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        shiftFocusDays(-1);
        break;
      case "ArrowRight":
        e.preventDefault();
        shiftFocusDays(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        shiftFocusDays(-7);
        break;
      case "ArrowDown":
        e.preventDefault();
        shiftFocusDays(7);
        break;
      case "Home": {
        e.preventDefault();
        const dt = parseIsoDate(cell.iso);
        if (dt) shiftFocusDays(-((dt.getDay() + 6) % 7));
        break;
      }
      case "End": {
        e.preventDefault();
        const dt = parseIsoDate(cell.iso);
        if (dt) shiftFocusDays(6 - ((dt.getDay() + 6) % 7));
        break;
      }
      case "PageUp":
        e.preventDefault();
        shiftViewMonth(e.shiftKey ? -12 : -1);
        break;
      case "PageDown":
        e.preventDefault();
        shiftViewMonth(e.shiftKey ? 12 : 1);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (!isOutOfRange(cell.iso, min, max)) {
          onChange(cell.iso);
          setOpen(false);
          triggerRef.current?.focus();
        }
        break;
    }
  };

  const portalHost =
    mounted && open && typeof document !== "undefined"
      ? (triggerRef.current?.closest("dialog[open]") ?? document.body)
      : null;

  return (
    <div className={cn("date-picker-root", className)}>
      {label && (
        <label htmlFor={baseId} className="select-search-label">
          {label}
        </label>
      )}
      <button
        ref={triggerRef}
        id={baseId}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => (open ? setOpen(false) : openPanel())}
        className={cn("date-picker-trigger", open && "is-open")}
      >
        <Calendar className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
        <span className={cn("tabular-nums", !value && "text-ink-3")}>
          {value ?? placeholder}
        </span>
      </button>

      {portalHost &&
        open &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-label={label ?? "Datovelger"}
            className="date-picker-panel print-hidden"
            style={{
              top: pos ? pos.top : -9999,
              left: pos ? pos.left : -9999,
              visibility: pos ? "visible" : "hidden",
            }}
          >
            <div className="date-picker-head">
              <button
                type="button"
                className="date-picker-nav-btn"
                aria-label="Forrige måned"
                onClick={() => shiftViewMonth(-1)}
              >
                <ChevronLeft className="w-4 h-4" strokeWidth={1.5} />
              </button>
              <span className="date-picker-month-label">
                {NB_MONTHS[viewMonth]} {viewYear}
              </span>
              <button
                type="button"
                className="date-picker-nav-btn"
                aria-label="Neste måned"
                onClick={() => shiftViewMonth(1)}
              >
                <ChevronRight className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>

            <table className="date-picker-grid" role="grid">
              <thead>
                <tr>
                  <th scope="col" className="date-picker-wk-head" aria-label="Ukenummer">
                    Uke
                  </th>
                  {NB_WEEKDAYS_SHORT.map((wd) => (
                    <th key={wd} scope="col" className="date-picker-wd">
                      {wd}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {weeks.map((week, wIdx) => (
                  <tr key={`${viewYear}-${viewMonth}-w${wIdx}`}>
                    <th scope="row" className="date-picker-wk tabular-nums">
                      {week.isoWeek}
                    </th>
                    {week.days.map((cell) => {
                      const isSelected = cell.iso === value;
                      const out = isOutOfRange(cell.iso, min, max);
                      const isFocusTarget = cell.iso === focusIso;
                      return (
                        <td key={cell.iso} className="date-picker-td">
                          <button
                            ref={(el) => {
                              if (el) dayRefs.current.set(cell.iso, el);
                              else dayRefs.current.delete(cell.iso);
                            }}
                            type="button"
                            disabled={out}
                            tabIndex={isFocusTarget ? 0 : -1}
                            aria-pressed={isSelected}
                            aria-current={cell.isToday ? "date" : undefined}
                            aria-label={cell.iso}
                            onClick={() => {
                              if (out) return;
                              onChange(cell.iso);
                              setOpen(false);
                              triggerRef.current?.focus();
                            }}
                            onKeyDown={(e) => handleDayKeyDown(e, cell)}
                            className={cn(
                              "date-picker-day tabular-nums",
                              !cell.inMonth && "is-outside",
                              cell.isToday && "is-today",
                              isSelected && "is-selected"
                            )}
                          >
                            {cell.day}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="date-picker-foot">
              <button
                type="button"
                disabled={isOutOfRange(todayIso, min, max)}
                className="date-picker-today-btn"
                onClick={() => {
                  if (isOutOfRange(todayIso, min, max)) return;
                  onChange(todayIso);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                I dag
              </button>
            </div>
          </div>,
          portalHost
        )}
    </div>
  );
}

export default DatePicker;
