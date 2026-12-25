"use client";

import { useState, type CSSProperties } from "react";
import { useVizTipProps, type VizTipData } from "@/lib/viz-types";
import { cn } from "@/lib/utils";
import { FigureFrame } from "./FigureFrame";
import { FigureSteps, type FigureStepItem } from "./FigureSteps";

export type RunStatus = "running" | "queued" | "done" | "failed";

export interface RunBoardActiveRun {
  id: string;
  name: string;
  status?: "running" | "queued";
  startedAt?: string;
  progress?: number | null;
  progressState?: "determinate" | "indeterminate" | "stalled";
  steps?: FigureStepItem[];
  detail?: string;
}

export interface RunBoardFailure {
  id: string;
  name: string;
  message: string;
  occurredAt?: string;
  href?: string;
}

export interface RunBoardHistoryItem {
  id: string;
  name: string;
  status: RunStatus;
  queueMs?: number;
  runMs: number;
  startedAt?: string;
  summary?: string;
  href?: string;
  tip?: VizTipData;
}

export interface RunBoardCounts {
  running: number;
  queued: number;
  done: number;
  failed: number;
}

export interface RunBoardProps {
  id?: string;
  title?: string;
  live?: boolean;
  counts?: Partial<RunBoardCounts>;
  activeRun?: RunBoardActiveRun | null;
  failures?: RunBoardFailure[];
  history: RunBoardHistoryItem[];
  initialLimit?: number;
  caption?: string;
  ariaLabel?: string;
  className?: string;
}

const STATUS_COLOR: Record<RunStatus, string> = {
  running: "var(--primary)",
  queued: "var(--viz-3)",
  done: "var(--viz-good)",
  failed: "var(--red)",
};

const STATUS_LABEL: Record<RunStatus, string> = {
  running: "Running",
  queued: "Queued",
  done: "Done",
  failed: "Failed",
};

function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${Number(sec.toFixed(1))} s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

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

interface RunHistoryRowProps {
  item: RunBoardHistoryItem;
  maxTotalMs: number;
}

function RunHistoryRow({ item, maxTotalMs }: RunHistoryRowProps) {
  const tipProps = useVizTipProps(item.tip);
  const queueMs = Math.max(0, Number(item.queueMs) || 0);
  const runMs = Math.max(0, Number(item.runMs) || 0);
  const totalMs = queueMs + runMs;
  const queuePct = maxTotalMs > 0 ? (queueMs / maxTotalMs) * 100 : 0;
  const runPct = maxTotalMs > 0 ? (runMs / maxTotalMs) * 100 : 0;
  const toneColor = STATUS_COLOR[item.status];
  const href = safeHref(item.href);

  return (
    <li
      className={cn("run-history-row", item.tip && "has-tip")}
      style={{ "--tone": toneColor } as CSSProperties}
      tabIndex={!href && item.tip ? 0 : undefined}
      {...tipProps}
    >
      <div className="run-history-meta">
        <span
          className="fig-key"
          aria-hidden="true"
          style={{ color: toneColor }}
        />
        {href ? (
          <a href={href} className="run-history-link">
            {item.name}
          </a>
        ) : (
          <span className="run-history-name">{item.name}</span>
        )}
        <span className="sr-only"> ({STATUS_LABEL[item.status]})</span>
        {item.startedAt ? (
          <span className="run-history-time">{item.startedAt}</span>
        ) : null}
      </div>

      <div
        className="run-timeline"
        aria-label={`Køtid ${formatDurationMs(queueMs)}, kjøretid ${formatDurationMs(runMs)}`}
      >
        {queueMs > 0 ? (
          <span
            className="run-bar-queue"
            style={{ width: `${queuePct.toFixed(2)}%` }}
            title={`Køtid: ${formatDurationMs(queueMs)}`}
          />
        ) : null}
        {runMs > 0 ? (
          <span
            className="run-bar-exec"
            style={{ width: `${runPct.toFixed(2)}%` }}
            title={`Kjøretid: ${formatDurationMs(runMs)}`}
          />
        ) : null}
      </div>

      <div className="run-history-duration">
        <span>{formatDurationMs(totalMs)}</span>
      </div>
    </li>
  );
}

