"use client";

/**
 * Horizontal ranked bar chart (F-049).
 * - Outlined bars (1px stroke + faint tint) with zero text truncation.
 * - Supports `mode="value"` (from 0) and `mode="change"` (`--viz-good` / `--viz-bad` around zero).
 * - Optional dashed `compare` reference marker (`--viz-compare`).
 * - Optional red dashed `threshold` line with automatic breach count badge.
 * - Defaults to `initialLimit = 10` with "Vis alle N" toggle; `othersItem` stays pinned last outside the limit count.
 */

import { useState, type CSSProperties } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { formatCompactNumber, formatSignedDelta } from "@/lib/charts/scale";
import {
  TONE_VAR,
  useVizTipProps,
  type FigureTone,
  type VizTipData,
} from "@/lib/viz-types";

export interface VizRankingItem {
  id: string;
  label: string;
  sublabel?: string;
  value: number;
  compare?: number | null;
  tone?: FigureTone;
  href?: string;
  tip?: VizTipData;
}

export interface VizRankingThreshold {
  value: number;
  label?: string;
}

export interface VizRankingProps {
  items: readonly VizRankingItem[];
  mode?: "value" | "change";
  tone?: FigureTone;
  unit?: string;
  threshold?: VizRankingThreshold;
  initialLimit?: number;
  othersItem?: VizRankingItem | null;
  formatValue?: (v: number) => string;
  emptyLabel?: string;
  ariaLabel?: string;
  className?: string;
}

function RankingRow({
  item,
  mode,
  defaultTone,
  scaleMin,
  scaleMax,
  zeroPct,
  thresholdPct,
  unit,
  formatVal,
  isOthers,
}: {
  item: VizRankingItem;
  mode: "value" | "change";
  defaultTone: FigureTone;
  scaleMin: number;
  scaleMax: number;
  zeroPct: number;
  thresholdPct: number | null;
  unit?: string;
  formatVal: (v: number) => string;
  isOthers?: boolean;
}) {
  const autoTip: VizTipData = item.tip ?? {
    title: item.label,
    subtitle: item.sublabel,
    rows: [
      {
        label: mode === "change" ? "Endring" : "Verdi",
        value: unit ? `${formatVal(item.value)} ${unit}` : formatVal(item.value),
        color:
          item.tone ??
          (mode === "change"
            ? item.value >= 0
              ? "good"
              : "bad"
            : defaultTone),
      },
      ...(item.compare != null
        ? [
            {
              label: "Sammenligning",
              value: unit ? `${formatVal(item.compare)} ${unit}` : formatVal(item.compare),
              color: "var(--viz-compare)",
              outline: true,
            },
          ]
        : []),
    ],
  };

  const tipProps = useVizTipProps(autoTip);
  const span = Math.max(scaleMax - scaleMin, 1e-9);
  const posOf = (v: number) => Math.max(0, Math.min(100, ((v - scaleMin) / span) * 100));

  const valuePct = posOf(item.value);
  const barLeft = mode === "change" ? Math.min(zeroPct, valuePct) : 0;
  const barWidth =
    mode === "change" ? Math.abs(valuePct - zeroPct) : Math.max(0, valuePct);
  const comparePct = item.compare != null ? posOf(item.compare) : null;

  const resolvedColor = item.tone
    ? TONE_VAR[item.tone]
    : mode === "change"
      ? item.value >= 0
        ? "var(--viz-good)"
        : "var(--viz-bad)"
      : TONE_VAR[defaultTone];

  const labelContent = (
    <div className="viz-ranking-label-wrap">
      <span className="viz-ranking-label">{item.label}</span>
      {item.sublabel && <span className="viz-ranking-sub">{item.sublabel}</span>}
    </div>
  );

  return (
    <div
      className={cn("viz-ranking-row", isOthers && "is-others")}
      role="listitem"
      tabIndex={0}
      data-ranking-id={item.id}
      style={{ "--viz-tone": resolvedColor } as CSSProperties}
      {...tipProps}
    >
      {item.href ? (
        <Link href={item.href} className="viz-ranking-link">
          {labelContent}
        </Link>
      ) : (
        labelContent
      )}

      <div className="viz-ranking-track" aria-hidden="true">
        {mode === "change" && (
          <span className="viz-ranking-zero" style={{ left: `${zeroPct.toFixed(2)}%` }} />
        )}
        {thresholdPct !== null && (
          <span
            className="viz-ranking-threshold"
            style={{ left: `${thresholdPct.toFixed(2)}%` }}
          />
        )}
        <span
          className="viz-ranking-bar"
          style={{
            left: `${barLeft.toFixed(2)}%`,
            width: `${barWidth.toFixed(2)}%`,
          }}
        />
        {comparePct !== null && (
          <span
            className="viz-ranking-compare"
            style={{ left: `${comparePct.toFixed(2)}%` }}
          />
        )}
      </div>

      <div className="viz-ranking-value">
        <span className="tabular-nums">{formatVal(item.value)}</span>
        {unit && <span className="viz-ranking-unit">{unit}</span>}
      </div>
    </div>
  );
}

