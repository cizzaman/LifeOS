"use client";

/**
 * Thin top read-only / Demo Lock banner (F-134).
 *
 * Shown whenever Pulse's server-enforced read-only mode is active (timed 30-min
 * Demo Lock or permanent LIFEOS_READ_ONLY=1). Displays live countdown and an
 * "Avslutt lesemodus" button when timed. Hidden in `@media print`.
 */

import { Lock, Unlock } from "lucide-react";
import { useObserverMode } from "@/contexts/ObserverModeContext";

function formatRemaining(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export default function ReadOnlyBanner() {
  const {
    readOnlyState,
    readOnlyBusy,
    readOnlyError,
    disableReadOnlyMode,
  } = useObserverMode();

  if (!readOnlyState.active) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="readonly-banner print-hidden"
    >
      <div className="readonly-banner-inner">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="fig-key" style={{ color: "var(--warn)" }} aria-hidden />
          <Lock className="w-3.5 h-3.5 text-ink-2 shrink-0" strokeWidth={1.5} aria-hidden />
          <span className="text-ink-1">
            {readOnlyState.permanent
              ? "Permanent lesemodus aktiv (LIFEOS_READ_ONLY)"
              : "Lesemodus aktiv — skriving, eksport og AI-kall er sperret"}
          </span>
          {!readOnlyState.permanent && readOnlyState.remainingSeconds > 0 && (
            <span className="text-ink-3 tabular-nums">
              ({formatRemaining(readOnlyState.remainingSeconds)} gjenstår)
            </span>
          )}
          {readOnlyError && <span className="text-ink-2">· {readOnlyError}</span>}
        </div>

        {!readOnlyState.permanent && (
          <button
            type="button"
            disabled={readOnlyBusy}
            onClick={() => void disableReadOnlyMode()}
            className="readonly-banner-btn"
          >
            <Unlock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
            <span>{readOnlyBusy ? "Avslutter…" : "Avslutt lesemodus"}</span>
          </button>
        )}
      </div>
    </div>
  );
}
