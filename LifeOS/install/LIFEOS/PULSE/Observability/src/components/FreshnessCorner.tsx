"use client";

/**
 * Global FreshnessCorner v2 (F-027).
 *
 * - 7-day outlined status squares (`is-ok`, `is-active`, `is-missed`, `is-pending` dashed).
 * - `ResizeObserver` maintains `--figures-corner-height` on `<html>`.
 * - Unified `useVizTipProps(..., { side: "below" })` via `VizTooltipProvider` (0 shadow).
 * - Automatically hidden in `@media print` via `.freshness-corner.print-hidden`.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import {
  useVizTipProps,
  type VizTipData,
  type VizTipRow,
} from "@/lib/viz-types";

interface FreshnessSource {
  id: string;
  label: string;
  updatedAt: string | null;
  status: "ok" | "warn" | "err";
  detail: string;
}

interface FreshnessDayTrack {
  date: string;
  label: string;
  count: number;
  status: "ok" | "empty" | "today" | "missed" | "pending";
}

interface FreshnessFileSummary {
  slug: string;
  name: string;
  age_days: number;
  stale?: boolean;
}

interface FreshnessSummaryResponse {
  pulseOk?: boolean;
  updatedAt?: string;
  sources?: FreshnessSource[];
  track7d?: FreshnessDayTrack[];
  total?: number;
  fresh_count?: number;
  stale_count?: number;
  overall_pct?: number;
  overall_grade?: string;
  updated_at?: string | null;
  activity_7d?: number[];
  recent_7d?: number[];
  days_7?: number[];
  files?: FreshnessFileSummary[];
}

type DaySquareState = "is-ok" | "is-active" | "is-missed" | "is-pending";

interface DaySquare {
  label: string;
  count: number;
  state: DaySquareState;
}

function formatShortAge(days: number | null): string {
  if (days == null || !Number.isFinite(days)) return "synkronisert";
  if (days < 1) return "i dag";
  const rounded = Math.floor(days);
  if (rounded === 1) return "1d siden";
  if (rounded < 60) return `${rounded}d siden`;
  return `${Math.round(rounded / 30)}mnd siden`;
}

function formatRelativeIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 2) return "akkurat nå";
  if (mins < 60) return `${mins}m siden`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}t siden`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "1d siden";
  if (days < 60) return `${days}d siden`;
  return `${Math.round(days / 30)}mnd siden`;
}

function deriveDaySquares(data: FreshnessSummaryResponse): DaySquare[] {
  if (Array.isArray(data.track7d) && data.track7d.length === 7) {
    return data.track7d.map((d) => {
      const count = typeof d.count === "number" && Number.isFinite(d.count) ? Math.max(0, d.count) : 0;
      let state: DaySquareState;
      if (d.status === "pending") {
        state = "is-pending";
      } else if (d.status === "today") {
        state = count > 0 ? "is-active" : "is-pending";
      } else if (d.status === "ok" || count > 0) {
        state = "is-ok";
      } else {
        state = "is-missed";
      }
      return { label: d.label || d.date, count, state };
    });
  }

  const provided = data.activity_7d ?? data.recent_7d ?? data.days_7;
  if (Array.isArray(provided) && provided.length === 7) {
    return provided.map((n, i) => {
      const count = typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
      const isToday = i === 6;
      const state: DaySquareState = isToday
        ? count > 0
          ? "is-active"
          : "is-pending"
        : count > 0
          ? "is-ok"
          : "is-missed";
      return { label: isToday ? "I dag" : `${6 - i}d siden`, count, state };
    });
  }

  const buckets = [0, 0, 0, 0, 0, 0, 0];
  for (const f of data.files ?? []) {
    if (typeof f.age_days !== "number" || !Number.isFinite(f.age_days) || f.age_days < 0) continue;
    const dayAgo = Math.floor(f.age_days);
    if (dayAgo >= 0 && dayAgo <= 6) buckets[6 - dayAgo] += 1;
  }
  return buckets.map((count, i) => {
    const isToday = i === 6;
    const state: DaySquareState = isToday
      ? count > 0
        ? "is-active"
        : "is-pending"
      : count > 0
        ? "is-ok"
        : "is-missed";
    return { label: isToday ? "I dag" : `${6 - i}d siden`, count, state };
  });
}

export default function FreshnessCorner() {
  const [data, setData] = useState<FreshnessSummaryResponse | null>(null);
  const cornerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch("/api/freshness/summary", { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as FreshnessSummaryResponse;
        if (
          !cancelled &&
          json &&
          (Array.isArray(json.sources) ||
            typeof json.total === "number" ||
            Array.isArray(json.files))
        ) {
          setData(json);
        }
      } catch {
        /* fail soft */
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // Measure height via ResizeObserver into `--figures-corner-height` (F-027)
  useEffect(() => {
    const el = cornerRef.current;
    if (!el || typeof document === "undefined") return;

    const writeHeight = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      document.documentElement.style.setProperty("--figures-corner-height", `${h}px`);
    };
    writeHeight();

    if (typeof ResizeObserver === "undefined") {
      return () => {
        document.documentElement.style.removeProperty("--figures-corner-height");
      };
    }

    const observer = new ResizeObserver(writeHeight);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--figures-corner-height");
    };
  }, [data]);

  const computed = useMemo(() => {
    if (!data) return null;
    const sources = Array.isArray(data.sources) ? data.sources : [];
    const files = Array.isArray(data.files) ? data.files : [];
    const total = data.total ?? (sources.length > 0 ? sources.length : files.length);
    const freshCount =
      data.fresh_count ??
      (sources.length > 0
        ? sources.filter((s) => s.status === "ok").length
        : files.filter((f) => !f.stale).length);
    const staleCount = data.stale_count ?? Math.max(0, total - freshCount);
    const overallPct = typeof data.overall_pct === "number" ? Math.round(data.overall_pct) : null;

    const minAge =
      files.length > 0
        ? files.reduce<number | null>((min, f) => {
            if (typeof f.age_days !== "number" || !Number.isFinite(f.age_days)) return min;
            return min == null ? f.age_days : Math.min(min, f.age_days);
          }, null)
        : null;

    const latestSourceIso = sources
      .map((s) => s.updatedAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1);

    const primaryAgeLabel =
      formatRelativeIso(latestSourceIso) ??
      (minAge != null
        ? formatShortAge(minAge)
        : formatRelativeIso(data.updatedAt ?? data.updated_at)) ??
      "synkronisert";

    const squares = deriveDaySquares(data);
    const recentTotal = squares.reduce((sum, d) => sum + d.count, 0);

    const hasErr = sources.some((s) => s.status === "err") || data.pulseOk === false;
    const statusColor = hasErr
      ? "var(--err)"
      : staleCount === 0
        ? "var(--ok)"
        : overallPct != null && overallPct < 60
          ? "var(--err)"
          : "var(--warn)";

    const rows: VizTipRow[] =
      sources.length > 0
        ? sources.slice(0, 8).map((s) => ({
            label: s.label,
            value: formatRelativeIso(s.updatedAt) ?? s.detail,
            color:
              s.status === "ok"
                ? "var(--ok)"
                : s.status === "err"
                  ? "var(--err)"
                  : "var(--warn)",
          }))
        : files.slice(0, 8).map((f) => ({
            label: f.name || f.slug,
            value: formatShortAge(f.age_days),
            color: f.stale ? "var(--warn)" : "var(--ok)",
          }));

    rows.push({
      label: "7-dagers aktivitet",
      value: `${recentTotal} ${recentTotal === 1 ? "hendelse" : "hendelser"}`,
      muted: true,
    });

    const tip: VizTipData = {
      title: "Ferskhet",
      subtitle:
        overallPct != null
          ? `${overallPct}%${data.overall_grade ? ` · ${data.overall_grade}` : ""}`
          : `${freshCount}/${total} ferske kilder`,
      rows,
      side: "below",
    };

    return { primaryAgeLabel, freshCount, total, squares, statusColor, tip };
  }, [data]);

  const tipProps = useVizTipProps(computed?.tip);

  if (!computed) return null;

  return (
    <div ref={cornerRef} className="freshness-corner print-hidden">
      <button
        type="button"
        {...tipProps}
        aria-label={`Ferskhet: ${computed.primaryAgeLabel}, ${computed.freshCount} av ${computed.total} ferske`}
        className="freshness-corner-trigger"
      >
        <span className="fig-key" style={{ color: computed.statusColor }} aria-hidden />
        <span>{computed.primaryAgeLabel}</span>
        {computed.total > 0 && (
          <span className="text-ink-3 tabular-nums">
            {computed.freshCount}/{computed.total}
          </span>
        )}
        <span aria-hidden className="freshness-days">
          {computed.squares.map((sq, idx) => (
            <span
              key={`${sq.label}-${idx}`}
              className={cn("freshness-day", sq.state)}
            />
          ))}
        </span>
      </button>
    </div>
  );
}