export function VizRanking({
  items,
  mode = "value",
  tone = "1",
  unit,
  threshold,
  initialLimit = 10,
  othersItem = null,
  formatValue,
  emptyLabel = "Ingen data å rangere",
  ariaLabel = "Rangering",
  className,
}: VizRankingProps) {
  const [expanded, setExpanded] = useState(false);

  if (items.length === 0 && !othersItem) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const allValues: number[] = [];
  for (const item of items) {
    allValues.push(item.value);
    if (item.compare != null) allValues.push(item.compare);
  }
  if (othersItem) {
    allValues.push(othersItem.value);
    if (othersItem.compare != null) allValues.push(othersItem.compare);
  }
  if (threshold) {
    allValues.push(threshold.value);
  }

  let scaleMin = 0;
  let scaleMax = Math.max(0, ...allValues, 1e-9);
  if (mode === "change") {
    const maxAbs = Math.max(...allValues.map((v) => Math.abs(v)), 1e-9);
    scaleMin = -maxAbs;
    scaleMax = maxAbs;
  } else {
    scaleMin = Math.min(0, ...allValues);
    if (scaleMax <= scaleMin) scaleMax = scaleMin + 1;
  }

  const span = Math.max(scaleMax - scaleMin, 1e-9);
  const zeroPct = Math.max(0, Math.min(100, ((0 - scaleMin) / span) * 100));
  const thresholdPct = threshold
    ? Math.max(0, Math.min(100, ((threshold.value - scaleMin) / span) * 100))
    : null;

  const breaches = threshold
    ? items.filter((item) => item.value > threshold.value).length
    : 0;

  const limit = Math.max(1, initialLimit);
  const hasMore = items.length > limit;
  const visibleItems = expanded || !hasMore ? items : items.slice(0, limit);

  const formatVal =
    formatValue ??
    (mode === "change"
      ? (v: number) => formatSignedDelta(v)
      : (v: number) => formatCompactNumber(v));

  return (
    <div className={cn("viz-ranking", className)} aria-label={ariaLabel}>
      {threshold && (
        <div className="viz-ranking-meta">
          <span className="viz-ranking-threshold-note">
            <span
              aria-hidden="true"
              className="fig-key is-plan"
              style={{ color: "var(--red)" }}
            />
            <span>
              {threshold.label ?? "Grense"}: {formatVal(threshold.value)}
              {unit ? ` ${unit}` : ""}
            </span>
          </span>
          <span className="viz-ranking-breach-count" data-breach-count={breaches}>
            {breaches} {breaches === 1 ? "brudd" : "brudd"}
          </span>
        </div>
      )}

      <div role="list" aria-label={ariaLabel} className="viz-ranking-list">
        {visibleItems.map((item) => (
          <RankingRow
            key={item.id}
            item={item}
            mode={mode}
            defaultTone={tone}
            scaleMin={scaleMin}
            scaleMax={scaleMax}
            zeroPct={zeroPct}
            thresholdPct={thresholdPct}
            unit={unit}
            formatVal={formatVal}
          />
        ))}

        {othersItem && (
          <RankingRow
            key={othersItem.id}
            item={othersItem}
            mode={mode}
            defaultTone="muted"
            scaleMin={scaleMin}
            scaleMax={scaleMax}
            zeroPct={zeroPct}
            thresholdPct={thresholdPct}
            unit={unit}
            formatVal={formatVal}
            isOthers
          />
        )}
      </div>

      {hasMore && (
        <div className="viz-ranking-footer print-hidden">
          <button
            type="button"
            className="viz-toggle-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? `Vis topp ${limit}` : `Vis alle ${items.length}`}
          </button>
        </div>
      )}
    </div>
  );
}

export default VizRanking;
