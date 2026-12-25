"use client";

/**
 * 2D Heatmap matrix (F-050).
 * - Sequential mode: 7-step quantile scale (`--viz-seq-1..7`).
 * - Diverging mode: symmetric scale clamped at 90th percentile of `|x|` (`--viz-neg-3..1`, `--viz-mid`, `--viz-pos-1..3`).
 * - Theme-aware cell ink contrast (`--viz-cell-text-on-light` / `--viz-cell-text-on-dark`).
 * - `border-radius: 2px`, sticky column header when `rows.length > 20`, 2D arrow-key navigation with roving `tabIndex`.
 * - Missing cells (`null`/`undefined`) render distinctly as empty (never `0`).
 */

import { useRef, useState, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import {
  divergingBucket,
  divergingScaleLimit,
  formatCompactNumber,
  formatSignedDelta,
  quantileBuckets,
  quantileStep,
} from "@/lib/charts/scale";
import { useVizTip, type VizTipData } from "@/lib/viz-types";

export interface VizHeatmapProps {
  rows: readonly string[];
  cols: readonly string[];
  values: ReadonlyArray<ReadonlyArray<number | null | undefined>>;
  scale?: "sequential" | "diverging";
  formatValue?: (v: number) => string;
  showValues?: boolean;
  rowHeader?: string;
  emptyLabel?: string;
  ariaLabel?: string;
  onCellSelect?: (rowIdx: number, colIdx: number, value: number | null) => void;
  tipForCell?: (rowIdx: number, colIdx: number, value: number | null) => VizTipData;
  className?: string;
}

export function resolveHeatmapCellClass(
  value: number | null | undefined,
  scale: "sequential" | "diverging",
  thresholds: readonly number[],
  divLimit: number
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "is-missing";
  }
  if (scale === "diverging") {
    const b = divergingBucket(value, divLimit);
    if (b === 0) return "is-div-mid";
    return b < 0 ? `is-div-neg-${Math.abs(b)}` : `is-div-pos-${b}`;
  }
  const step = quantileStep(value, thresholds);
  return `is-seq-${step}`;
}