export function RunBoard({
  id,
  title = "Kjøringsoversikt",
  live,
  counts,
  activeRun = null,
  failures = [],
  history,
  initialLimit = 8,
  caption,
  ariaLabel,
  className,
}: RunBoardProps) {
  const [expanded, setExpanded] = useState(false);

  const derivedCounts: RunBoardCounts = {
    running:
      counts?.running ??
      history.filter((h) => h.status === "running").length +
        (activeRun && (activeRun.status ?? "running") === "running" ? 1 : 0),
    queued:
      counts?.queued ??
      history.filter((h) => h.status === "queued").length +
        (activeRun && activeRun.status === "queued" ? 1 : 0),
    done: counts?.done ?? history.filter((h) => h.status === "done").length,
    failed:
      counts?.failed ??
      Math.max(
        history.filter((h) => h.status === "failed").length,
        failures.length
      ),
  };

  const isLive = live ?? (derivedCounts.running > 0 || activeRun !== null);
  const safeLimit = Math.max(1, Math.floor(initialLimit));
  const visibleHistory = expanded ? history : history.slice(0, safeLimit);
  const hasMore = history.length > safeLimit;

  const maxTotalMs = Math.max(
    1,
    ...history.map((h) => Math.max(0, h.queueMs ?? 0) + Math.max(0, h.runMs))
  );

  const progressState =
    activeRun?.progressState ??
    (activeRun?.progress != null ? "determinate" : "indeterminate");
  const progressPct =
    activeRun?.progress != null && Number.isFinite(activeRun.progress)
      ? Math.max(0, Math.min(100, activeRun.progress))
      : 0;

  const boardAria = ariaLabel ?? title;

  return (
    <FigureFrame id={id} caption={caption} ariaLabel={boardAria} className={className}>
      <section className="run-board" aria-label={boardAria}>
        {/* Top bar with shared --cycle live indicator and 4 status counters */}
        <header className="run-board-header">
          <div className="run-board-title-group">
            {isLive ? (
              <span className="fig-hub" aria-hidden="true">
                <i />
              </span>
            ) : (
              <span
                className="fig-key is-round"
                aria-hidden="true"
                style={{ color: "var(--muted)" }}
              />
            )}
            <span className="run-board-title">{title}</span>
            <span className="run-board-state">
              {isLive ? "Live" : "Rolig"}
            </span>
          </div>

          <dl className="run-board-counts" aria-label="Statusoversikt">
            {(["running", "queued", "done", "failed"] as const).map((status) => (
              <div key={status} className="run-count-item">
                <dt className="run-count-label">
                  <span
                    className="fig-key"
                    aria-hidden="true"
                    style={{ color: STATUS_COLOR[status] }}
                  />
                  <span>{STATUS_LABEL[status]}</span>
                </dt>
                <dd className="run-count-value">{derivedCounts[status]}</dd>
              </div>
            ))}
          </dl>
        </header>

        {/* Active run card with FigureSteps and 3-state progress bar */}
        {activeRun ? (
          <div className="run-active-card">
            <div className="run-active-head">
              <div className="run-active-meta">
                <span className="run-active-name">{activeRun.name}</span>
                {activeRun.detail ? (
                  <span className="run-active-detail">{activeRun.detail}</span>
                ) : null}
              </div>
              <div className="run-active-right">
                {activeRun.startedAt ? (
                  <span className="run-active-started">{activeRun.startedAt}</span>
                ) : null}
                {progressState === "determinate" ? (
                  <span className="run-active-pct">{Math.round(progressPct)}%</span>
                ) : progressState === "stalled" ? (
                  <span className="run-active-pct is-stalled">Stanset</span>
                ) : (
                  <span className="run-active-pct">Pågår</span>
                )}
              </div>
            </div>

            <div
              className={cn("run-progress", `is-${progressState}`)}
              role="progressbar"
              aria-label={`Fremdrift for ${activeRun.name}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={
                progressState === "determinate" ? Math.round(progressPct) : undefined
              }
            >
              <div
                className={cn("run-progress-fill", `is-${progressState}`)}
                style={
                  progressState === "determinate"
                    ? { width: `${progressPct}%` }
                    : undefined
                }
              />
            </div>

            {activeRun.steps && activeRun.steps.length > 0 ? (
              <div className="run-active-steps">
                <FigureSteps
                  steps={activeRun.steps}
                  ariaLabel={`Steg for ${activeRun.name}`}
                  bare
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Error band with 1px --red left border */}
        {failures.length > 0 ? (
          <div className="run-failures" role="alert" aria-label="Feilede kjøringer">
            {failures.map((fail) => {
              const href = safeHref(fail.href);
              return (
                <div key={fail.id} className="run-failure-band">
                  <div className="run-failure-head">
                    {href ? (
                      <a href={href} className="run-failure-link">
                        {fail.name}
                      </a>
                    ) : (
                      <span className="run-failure-name">{fail.name}</span>
                    )}
                    {fail.occurredAt ? (
                      <span className="run-failure-time">{fail.occurredAt}</span>
                    ) : null}
                  </div>
                  <p className="run-failure-msg">{fail.message}</p>
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Run history on shared time scale */}
        {history.length > 0 ? (
          <div className="run-history-section">
            <div className="run-history-legend" aria-hidden="true">
              <span className="run-legend-item">
                <span className="fig-key is-plan" style={{ color: "var(--muted)" }} />
                <span>Køtid</span>
              </span>
              <span className="run-legend-item">
                <span className="fig-key" style={{ color: "var(--viz-good)" }} />
                <span>Kjøretid</span>
              </span>
            </div>

            <ul className="run-history-list" aria-label="Kjøringshistorikk">
              {visibleHistory.map((item) => (
                <RunHistoryRow
                  key={item.id}
                  item={item}
                  maxTotalMs={maxTotalMs}
                />
              ))}
            </ul>

            {hasMore ? (
              <div className="run-history-more">
                <button
                  type="button"
                  className="run-more-btn"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((prev) => !prev)}
                >
                  {expanded ? "Vis færre" : `Vis alle ${history.length}`}
                </button>
              </div>
            ) : null}
          </div>
        ) : !activeRun ? (
          <div className="doc-figure-empty" role="status">
            Ingen registrerte kjøringer ennå.
          </div>
        ) : null}
      </section>
    </FigureFrame>
  );
}
