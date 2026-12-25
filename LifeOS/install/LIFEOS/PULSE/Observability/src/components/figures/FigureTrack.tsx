"use client";

import type { CSSProperties } from "react";
import { useVizTipProps, type VizTipData } from "@/lib/viz-types";
import { FigureFrame } from "./FigureFrame";

export interface TrackGroup {
  id: string;
  label: string;
  from: number;
  to: number;
  quiet?: boolean;
}

export interface TrackStep {
  id: string;
  label: string;
  code?: string;
  action?: string;
  kind?: "acting" | "check" | "passive";
  tip?: VizTipData;
}

export interface TrackJoin {
  from: number;
  to: number;
  label: string;
}

export interface TrackOutcome {
  label: string;
  value?: string;
  tone?: "good" | "bad" | "muted";
}

export interface TrackAside {
  from: number;
  to: number;
  title?: string;
  body?: string;
  outcomes?: TrackOutcome[];
}

export interface TrackPlannedSpan {
  from: number;
  to: number;
  label: string;
}

export interface FigureTrackProps {
  id?: string;
  groups?: TrackGroup[];
  steps: TrackStep[];
  joins?: TrackJoin[];
  asides?: TrackAside[];
  planned?: TrackPlannedSpan[];
  caption?: string;
  ariaLabel: string;
  className?: string;
}

const KIND_COLOR: Record<NonNullable<TrackStep["kind"]>, string> = {
  acting: "var(--primary)",
  check: "var(--viz-3)",
  passive: "var(--muted)",
};

const KIND_SR: Record<NonNullable<TrackStep["kind"]>, string> = {
  acting: "aktiv handling",
  check: "kontrollpunkt",
  passive: "passivt steg",
};

const OUTCOME_COLOR: Record<NonNullable<TrackOutcome["tone"]>, string> = {
  good: "var(--viz-good)",
  bad: "var(--red)",
  muted: "var(--muted)",
};

function resolveGridSpan(
  from: number,
  to: number,
  stepCount: number,
  zeroIndexed: boolean
): string {
  const rawStart = zeroIndexed ? from + 1 : from;
  const rawEnd = zeroIndexed ? to + 1 : to;
  const lo = Math.max(1, Math.min(stepCount, Math.min(rawStart, rawEnd)));
  const hi = Math.max(lo, Math.min(stepCount, Math.max(rawStart, rawEnd)));
  return `${lo} / ${hi + 1}`;
}

interface TrackStepCellProps {
  step: TrackStep;
  column: number;
  isLast: boolean;
}

function TrackStepCell({ step, column, isLast }: TrackStepCellProps) {
  const tipProps = useVizTipProps(step.tip);
  const kind = step.kind ?? "acting";
  const dotColor = KIND_COLOR[kind];

  return (
    <div
      role="listitem"
      className={`doc-track-step is-${kind}${isLast ? " is-last" : ""}${step.tip ? " has-tip" : ""}`}
      style={
        {
          "--track-dot-color": dotColor,
          gridColumn: `${column} / ${column + 1}`,
          gridRow: 2,
        } as CSSProperties
      }
      tabIndex={step.tip ? 0 : undefined}
      {...tipProps}
    >
      <div className="doc-track-node-line" aria-hidden="true">
        <span className="doc-track-dot" />
      </div>
      <div className="doc-track-step-body">
        <span className="doc-track-step-label">
          {step.label}
          <span className="sr-only"> ({KIND_SR[kind]})</span>
        </span>
        {step.code ? <code className="doc-track-step-code">{step.code}</code> : null}
        {step.action ? (
          <span className="doc-track-step-action">{step.action}</span>
        ) : null}
      </div>
    </div>
  );
}

export function FigureTrack({
  id,
  groups = [],
  steps,
  joins = [],
  asides = [],
  planned = [],
  caption,
  ariaLabel,
  className,
}: FigureTrackProps) {
  if (steps.length === 0) {
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        <div className="doc-figure-empty" role="status">
          Ingen steg i livssyklussporet.
        </div>
      </FigureFrame>
    );
  }

  const allFroms = [
    ...groups.map((g) => g.from),
    ...joins.map((j) => j.from),
    ...asides.map((a) => a.from),
    ...planned.map((p) => p.from),
  ];
  const zeroIndexed = allFroms.some((v) => v === 0);
  const stepCount = steps.length;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      <div className="doc-track-wrap">
        <div
          className="doc-track-grid"
          role="list"
          aria-label={ariaLabel}
          style={{ "--track-cols": stepCount } as CSSProperties}
        >
          {/* Row 1: Upper group brackets */}
          {groups.map((group) => (
            <div
              key={group.id}
              className={`doc-track-group${group.quiet ? " is-quiet" : ""}`}
              style={{
                gridColumn: resolveGridSpan(group.from, group.to, stepCount, zeroIndexed),
                gridRow: 1,
              }}
            >
              <span className="doc-track-group-label">{group.label}</span>
            </div>
          ))}

          {/* Row 2: Lifecycle steps */}
          {steps.map((step, index) => (
            <TrackStepCell
              key={step.id}
              step={step}
              column={index + 1}
              isLast={index === stepCount - 1}
            />
          ))}

          {/* Row 3: Jump / join notes */}
          {joins.map((join, idx) => (
            <div
              key={`join-${idx}`}
              className="doc-track-join"
              style={{
                gridColumn: resolveGridSpan(join.from, join.to, stepCount, zeroIndexed),
                gridRow: 3,
              }}
            >
              <span className="doc-track-join-arrow" aria-hidden="true">
                ↷
              </span>
              <span className="doc-track-join-label">{join.label}</span>
            </div>
          ))}

          {/* Row 4: Flat aside cards with 7px outcome keys */}
          {asides.map((aside, idx) => (
            <div
              key={`aside-${idx}`}
              className="doc-track-aside"
              style={{
                gridColumn: resolveGridSpan(aside.from, aside.to, stepCount, zeroIndexed),
                gridRow: 4,
              }}
            >
              {aside.title ? (
                <div className="doc-track-aside-title">{aside.title}</div>
              ) : null}
              {aside.body ? (
                <p className="doc-track-aside-body">{aside.body}</p>
              ) : null}
              {aside.outcomes && aside.outcomes.length > 0 ? (
                <ul className="doc-track-outcomes">
                  {aside.outcomes.map((outcome, oIdx) => {
                    const oColor = OUTCOME_COLOR[outcome.tone ?? "muted"];
                    return (
                      <li key={oIdx} className="doc-track-outcome">
                        <span className="doc-track-outcome-key">
                          <span
                            className="fig-key"
                            aria-hidden="true"
                            style={{ color: oColor }}
                          />
                          <span>{outcome.label}</span>
                        </span>
                        {outcome.value != null ? (
                          <span className="doc-track-outcome-val">
                            {outcome.value}
                          </span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ))}

          {/* Row 5+: Planned dashed spans on dedicated rows */}
          {planned.map((span, idx) => (
            <div
              key={`planned-${idx}`}
              className="doc-track-planned"
              style={{
                gridColumn: resolveGridSpan(span.from, span.to, stepCount, zeroIndexed),
                gridRow: 5 + idx,
              }}
            >
              <span className="doc-track-planned-label">{span.label}</span>
            </div>
          ))}
        </div>
      </div>
    </FigureFrame>
  );
}
