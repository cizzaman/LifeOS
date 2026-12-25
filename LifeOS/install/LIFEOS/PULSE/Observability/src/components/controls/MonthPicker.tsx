"use client";

/**
 * Portal MonthPicker (F-030).
 * - 3x4 month grid producing `YYYY-MM` values.
 * - Year stepping, "Denne måneden" shortcut, `min` / `max` bounds,
 *   and full keyboard navigation (`Arrow*`, `PageUp`/`PageDown`, `Enter`/`Escape`).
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

export interface MonthPickerProps {
  value: string | null;
  onChange: (yearMonth: string) => void;
  min?: string;
  max?: string;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
}

const NB_MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mai",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Okt",
  "Nov",
  "Des",
] as const;

export function formatYearMonth(year: number, monthIndex: number): string {
  return `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
}

export function parseYearMonth(ym: string | null | undefined): { year: number; month: number } | null {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return null;
  const [y, m] = ym.split("-").map(Number);
  if (m < 1 || m > 12) return null;
  return { year: y, month: m - 1 };
}

function isMonthOutOfRange(ym: string, min?: string, max?: string): boolean {
  if (min && ym < min) return true;
  if (max && ym > max) return true;
  return false;
}

export function MonthPicker({
  value,
  onChange,
  min,
  max,
  label,
  placeholder = "Velg måned",
  disabled = false,
  id,
  className,
}: MonthPickerProps) {
  const generatedId = useId();
  const baseId = id ?? generatedId;
  const panelId = `${baseId}-panel`;

  const now = useMemo(() => new Date(), []);
  const currentYm = formatYearMonth(now.getFullYear(), now.getMonth());
  const initial = parseYearMonth(value) ?? { year: now.getFullYear(), month: now.getMonth() };

  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [viewYear, setViewYear] = useState(initial.year);
  const [focusMonth, setFocusMonth] = useState(initial.month);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const monthRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    setMounted(true);
  }, []);

  const updatePos = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const pRect = panel.getBoundingClientRect();
    const pw = pRect.width || 260;
    const ph = pRect.height || 230;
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
      monthRefs.current[focusMonth]?.focus();
    });
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", updatePos, true);
      window.removeEventListener("resize", updatePos);
    };
  }, [open, mounted, updatePos, focusMonth]);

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
    const parsed = parseYearMonth(value) ?? { year: now.getFullYear(), month: now.getMonth() };
    setViewYear(parsed.year);
    setFocusMonth(parsed.month);
    setOpen(true);
  };

  const shiftFocus = (deltaMonths: number) => {
    const total = viewYear * 12 + focusMonth + deltaMonths;
    const nextYear = Math.floor(total / 12);
    const nextMonth = ((total % 12) + 12) % 12;
    setViewYear(nextYear);
    setFocusMonth(nextMonth);
    window.requestAnimationFrame(() => monthRefs.current[nextMonth]?.focus());
  };

  const handleMonthKeyDown = (e: KeyboardEvent<HTMLButtonElement>, mIdx: number) => {
    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        shiftFocus(-1);
        break;
      case "ArrowRight":
        e.preventDefault();
        shiftFocus(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        shiftFocus(-3);
        break;
      case "ArrowDown":
        e.preventDefault();
        shiftFocus(3);
        break;
      case "PageUp":
        e.preventDefault();
        shiftFocus(-12);
        break;
      case "PageDown":
        e.preventDefault();
        shiftFocus(12);
        break;
      case "Enter":
      case " ": {
        e.preventDefault();
        const ym = formatYearMonth(viewYear, mIdx);
        if (!isMonthOutOfRange(ym, min, max)) {
          onChange(ym);
          setOpen(false);
          triggerRef.current?.focus();
        }
        break;
      }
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
            aria-label={label ?? "Månedsvelger"}
            className="date-picker-panel month-picker-panel print-hidden"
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
                aria-label="Forrige år"
                onClick={() => setViewYear((y) => y - 1)}
              >
                <ChevronLeft className="w-4 h-4" strokeWidth={1.5} />
              </button>
              <span className="date-picker-month-label tabular-nums">{viewYear}</span>
              <button
                type="button"
                className="date-picker-nav-btn"
                aria-label="Neste år"
                onClick={() => setViewYear((y) => y + 1)}
              >
                <ChevronRight className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>

            <div className="month-picker-grid" role="grid" aria-label={`Måneder i ${viewYear}`}>
              {NB_MONTHS_SHORT.map((shortLabel, mIdx) => {
                const ym = formatYearMonth(viewYear, mIdx);
                const isSelected = ym === value;
                const isCurrent = ym === currentYm;
                const out = isMonthOutOfRange(ym, min, max);
                return (
                  <button
                    key={ym}
                    ref={(el) => {
                      monthRefs.current[mIdx] = el;
                    }}
                    type="button"
                    disabled={out}
                    tabIndex={focusMonth === mIdx ? 0 : -1}
                    aria-pressed={isSelected}
                    aria-current={isCurrent ? "date" : undefined}
                    aria-label={ym}
                    onClick={() => {
                      if (out) return;
                      onChange(ym);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    onKeyDown={(e) => handleMonthKeyDown(e, mIdx)}
                    className={cn(
                      "month-picker-cell",
                      isCurrent && "is-today",
                      isSelected && "is-selected"
                    )}
                  >
                    {shortLabel}
                  </button>
                );
              })}
            </div>

            <div className="date-picker-foot">
              <button
                type="button"
                disabled={isMonthOutOfRange(currentYm, min, max)}
                className="date-picker-today-btn"
                onClick={() => {
                  if (isMonthOutOfRange(currentYm, min, max)) return;
                  onChange(currentYm);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                Denne måneden
              </button>
            </div>
          </div>,
          portalHost
        )}
    </div>
  );
}

export default MonthPicker;
