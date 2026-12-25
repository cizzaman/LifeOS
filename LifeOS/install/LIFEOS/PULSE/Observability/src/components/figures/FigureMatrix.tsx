"use client";

import { useState, type CSSProperties } from "react";
import { TONE_VAR, type FigureTone } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export type MatrixCellState = "before" | "hit" | "after" | "idle";
export type MatrixRuleState = "hit" | "miss" | "later" | "idle";

export interface MatrixColumn {
  id: string;
  label: string;
  sub?: string;
  side?: boolean;
  tone?: FigureTone;
}

export interface MatrixRuleCard {
  id: string;
  label: string;
  meta?: string;
  state?: MatrixRuleState;
}

export interface MatrixCell {
  colId: string;
  order?: number;
  ruleCountLabel?: string;
  summary?: string;
  rules?: MatrixRuleCard[];
  state?: MatrixCellState;
}

export interface MatrixRow {
  id: string;
  label: string;
  sub?: string;
  cells: Record<string, MatrixCell | null>;
}

export interface MatrixExample {
  id: string;
  columns: string[];
  announcement: string;
  cellStates: Record<string, MatrixCellState>;
  ruleStates?: Record<string, MatrixRuleState>;
}

export interface FigureMatrixProps {
  id?: string;
  columns: MatrixColumn[];
  rows: MatrixRow[];
  examples?: {
    headers: string[];
    items: MatrixExample[];
    defaultActiveId?: string;
  };
  notes?: Array<{ term: string; text: string }>;
  caption?: string;
  ariaLabel: string;
  className?: string;
}

const CELL_STATE_SR: Record<MatrixCellState, string> = {
  before: "sjekket før treff",
  hit: "treff",
  after: "hoppet over",
  idle: "nøytral",
};