export function VizHeatmap({
  rows,
  cols,
  values,
  scale = "sequential",
  formatValue,
  showValues,
  rowHeader = "",
  emptyLabel = "Ingen datapunkter for varmekart",
  ariaLabel = "Varmekart",
  onCellSelect,
  tipForCell,
  className,
}: VizHeatmapProps) {
  const tip = useVizTip();
  const [focusCell, setFocusCell] = useState<{ r: number; c: number }>({ r: 0, c: 0 });
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  if (rows.length === 0 || cols.length === 0) {
    return (
      <div className={cn("viz-empty", className)} role="status">
        {emptyLabel}
      </div>
    );
  }

  const allNumeric: number[] = [];
  for (let r = 0; r < rows.length; r++) {
    const rowVals = values[r] ?? [];
    for (let c = 0; c < cols.length; c++) {
      const v = rowVals[c];
      if (typeof v === "number" && Number.isFinite(v)) {
        allNumeric.push(v);
      }
    }
  }

  const thresholds = scale === "sequential" ? quantileBuckets(allNumeric, 7) : [];
  const divLimit = scale === "diverging" ? divergingScaleLimit(allNumeric, 90) : 0;
  const stickyHeader = rows.length > 20;
  const displayValues = showValues ?? cols.length <= 12;

  const fmt =
    formatValue ??
    (scale === "diverging"
      ? (v: number) => formatSignedDelta(v)
      : (v: number) => formatCompactNumber(v));

  const moveFocus = (nextR: number, nextC: number) => {
    const r = Math.max(0, Math.min(rows.length - 1, nextR));
    const c = Math.max(0, Math.min(cols.length - 1, nextC));
    setFocusCell({ r, c });
    const btn = cellRefs.current.get(`${r}:${c}`);
    btn?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, r: number, c: number) => {
    switch (e.key) {
      case "ArrowRight":
        e.preventDefault();
        moveFocus(r, c + 1);
        break;
      case "ArrowLeft":
        e.preventDefault();
        moveFocus(r, c - 1);
        break;
      case "ArrowDown":
        e.preventDefault();
        moveFocus(r + 1, c);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveFocus(r - 1, c);
        break;
      case "Home":
        e.preventDefault();
        moveFocus(e.ctrlKey ? 0 : r, 0);
        break;
      case "End":
        e.preventDefault();
        moveFocus(e.ctrlKey ? rows.length - 1 : r, cols.length - 1);
        break;
    }
  };

  const buildTip = (r: number, c: number, val: number | null): VizTipData => {
    if (tipForCell) return tipForCell(r, c, val);
    return {
      title: `${rows[r]} · ${cols[c]}`,
      rows: [
        {
          label: scale === "diverging" ? "Endring" : "Verdi",
          value: val === null ? "Mangler data" : fmt(val),
          color: val === null ? "muted" : "1",
        },
      ],
    };
  };

  const minVal = allNumeric.length > 0 ? Math.min(...allNumeric) : 0;
  const maxVal = allNumeric.length > 0 ? Math.max(...allNumeric) : 0;

  return (
    <div className={cn("viz-heatmap-wrap", stickyHeader && "has-sticky-header", className)}>
      <div className="viz-heatmap-scroll table-scroll">
        <table
          className={cn("viz-heatmap-table", stickyHeader && "is-sticky-header")}
          role="grid"
          aria-label={ariaLabel}
          data-sticky-header={stickyHeader ? "true" : "false"}
        >
          <thead>
            <tr>
              <th scope="col" className="viz-heat-corner">
                {rowHeader}
              </th>
              {cols.map((col, cIdx) => (
                <th key={`${col}-${cIdx}`} scope="col" className="viz-heat-col-head">
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((rowLabel, rIdx) => {
              const rowVals = values[rIdx] ?? [];
              return (
                <tr key={`${rowLabel}-${rIdx}`}>
                  <th scope="row" className="viz-heat-row-head">
                    {rowLabel}
                  </th>
                  {cols.map((colLabel, cIdx) => {
                    const raw = rowVals[cIdx];
                    const numeric =
                      typeof raw === "number" && Number.isFinite(raw) ? raw : null;
                    const cellClass = resolveHeatmapCellClass(
                      numeric,
                      scale,
                      thresholds,
                      divLimit
                    );
                    const isFocused = focusCell.r === rIdx && focusCell.c === cIdx;
                    const tipData = buildTip(rIdx, cIdx, numeric);

                    return (
                      <td key={`${rIdx}-${cIdx}`} className="viz-heat-td">
                        <button
                          ref={(el) => {
                            const key = `${rIdx}:${cIdx}`;
                            if (el) cellRefs.current.set(key, el);
                            else cellRefs.current.delete(key);
                          }}
                          type="button"
                          tabIndex={isFocused ? 0 : -1}
                          className={cn("viz-heat-cell", cellClass)}
                          aria-label={`${rowLabel}, ${colLabel}: ${
                            numeric === null ? "ingen data" : fmt(numeric)
                          }`}
                          onKeyDown={(e) => handleKeyDown(e, rIdx, cIdx)}
                          onClick={() => {
                            setFocusCell({ r: rIdx, c: cIdx });
                            onCellSelect?.(rIdx, cIdx, numeric);
                          }}
                          onPointerEnter={(e) =>
                            tip.show({
                              anchor: e.currentTarget,
                              data: tipData,
                            })
                          }
                          onPointerLeave={(e) => tip.hide(e.currentTarget)}
                          onFocus={(e) => {
                            setFocusCell({ r: rIdx, c: cIdx });
                            tip.show({
                              anchor: e.currentTarget,
                              data: tipData,
                            });
                          }}
                          onBlur={(e) => tip.hide(e.currentTarget)}
                        >
                          {displayValues ? (numeric === null ? "—" : fmt(numeric)) : ""}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Scale legend */}
      <div className="viz-heat-legend" aria-hidden="true">
        {scale === "sequential" ? (
          <>
            <span>{allNumeric.length > 0 ? fmt(minVal) : "Lav"}</span>
            <span className="viz-heat-swatches">
              {[1, 2, 3, 4, 5, 6, 7].map((step) => (
                <span key={step} className={cn("viz-heat-swatch", `is-seq-${step}`)} />
              ))}
            </span>
            <span>{allNumeric.length > 0 ? fmt(maxVal) : "Høy"}</span>
          </>
        ) : (
          <>
            <span>{divLimit > 0 ? fmt(-divLimit) : "−"}</span>
            <span className="viz-heat-swatches">
              {[
                "is-div-neg-3",
                "is-div-neg-2",
                "is-div-neg-1",
                "is-div-mid",
                "is-div-pos-1",
                "is-div-pos-2",
                "is-div-pos-3",
              ].map((cls) => (
                <span key={cls} className={cn("viz-heat-swatch", cls)} />
              ))}
            </span>
            <span>{divLimit > 0 ? fmt(divLimit) : "+"}</span>
          </>
        )}
      </div>
    </div>
  );
}

export default VizHeatmap;
