"use client";

import type { CSSProperties } from "react";
import { TONE_VAR, useVizTipProps, type FigureTone, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export interface FigureLevelRow {
  id: string;
  label: string;
  rule?: string;
  count: number | string;
  unit?: string;
  share: number | null;
  tone?: FigureTone;
  tip?: VizTipData;
}

export interface FigureLevelsProps {
  id?: string;
  rows: FigureLevelRow[];
  caption?: string;
  ariaLabel: string;
  className?: string;
}

interface LevelRowItemProps {
  row: FigureLevelRow;
  index: number;
}

function LevelRowItem({ row, index }: LevelRowItemProps) {
  const tipProps = useVizTipProps(row.tip);
  const toneColor = TONE_VAR[row.tone ?? "primary"];
  const clampedShare =
    row.share !== null && Number.isFinite(row.share)
      ? Math.max(0, Math.min(100, row.share))
      : null;

  return (
    <div
      role="listitem"
      className={`doc-level-row${row.tip ? " has-tip" : ""}`}
      style={
        {
          "--tone": toneColor,
          "--row-index": index,
        } as CSSProperties
      }
      tabIndex={row.tip ? 0 : undefined}
      {...tipProps}
    >
      <div className="doc-level-meta">
        <span className="doc-level-label">{row.label}</span>
        {row.rule ? <span className="doc-level-rule">{row.rule}</span> : null}
      </div>

      <div className="doc-level-track" aria-hidden="true">
        {clampedShare !== null ? (
          <div className="doc-level-bar-wrap">
            <div
              className="doc-level-bar"
              style={{ width: `${clampedShare}%` }}
            />
          </div>
        ) : (
          <div className="doc-level-dashed" />
        )}
      </div>

      <div className="doc-level-num">
        <span className="doc-level-count">{row.count}</span>
        {row.unit ? <span className="doc-level-unit">{row.unit}</span> : null}
      </div>
    </div>
  );
}

export function FigureLevels({
  id,
  rows,
  caption,
  ariaLabel,
  className,
}: FigureLevelsProps) {
  if (rows.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen nivåer å vise.
        </div>
      </FigureFrame>
    );
  }

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      <div className="doc-levels" role="list" aria-label={ariaLabel}>
        {rows.map((row, index) => (
          <LevelRowItem key={row.id} row={row} index={index} />
        ))}
      </div>
    </FigureFrame>
  );
}
