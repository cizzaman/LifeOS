"use client";

/**
 * StatTile v2 (F-037).
 * Backward-compatible KPI card supporting:
 * - Existing props (`label`, `value`, `unit`, `icon`, `dim`, `sub`, `tip`, `className`)
 * - Optional `delta` with direction triangle and typographic Unicode minus `−`
 * - Optional `sparkline` (92px right column that collapses below `< 460px` container width)
 * - Optional `target` progress track (`3px` rule + `1px` vertical target marker)
 */

import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatSignedDelta, withTypographicMinus } from "@/lib/charts/scale";
import { InfoTip } from "@/components/ui/tooltip-modal";
import { VizSparkline } from "./VizSparkline";
import type { FigureTone, VizTipData } from "@/lib/viz-types";

export type StatTileDim =
  | "health"
  | "money"
  | "freedom"
  | "creative"
  | "relationships"
  | "rhythms"
  | "blue"
  | "ok"
  | "warn"
  | "err"
  | "neutral";

const DIM_COLOR: Record<StatTileDim, string> = {
  health: "var(--health)",
  money: "var(--money)",
  freedom: "var(--freedom)",
  creative: "var(--creative)",
  relationships: "var(--relationships)",
  rhythms: "var(--rhythms)",
  blue: "var(--primary)",
  ok: "var(--ok)",
  warn: "var(--warn)",
  err: "var(--err)",
  neutral: "var(--muted-2)",
};

export interface StatTileDelta {
  value: number | string;
  direction: "up" | "down" | "flat";
  tone: "good" | "bad" | "neutral";
  label?: string;
}

export interface StatTileTarget {
  label: string;
  value: number;
  target: number;
  met: boolean;
  partial?: boolean;
}

export type StatTileSparklineInput =
  | ReadonlyArray<number | null>
  | {
      values: ReadonlyArray<number | null>;
      tone?: FigureTone;
      tip?: VizTipData;
      ariaLabel?: string;
    };

export interface StatTileProps {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  icon?: LucideIcon;
  dim?: StatTileDim;
  sub?: ReactNode;
  tip?: ReactNode;
  delta?: StatTileDelta;
  sparkline?: StatTileSparklineInput;
  target?: StatTileTarget;
  className?: string;
}

function deltaToneColor(tone: StatTileDelta["tone"]): string {
  if (tone === "good") return "var(--viz-good)";
  if (tone === "bad") return "var(--viz-bad)";
  return "var(--muted)";
}

function deltaTriangle(direction: StatTileDelta["direction"]): string {
  if (direction === "up") return "▲";
  if (direction === "down") return "▼";
  return "—";
}

function formatDeltaDisplay(value: number | string): string {
  if (typeof value === "number") {
    return formatSignedDelta(value);
  }
  return withTypographicMinus(value);
}

export function StatTile({
  label,
  value,
  unit,
  dim,
  sub,
  tip,
  delta,
  sparkline,
  target,
  className,
}: StatTileProps) {
  const markerColor = dim ? DIM_COLOR[dim] : "var(--muted-2)";

  const sparkConfig = sparkline
    ? Array.isArray(sparkline)
      ? { values: sparkline as ReadonlyArray<number | null>, tone: "1" as FigureTone }
      : (sparkline as {
          values: ReadonlyArray<number | null>;
          tone?: FigureTone;
          tip?: VizTipData;
          ariaLabel?: string;
        })
    : null;

  const targetMetrics = target
    ? (() => {
        const denom = Math.max(target.target, target.value, 1e-9);
        const fillPct = Math.max(0, Math.min(100, (target.value / denom) * 100));
        const markerPct = Math.max(0, Math.min(100, (target.target / denom) * 100));
        const fillColor = target.met
          ? "var(--viz-good)"
          : target.partial
            ? "var(--primary)"
            : "var(--viz-1)";
        return { fillPct, markerPct, fillColor };
      })()
    : null;

  return (
    <div
      className={cn(
        "stat-tile bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-4 flex flex-col gap-2.5 min-w-0",
        className
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span aria-hidden className="fig-key" style={{ color: markerColor }} />
        <span className="label-caps text-ink-2">{label}</span>
        {tip && (
          <InfoTip
            size="sm"
            text={tip}
            title={typeof label === "string" ? label : undefined}
            label={typeof label === "string" ? `About ${label}` : "Metric explanation"}
            className="ml-auto"
          />
        )}
      </div>

      <div className={cn("stat-tile-body", sparkConfig && "has-sparkline")}>
        <div className="stat-tile-figure-col min-w-0">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="stat-value text-ink-1">{value}</span>
            {unit && <span className="text-[13px] font-sans text-ink-2">{unit}</span>}
          </div>

          {delta && (
            <div className="stat-tile-delta" data-delta-tone={delta.tone}>
              <span
                aria-hidden="true"
                className="stat-tile-delta-arrow"
                style={{ color: deltaToneColor(delta.tone) }}
              >
                {deltaTriangle(delta.direction)}
              </span>
              <span className="stat-tile-delta-value">{formatDeltaDisplay(delta.value)}</span>
              {delta.label && <span className="stat-tile-delta-label">{delta.label}</span>}
            </div>
          )}
        </div>

        {sparkConfig && (
          <div className="stat-tile-spark-col">
            <VizSparkline
              values={sparkConfig.values}
              width={92}
              height={26}
              tone={sparkConfig.tone ?? "1"}
              tip={sparkConfig.tip}
              ariaLabel={
                sparkConfig.ariaLabel ??
                (typeof label === "string" ? `${label} trend` : "Trend")
              }
            />
          </div>
        )}
      </div>

      {target && targetMetrics && (
        <div className="stat-tile-target" data-target-met={target.met ? "true" : "false"}>
          <div className="stat-tile-target-head">
            <span>{target.label}</span>
            <span className="tabular-nums">
              {target.value} / {target.target}
            </span>
          </div>
          <div className="stat-tile-target-track" role="progressbar" aria-valuenow={target.value} aria-valuemin={0} aria-valuemax={target.target} aria-label={target.label}>
            <div
              className="stat-tile-target-fill"
              style={{
                width: `${targetMetrics.fillPct.toFixed(1)}%`,
                background: targetMetrics.fillColor,
              }}
            />
            <span
              aria-hidden="true"
              className="stat-tile-target-mark"
              style={{ left: `${targetMetrics.markerPct.toFixed(1)}%` }}
            />
          </div>
        </div>
      )}

      {sub && (
        <div className="pt-2 border-t border-line-1 text-[13px] text-ink-2 leading-relaxed">
          {sub}
        </div>
      )}
    </div>
  );
}

export default StatTile;
