"use client";

/**
 * Interactive data table primitive (F-032).
 * - 3-step sorting: number/date (`desc -> asc -> none`), text (`asc -> desc -> none`) via `Intl.Collator("nb")`.
 * - `aria-sort` on sortable headers; pinned top/bottom rows stay fixed across sorts.
 * - Optional proportional in-cell bar, in-cell `<VizSparkline />`, horizontal scroll-edge indicators,
 *   and 1-click formula-safe CSV export via `@/lib/export`.
 * - Emits `data-shortcut-row` + `data-shortcut-label` for keyboard row navigation (`j`/`k`).
 * - Strict rule: column help (`helpTip`) is always rendered as a sibling OUTSIDE the sort `<button>`.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Download } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  downloadBlob,
  sanitizeFilename,
  toCsv,
  type ExportColumn,
} from "@/lib/export";
import { InfoTip } from "@/components/ui/tooltip-modal";
import { VizSparkline } from "@/components/viz/VizSparkline";
import { TONE_VAR, type FigureTone } from "@/lib/viz-types";

export type DataTableSortType = "text" | "number" | "date" | false;
export type DataTableSortDirection = "asc" | "desc";

export interface DataTableSortState {
  columnId: string;
  direction: DataTableSortDirection;
}

export interface DataTableColumn<T> {
  id: string;
  label: string;
  align?: "left" | "right";
  sortType?: DataTableSortType;
  sortValue?: (row: T) => string | number | Date | null | undefined;
  accessor?: (row: T) => unknown;
  render?: (row: T, index: number) => ReactNode;
  /** Optional proportional in-cell bar */
  bar?: {
    value: (row: T) => number | null | undefined;
    max?: number;
    tone?: FigureTone;
  };
  /** Optional in-cell sparkline */
  sparkline?: {
    values: (row: T) => ReadonlyArray<number | null>;
    tone?: FigureTone;
  };
  /** Column help rendered strictly OUTSIDE the sort button */
  helpTip?: ReactNode;
  exportLabel?: string;
  exportValue?: (row: T) => unknown;
  className?: string;
}

export interface DataTableProps<T> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  rowKey?: (row: T, index: number) => string;
  pinned?: (row: T) => "top" | "bottom" | null;
  getRowLabel?: (row: T, index: number) => string;
  onRowClick?: (row: T, index: number) => void;
  defaultSort?: DataTableSortState | null;
  exportFilename?: string;
  exportLabel?: string;
  emptyLabel?: string;
  caption?: string;
  ariaLabel?: string;
  className?: string;
}

const NB_COLLATOR = new Intl.Collator("nb", { numeric: true, sensitivity: "base" });

/**
 * Advance 3-step sort state:
 * - number / date: desc -> asc -> none
 * - text:          asc  -> desc -> none
 */
export function nextSortState(
  current: DataTableSortState | null,
  columnId: string,
  sortType: Exclude<DataTableSortType, false>
): DataTableSortState | null {
  const first: DataTableSortDirection =
    sortType === "number" || sortType === "date" ? "desc" : "asc";
  const second: DataTableSortDirection = first === "desc" ? "asc" : "desc";

  if (!current || current.columnId !== columnId) {
    return { columnId, direction: first };
  }
  if (current.direction === first) {
    return { columnId, direction: second };
  }
  return null;
}

function readRawValue<T>(row: T, col: DataTableColumn<T>): unknown {
  if (col.sortValue) return col.sortValue(row);
  if (col.accessor) return col.accessor(row);
  if (row && typeof row === "object") {
    return (row as Record<string, unknown>)[col.id];
  }
  return undefined;
}

function compareCellValues(
  a: unknown,
  b: unknown,
  sortType: Exclude<DataTableSortType, false>,
  direction: DataTableSortDirection
): number {
  const aMissing = a === null || a === undefined || a === "";
  const bMissing = b === null || b === undefined || b === "";
  if (aMissing && bMissing) return 0;
  // Missing values always sink to the bottom regardless of sort direction.
  if (aMissing) return 1;
  if (bMissing) return -1;

  let cmp = 0;
  if (sortType === "number") {
    const na = typeof a === "number" ? a : Number(a);
    const nb = typeof b === "number" ? b : Number(b);
    const aBad = !Number.isFinite(na);
    const bBad = !Number.isFinite(nb);
    if (aBad && bBad) cmp = 0;
    else if (aBad) return 1;
    else if (bBad) return -1;
    else cmp = na - nb;
  } else if (sortType === "date") {
    const ta = a instanceof Date ? a.getTime() : Date.parse(String(a));
    const tb = b instanceof Date ? b.getTime() : Date.parse(String(b));
    const aBad = !Number.isFinite(ta);
    const bBad = !Number.isFinite(tb);
    if (aBad && bBad) cmp = 0;
    else if (aBad) return 1;
    else if (bBad) return -1;
    else cmp = ta - tb;
  } else {
    cmp = NB_COLLATOR.compare(String(a), String(b));
  }

  return direction === "asc" ? cmp : -cmp;
}

