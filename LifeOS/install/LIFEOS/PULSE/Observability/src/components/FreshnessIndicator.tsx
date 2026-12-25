"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computeClampedPosition } from "@/components/ui/tooltip-modal";

export interface FreshnessFile {
  name: string;
  date: string | null;
  source: "state" | "content" | "filename" | "mtime" | "unknown";
}
export interface FreshnessData {
  dataDate: string | null;
  label: string;
  daysOld: number | null;
  tier: "fresh" | "aging" | "stale" | "unknown";
  perFile: FreshnessFile[];
}

function formatAge(daysOld: number | null): string {
  if (daysOld == null) return "—";
  if (daysOld < 1) return "today";
  if (daysOld < 2) return "1 day old";
  if (daysOld < 60) return `${daysOld} days old`;
  const months = Math.round(daysOld / 30);
  if (months < 12) return `${months} mo old`;
  const years = (daysOld / 365).toFixed(1);
  return `${years} yr old`;
}

const TIER_STYLE: Record<FreshnessData["tier"], { key: string | null; label: string }> = {
  fresh: { key: "var(--ok)", label: "Fresh" },
  aging: { key: "var(--warn)", label: "Aging" },
  stale: { key: "var(--err)", label: "Stale" },
  unknown: { key: null, label: "Unknown" },
};

export function FreshnessIndicator({
  freshness,
  className = "",
  compact = false,
}: {
  freshness: FreshnessData | null | undefined;
  className?: string;
  /** Drop the `· N of M sources dated` inline label so the pill stays narrow
   *  when mounted in chrome. Hover tooltip still shows full per-source list. */
  compact?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tipId = useId();

  useEffect(() => {
    setMounted(true);
  }, []);

  const updatePos = useCallback(() => {
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;
    const next = computeClampedPosition(
      trigger.getBoundingClientRect(),
      tip.getBoundingClientRect(),
      "right"
    );
    setPos({ top: next.top, left: next.left });
  }, []);

  useLayoutEffect(() => {
    if (!hover || !mounted) {
      setPos(null);
      return;
    }
    updatePos();
    const raf = window.requestAnimationFrame(updatePos);
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", updatePos, true);
      window.removeEventListener("resize", updatePos);
    };
  }, [hover, mounted, updatePos]);

  if (!freshness) {
    return (
      <div
        className={`inline-flex items-center gap-1.5 mono text-[12px] uppercase tracking-[0.08em] text-ink-3 ${className}`}
      >
        No date info
      </div>
    );
  }
  const style = TIER_STYLE[freshness.tier];
  const dated = freshness.perFile.filter((f) => f.date);
  const undated = freshness.perFile.filter((f) => !f.date);
  const sorted = [...dated].sort((a, b) => (a.date! < b.date! ? -1 : 1));
  const top = sorted.slice(0, 6);

  return (
    <div
      ref={triggerRef}
      className={`relative inline-block ${className}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div
        aria-describedby={hover && dated.length > 0 ? tipId : undefined}
        className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 mono text-[12px] uppercase tracking-[0.08em] leading-[1.5] text-ink-2 cursor-default"
        aria-label={`Data freshness: ${style.label} — ${formatAge(freshness.daysOld)}`}
      >
        {style.key && <span className="fig-key" style={{ color: style.key }} aria-hidden />}
        <span>{style.label}</span>
        <span className="text-ink-3">· {formatAge(freshness.daysOld)}</span>
        {!compact && freshness.label && freshness.label !== "No date info" && (
          <span className="text-ink-3">· {freshness.label}</span>
        )}
      </div>

      {hover &&
        mounted &&
        dated.length > 0 &&
        createPortal(
          <div
            ref={tipRef}
            id={tipId}
            role="tooltip"
            className="viz-tooltip w-72 max-w-[calc(100vw-24px)]"
            style={{
              position: "fixed",
              top: pos ? pos.top : -9999,
              left: pos ? pos.left : -9999,
              visibility: pos ? "visible" : "hidden",
              zIndex: 140,
              pointerEvents: "none",
            }}
          >
            <div className="viz-tooltip-title">Data sources</div>
            <div className="flex flex-col gap-1">
              {top.map((f) => (
                <div key={f.name} className="viz-tooltip-row">
                  <span className="text-ink-2 break-words min-w-0">{f.name}</span>
                  <span className="mono text-ink-3 shrink-0">{f.date}</span>
                </div>
              ))}
            </div>
            {undated.length > 0 && (
              <div className="viz-tooltip-meta">
                {undated.length} file{undated.length === 1 ? "" : "s"} without a date
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