export function FigureMatrix({
  id,
  columns,
  rows,
  examples,
  notes = [],
  caption,
  ariaLabel,
  className,
}: FigureMatrixProps) {
  const [activeExampleId, setActiveExampleId] = useState<string | null>(
    examples?.defaultActiveId ?? null
  );

  if (columns.length === 0 || rows.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen rader eller kolonner i matrisen.
        </div>
      </FigureFrame>
    );
  }

  const activeExample =
    examples?.items.find((item) => item.id === activeExampleId) ?? null;

  const toggleExample = (exampleId: string) => {
    setActiveExampleId((prev) => (prev === exampleId ? null : exampleId));
  };

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      <div className="doc-matrix-wrap">
        <div
          className="doc-matrix-grid"
          role="grid"
          aria-label={ariaLabel}
          style={{ "--matrix-cols": columns.length } as CSSProperties}
        >
          {/* Header row (desktop) */}
          <div className="doc-matrix-header-row" role="row">
            <div className="doc-matrix-corner" role="columnheader" aria-hidden="true" />
            {columns.map((col) => {
              const colTone = TONE_VAR[col.tone ?? (col.side ? "4" : "primary")];
              return (
                <div
                  key={col.id}
                  role="columnheader"
                  className={`doc-matrix-col-head${col.side ? " is-side" : ""}`}
                  style={{ "--tone": colTone } as CSSProperties}
                >
                  <span className="doc-matrix-col-label">{col.label}</span>
                  {col.sub ? (
                    <span className="doc-matrix-col-sub">{col.sub}</span>
                  ) : null}
                </div>
              );
            })}
          </div>

          {/* Data rows */}
          {rows.map((row) => (
            <div key={row.id} className="doc-matrix-row" role="row">
              <div className="doc-matrix-row-head" role="rowheader">
                <span className="doc-matrix-row-label">{row.label}</span>
                {row.sub ? (
                  <span className="doc-matrix-row-sub">{row.sub}</span>
                ) : null}
              </div>

              {columns.map((col) => {
                const cell = row.cells[col.id] ?? null;
                const colTone = TONE_VAR[col.tone ?? (col.side ? "4" : "primary")];
                if (!cell) {
                  return (
                    <div
                      key={col.id}
                      role="gridcell"
                      className={`doc-matrix-cell is-empty${col.side ? " is-side" : ""}`}
                      style={{ "--tone": colTone } as CSSProperties}
                    >
                      <span className="doc-matrix-cell-col">{col.label}</span>
                      <span className="doc-matrix-empty-dash" aria-label="Ikke relevant">
                        —
                      </span>
                    </div>
                  );
                }

                const key = `${row.id}:${col.id}`;
                const state: MatrixCellState =
                  activeExample?.cellStates[key] ?? cell.state ?? "idle";

                return (
                  <div
                    key={col.id}
                    role="gridcell"
                    className={`doc-matrix-cell is-${state}${col.side ? " is-side" : ""}`}
                    style={{ "--tone": colTone } as CSSProperties}
                  >
                    <span className="doc-matrix-cell-col">{col.label}</span>
                    <div className="doc-matrix-cell-top">
                      {cell.order != null ? (
                        <span className="doc-matrix-order" aria-hidden="true">
                          {cell.order}
                        </span>
                      ) : null}
                      {cell.ruleCountLabel ? (
                        <span className="doc-matrix-count">
                          {cell.ruleCountLabel}
                        </span>
                      ) : null}
                      {state !== "idle" ? (
                        <span className="sr-only"> ({CELL_STATE_SR[state]})</span>
                      ) : null}
                    </div>

                    {cell.summary ? (
                      <p className="doc-matrix-summary">{cell.summary}</p>
                    ) : null}

                    {cell.rules && cell.rules.length > 0 ? (
                      <ul className="doc-matrix-rules">
                        {cell.rules.map((rule) => {
                          const rState: MatrixRuleState =
                            activeExample?.ruleStates?.[rule.id] ??
                            rule.state ??
                            "idle";
                          return (
                            <li
                              key={rule.id}
                              className={`doc-matrix-rule is-${rState}`}
                            >
                              <span className="doc-matrix-rule-label">
                                {rule.label}
                              </span>
                              {rule.meta ? (
                                <span className="doc-matrix-rule-meta">
                                  {rule.meta}
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* Interactive trace examples */}
        {examples && examples.items.length > 0 ? (
          <div className="doc-matrix-examples">
            <div className="doc-matrix-examples-head">
              <span className="doc-matrix-examples-title">
                Klikk et eksempel for å spore stien
              </span>
              {activeExample ? (
                <button
                  type="button"
                  className="doc-matrix-reset-btn"
                  onClick={() => setActiveExampleId(null)}
                >
                  Nullstill
                </button>
              ) : null}
            </div>

            <div className="doc-matrix-table-scroll">
              <table className="doc-matrix-examples-table">
                <thead>
                  <tr>
                    <th scope="col" className="doc-matrix-col-action">
                      Spor
                    </th>
                    {examples.headers.map((header, idx) => (
                      <th key={idx} scope="col">
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {examples.items.map((item) => {
                    const isActive = activeExample?.id === item.id;
                    return (
                      <tr
                        key={item.id}
                        className={isActive ? "is-active" : undefined}
                      >
                        <td className="doc-matrix-col-action">
                          <button
                            type="button"
                            className="doc-matrix-example-btn"
                            aria-pressed={isActive}
                            onClick={() => toggleExample(item.id)}
                          >
                            {isActive ? "Aktiv" : "Vis"}
                          </button>
                        </td>
                        {examples.headers.map((_, colIdx) => (
                          <td key={colIdx}>{item.columns[colIdx] ?? ""}</td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div
              className={`doc-matrix-live${activeExample ? " has-message" : ""}`}
              role="status"
              aria-live="polite"
            >
              {activeExample?.announcement ?? ""}
            </div>
          </div>
        ) : null}

        {/* Optional glossary / notes */}
        {notes.length > 0 ? (
          <dl className="doc-matrix-notes">
            {notes.map((note, idx) => (
              <div key={`${note.term}-${idx}`} className="doc-matrix-note-item">
                <dt>{note.term}</dt>
                <dd>{note.text}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </FigureFrame>
  );
}
