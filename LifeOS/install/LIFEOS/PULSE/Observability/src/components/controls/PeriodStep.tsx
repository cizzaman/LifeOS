"use client";

/**
 * Period stepper control (F-029).
 * - Exposes `[data-period-steps]` for keyboard discovery.
 * - Previous / Next buttons enforce >= 44px touch target, disable at bounds,
 *   and hide in `@media print` (`.period-step-btn`, `.print-hidden`).
 * - Supports `Alt+ArrowLeft` / `Alt+ArrowRight` outside text inputs.
 */

import { useEffect, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export interface PeriodStepProps {
  label: ReactNode;
  onPrev: () => void;
  onNext: () => void;
  canPrev?: boolean;
  canNext?: boolean;
  prevLabel?: string;
  nextLabel?: string;
  enableShortcuts?: boolean;
  className?: string;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function PeriodStep({
  label,
  onPrev,
  onNext,
  canPrev = true,
  canNext = true,
  prevLabel = "Forrige periode",
  nextLabel = "Neste periode",
  enableShortcuts = true,
  className,
}: PeriodStepProps) {
  useEffect(() => {
    if (!enableShortcuts || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (isEditableTarget(e.target)) return;
      if (e.key === "ArrowLeft" && canPrev) {
        e.preventDefault();
        onPrev();
      } else if (e.key === "ArrowRight" && canNext) {
        e.preventDefault();
        onNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enableShortcuts, canPrev, canNext, onPrev, onNext]);

  return (
    <div
      data-period-steps=""
      role="group"
      aria-label="Periodevelger"
      className={cn("period-step", className)}
    >
      <button
        type="button"
        onClick={onPrev}
        disabled={!canPrev}
        aria-label={prevLabel}
        title={`${prevLabel} (Alt+←)`}
        className="period-step-btn print-hidden"
      >
        <ChevronLeft className="w-4 h-4" strokeWidth={1.5} />
      </button>

      <span className="period-step-label">{label}</span>

      <button
        type="button"
        onClick={onNext}
        disabled={!canNext}
        aria-label={nextLabel}
        title={`${nextLabel} (Alt+→)`}
        className="period-step-btn print-hidden"
      >
        <ChevronRight className="w-4 h-4" strokeWidth={1.5} />
      </button>
    </div>
  );
}

export default PeriodStep;