/** Sort rows while keeping pinned top/bottom rows anchored in their original relative order. */
export function sortTableRows<T>(
  rows: readonly T[],
  columns: readonly DataTableColumn<T>[],
  sort: DataTableSortState | null,
  pinned?: (row: T) => "top" | "bottom" | null
): T[] {
  const top: T[] = [];
  const middle: Array<{ row: T; idx: number }> = [];
  const bottom: T[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const pin = pinned ? pinned(row) : null;
    if (pin === "top") top.push(row);
    else if (pin === "bottom") bottom.push(row);
    else middle.push({ row, idx: i });
  }

  if (sort) {
    const col = columns.find((c) => c.id === sort.columnId);
    if (col && col.sortType !== false) {
      const sortType = col.sortType ?? "text";
      middle.sort((a, b) => {
        const cmp = compareCellValues(
          readRawValue(a.row, col),
          readRawValue(b.row, col),
          sortType,
          sort.direction
        );
        return cmp !== 0 ? cmp : a.idx - b.idx;
      });
    }
  }

  return [...top, ...middle.map((m) => m.row), ...bottom];
}

/** Build formula-injection-safe CSV string for a DataTable dataset via `@/lib/export`. */
export function buildDataTableCsv<T>(
  rows: readonly T[],
  columns: readonly DataTableColumn<T>[]
): string {
  const exportCols: ExportColumn<T>[] = columns.map((col) => ({
    key: col.id,
    label: col.exportLabel ?? col.label,
    get: (row) => {
      if (col.exportValue) return col.exportValue(row);
      if (col.accessor) return col.accessor(row);
      if (col.sortValue) return col.sortValue(row);
      if (row && typeof row === "object") {
        return (row as Record<string, unknown>)[col.id];
      }
      return "";
    },
  }));
  return toCsv(rows, exportCols);
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  pinned,
  getRowLabel,
  onRowClick,
  defaultSort = null,
  exportFilename,
  exportLabel = "CSV",
  emptyLabel = "Ingen rader å vise",
  caption,
  ariaLabel,
  className,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<DataTableSortState | null>(defaultSort);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });
  const scrollRef = useRef<HTMLDivElement>(null);

  const sortedRows = useMemo(
    () => sortTableRows(rows, columns, sort, pinned),
    [rows, columns, sort, pinned]
  );

  // Pre-compute max value per bar column so in-cell proportional bars share one scale.
  const barMaxByCol = useMemo(() => {
    const map = new Map<string, number>();
    for (const col of columns) {
      if (!col.bar) continue;
      if (typeof col.bar.max === "number" && col.bar.max > 0) {
        map.set(col.id, col.bar.max);
        continue;
      }
      let max = 0;
      for (const row of rows) {
        const v = col.bar.value(row);
        if (typeof v === "number" && Number.isFinite(v)) {
          max = Math.max(max, Math.abs(v));
        }
      }
      map.set(col.id, max > 0 ? max : 1);
    }
    return map;
  }, [columns, rows]);

  const updateScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollEdges((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right }
    );
  }, []);

  useEffect(() => {
    updateScrollEdges();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", updateScrollEdges);
    return () => window.removeEventListener("resize", updateScrollEdges);
  }, [updateScrollEdges, sortedRows.length, columns.length]);

  const handleSort = (col: DataTableColumn<T>) => {
    if (col.sortType === false) return;
    const st = col.sortType ?? "text";
    setSort((prev) => nextSortState(prev, col.id, st));
  };

  const handleExportCsv = () => {
    if (!exportFilename) return;
    const csv = buildDataTableCsv(sortedRows, columns);
    downloadBlob(csv, sanitizeFilename(exportFilename, "csv"), "text/csv;charset=utf-8");
  };

  const resolveKey = (row: T, idx: number): string => {
    if (rowKey) return rowKey(row, idx);
    if (row && typeof row === "object" && "id" in row) {
      const id = (row as Record<string, unknown>).id;
      if (typeof id === "string" || typeof id === "number") return String(id);
    }
    return `row-${idx}`;
  };

  const resolveLabel = (row: T, idx: number): string => {
    if (getRowLabel) return getRowLabel(row, idx);
    const firstCol = columns[0];
    if (firstCol) {
      const val = readRawValue(row, firstCol);
      if (val !== null && val !== undefined) return String(val);
    }
    return `Rad ${idx + 1}`;
  };

  return (
    <div className={cn("data-table-wrap", className)}>
      {exportFilename && (
        <div className="data-table-toolbar print-hidden">
          <span className="data-table-count tabular-nums">
            {sortedRows.length} {sortedRows.length === 1 ? "rad" : "rader"}
          </span>
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={sortedRows.length === 0}
            className="data-table-export-btn"
          >
            <Download className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
            <span>{exportLabel}</span>
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={updateScrollEdges}
        className={cn(
          "table-scroll data-table-scroll",
          scrollEdges.left && "has-scroll-left",
          scrollEdges.right && "has-scroll-right"
        )}
      >
        <table className="data-table" aria-label={ariaLabel}>
          {caption && <caption className="data-table-caption">{caption}</caption>}
          <thead>
            <tr>
              {columns.map((col) => {
                const sortable = col.sortType !== false;
                const activeDir = sort?.columnId === col.id ? sort.direction : null;
                const ariaSort = !sortable
                  ? undefined
                  : activeDir === "asc"
                    ? "ascending"
                    : activeDir === "desc"
                      ? "descending"
                      : "none";

                return (
                  <th
                    key={col.id}
                    scope="col"
                    aria-sort={ariaSort}
                    className={cn(
                      "data-table-th",
                      col.align === "right" && "is-right",
                      col.className
                    )}
                  >
                    <div
                      className={cn(
                        "data-table-th-inner",
                        col.align === "right" && "is-right"
                      )}
                    >
                      {sortable ? (
                        <button
                          type="button"
                          className={cn(
                            "table-sort-button",
                            activeDir && `is-sorted-${activeDir}`
                          )}
                          onClick={() => handleSort(col)}
                        >
                          <span>{col.label}</span>
                        </button>
                      ) : (
                        <span>{col.label}</span>
                      )}

                      {/* Strict rule: help icon is a sibling OUTSIDE the sort button */}
                      {col.helpTip && (
                        <InfoTip
                          size="sm"
                          text={col.helpTip}
                          title={col.label}
                          label={`Om kolonnen ${col.label}`}
                        />
                      )}
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {sortedRows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, columns.length)} className="data-table-empty">
                  {emptyLabel}
                </td>
              </tr>
            ) : (
              sortedRows.map((row, idx) => {
                const pin = pinned ? pinned(row) : null;
                const label = resolveLabel(row, idx);
                return (
                  <tr
                    key={resolveKey(row, idx)}
                    data-shortcut-row=""
                    data-shortcut-label={label}
                    data-pinned={pin ?? undefined}
                    onClick={onRowClick ? () => onRowClick(row, idx) : undefined}
                    className={cn(
                      "data-table-row",
                      pin && `is-pinned-${pin}`,
                      onRowClick && "is-clickable"
                    )}
                  >
                    {columns.map((col) => {
                      const rendered = col.render
                        ? col.render(row, idx)
                        : (() => {
                            const raw = col.accessor
                              ? col.accessor(row)
                              : row && typeof row === "object"
                                ? (row as Record<string, unknown>)[col.id]
                                : undefined;
                            return raw === null || raw === undefined ? "—" : String(raw);
                          })();

                      const barVal = col.bar ? col.bar.value(row) : undefined;
                      const barMax = barMaxByCol.get(col.id) ?? 1;
                      const barPct =
                        typeof barVal === "number" && Number.isFinite(barVal)
                          ? Math.max(0, Math.min(100, (Math.abs(barVal) / barMax) * 100))
                          : 0;
                      const barColor = col.bar?.tone
                        ? TONE_VAR[col.bar.tone]
                        : "var(--viz-1)";

                      const sparkVals = col.sparkline ? col.sparkline.values(row) : null;

                      return (
                        <td
                          key={col.id}
                          className={cn(
                            "data-table-td",
                            col.align === "right" && "is-right tabular-nums",
                            col.className
                          )}
                        >
                          {col.bar ? (
                            <div className="data-table-bar-cell">
                              <span className="data-table-bar-text">{rendered}</span>
                              <span
                                aria-hidden="true"
                                className="data-table-bar-track"
                                style={{ "--viz-tone": barColor } as CSSProperties}
                              >
                                <span
                                  className="data-table-bar-fill"
                                  style={{ width: `${barPct.toFixed(1)}%` }}
                                />
                              </span>
                            </div>
                          ) : sparkVals ? (
                            <div className="data-table-spark-cell">
                              <VizSparkline
                                values={sparkVals}
                                width={76}
                                height={20}
                                tone={col.sparkline?.tone ?? "1"}
                              />
                              {col.render && <span>{rendered}</span>}
                            </div>
                          ) : (
                            rendered
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default DataTable;
