"use client";

import type { CSSProperties } from "react";
import { useVizTipProps, type VizTipData } from "@/lib/viz-types";
import { cn } from "@/lib/utils";
import { FigureFrame } from "./FigureFrame";

export type StepState = "done" | "current" | "stopped" | "todo" | "plain";

export interface FigureStepItem {
  id: string;
  label: string;
  detail?: string;
  code?: string;
  state?: StepState;
  href?: string;
  tip?: VizTipData;
}

export interface FigureStepsProps {
  id?: string;
  steps: FigureStepItem[];
  caption?: string;
  ariaLabel: string;
  className?: string;
  /** Render the semantic <ol> directly without an outer <figure> wrapper. */
  bare?: boolean;
}

const STATE_LABEL: Record<StepState, string> = {
  done: "Ferdig",
  current: "Pågår",
  stopped: "Stoppet",
  todo: "Venter",
  plain: "Steg",
};

function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://")
  ) {
    return trimmed;
  }
  return undefined;
}

interface StepListItemProps {
  step: FigureStepItem;
  index: number;
}

function StepListItem({ step, index }: StepListItemProps) {
  const tipProps = useVizTipProps(step.tip);
  const state: StepState = step.state ?? "plain";
  const href = safeHref(step.href);

  const markerText =
    state === "done"
      ? "✓"
      : state === "stopped"
        ? "×"
        : String(index + 1);

  return (
    <li
      className={cn("doc-step", `is-${state}`, step.tip && "has-tip")}
      aria-current={state === "current" ? "step" : undefined}
      tabIndex={!href && step.tip ? 0 : undefined}
      {...tipProps}
    >
      <div className="doc-step-rail" aria-hidden="true">
        <span className="doc-step-dot">{markerText}</span>
      </div>
      <div className="doc-step-body">
        <div className="doc-step-title-row">
          {href ? (
            <a href={href} className="doc-step-link">
              {step.label}
            </a>
          ) : (
            <span className="doc-step-label">{step.label}</span>
          )}
          <span className="sr-only"> ({STATE_LABEL[state]})</span>
        </div>
        {step.code ? <code className="doc-step-code">{step.code}</code> : null}
        {step.detail ? <p className="doc-step-detail">{step.detail}</p> : null}
      </div>
    </li>
  );
}

export function FigureSteps({
  id,
  steps,
  caption,
  ariaLabel,
  className,
  bare = false,
}: FigureStepsProps) {
  if (steps.length === 0) {
    const empty = (
      <div className="doc-figure-empty" role="status">
        Ingen steg å vise.
      </div>
    );
    if (bare) return empty;
    return (
      <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
        {empty}
      </FigureFrame>
    );
  }

  const list = (
    <ol
      className={cn("doc-steps", bare && className)}
      aria-label={ariaLabel}
      style={{ "--steps": steps.length } as CSSProperties}
    >
      {steps.map((step, index) => (
        <StepListItem key={step.id} step={step} index={index} />
      ))}
    </ol>
  );

  if (bare) return list;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={ariaLabel} className={className}>
      {list}
    </FigureFrame>
  );
}
