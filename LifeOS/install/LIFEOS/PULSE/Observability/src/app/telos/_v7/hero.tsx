"use client";

import { useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import type { Dimension, Telos } from "./data";
import type { TweakVals } from "./tweaks";
import { DimensionBars } from "./dimension-bars";
import { summarizeTelos } from "./summary";
import { StillnessKit, hasStillnessKitContent } from "./stillness-kit";
import { renderInlineCode } from "./sections";
import {
  StatTile,
  TechDetailsModal,
  type Dim,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface HeroProps {
  telos: Telos;
  tone: TweakVals["narrativeTone"];
  showIds: boolean;
  onTrace: (id: string | null) => void;
  openFile?: (name: string) => void;
  isPersonalized?: boolean;
}

function dimensionStats(dimensions: readonly Dimension[]) {
  if (dimensions.length === 0) {
    return {
      avg: null as number | null,
      idealAvg: null as number | null,
      closest: null as Dimension | null,
      furthest: null as Dimension | null,
    };
  }
  const avg = Math.round(dimensions.reduce((a, d) => a + d.cur, 0) / dimensions.length);
  const idealAvg = Math.round(dimensions.reduce((a, d) => a + d.ideal, 0) / dimensions.length);
  const sortedByGap = [...dimensions].sort((a, b) => (a.ideal - a.cur) - (b.ideal - b.cur));
  return {
    avg,
    idealAvg,
    closest: sortedByGap[0] ?? null,
    furthest: sortedByGap[sortedByGap.length - 1] ?? null,
  };
}

export function Hero({ telos, onTrace, openFile, isPersonalized }: HeroProps) {
  const [briefingOpen, setBriefingOpen] = useState(false);

  const { projects, dimensions, idealState, workNarrative } = telos;
  const green = projects.filter((p) => p.status === "green").length;
  const amber = projects.filter((p) => p.status === "amber").length;
  const red = projects.filter((p) => p.status === "red").length;
  const wip = projects.reduce((a, p) => a + p.work.length, 0);

  // 1. Ideal State KPI
  const dimStats = dimensionStats(dimensions);
  const idealDim: Dim =
    dimStats.avg === null
      ? "neutral"
      : dimStats.avg >= 75
        ? "ok"
        : dimStats.avg >= 50
          ? "blue"
          : "warn";
  const idealSub = (() => {
    if (!dimStats.closest) return "No dimensions populated yet";
    if (!dimStats.furthest || dimStats.closest.id === dimStats.furthest.id) {
      return `${dimStats.closest.label}: ${Math.round(dimStats.closest.cur)}% of ${Math.round(dimStats.closest.ideal)}%`;
    }
    return `Top: ${dimStats.closest.label} ${Math.round(dimStats.closest.cur)}% · Gap: ${dimStats.furthest.label} ${Math.round(dimStats.furthest.cur)}%`;
  })();

  // 2. Work Queue KPI
  const workKpi = (() => {
    if (workNarrative) {
      const { inProgress, ready, inbox, done } = workNarrative;
      const value = inProgress > 0 ? inProgress : ready;
      const unit = inProgress > 0 ? "active" : "ready";
      const dim: Dim = inProgress > 0 ? "ok" : ready > 0 ? "blue" : "neutral";
      const parts = [`${inProgress} active`, `${ready} queued`];
      if (inbox > 0) parts.push(`${inbox} inbox`);
      else if (done > 0) parts.push(`${done} done`);
      return { value, unit, dim, sub: parts.join(" · ") };
    }
    const dim: Dim = red > 0 ? "err" : amber > 0 ? "warn" : wip > 0 ? "ok" : "neutral";
    const parts = [`${green} moving`, `${amber} attention`];
    if (red > 0) parts.push(`${red} stuck`);
    return {
      value: wip,
      unit: "in flight",
      dim,
      sub: projects.length > 0 ? parts.join(" · ") : "No projects active",
    };
  })();

  // 3. Goals & Alignment KPI
  const implementedGoalIds = new Set(telos.strategies.flatMap((s) => s.implements));
  const driftCount = telos.goals.filter((g) => !implementedGoalIds.has(g.id)).length;
  const goalsDim: Dim =
    telos.goals.length === 0
      ? "neutral"
      : driftCount === 0
        ? "ok"
        : driftCount >= 3
          ? "warn"
          : "blue";
  const goalsSub =
    telos.goals.length === 0
      ? "No goals defined"
      : driftCount > 0
        ? `${driftCount} without strategy`
        : "All linked to strategies";

  // 4. Strategy Stack KPI
  const stackDim: Dim = telos.missions.length > 0 ? "blue" : "neutral";
  const stackSub = `${telos.problems.length} ${telos.problems.length === 1 ? "problem" : "problems"} · ${telos.strategies.length} ${telos.strategies.length === 1 ? "strategy" : "strategies"}`;

  // Structural briefing (shown on demand inside TechDetailsModal, never as giant hero prose)
  const summary = summarizeTelos(telos, isPersonalized === true);
  const hasSynthesis = Boolean(
    (telos.synthesisSegments && telos.synthesisSegments.length > 0) ||
      telos.synthesisParagraph,
  );
  const hasBriefing = Boolean(summary || hasSynthesis || workNarrative?.summary);

  const briefingSections: TechDetailSection[] = [];
  if (summary?.position) briefingSections.push({ heading: "Position", body: summary.position });
  if (summary?.traction) briefingSections.push({ heading: "Traction", body: summary.traction });
  if (summary?.pinch) briefingSections.push({ heading: "Pinch points", body: summary.pinch });
  if (summary?.drift) briefingSections.push({ heading: "Drift risk", body: summary.drift });
  if (summary?.recommendations) {
    briefingSections.push({ heading: "Recommended moves", body: summary.recommendations });
  }
  if (workNarrative?.summary) {
    briefingSections.push({ heading: "Work registry", body: workNarrative.summary });
  }

  const briefingSummaryNode: ReactNode = (() => {
    if (telos.synthesisSegments && telos.synthesisSegments.length > 0) {
      return (
        <p className="hero-briefing-synthesis">
          {telos.synthesisSegments.map((seg, i) => {
            if (seg.kind === "text") return <span key={i}>{seg.text}</span>;
            const cls = `synth-tok synth-tok-${seg.kind}`;
            if (seg.id) {
              const open = () => {
                setBriefingOpen(false);
                onTrace(seg.id!);
              };
              return (
                <span
                  key={i}
                  role="button"
                  tabIndex={0}
                  className={cls}
                  onClick={open}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      open();
                    }
                  }}
                  title={`${seg.kind.toUpperCase()} — ${seg.id}`}
                >
                  {seg.text}
                </span>
              );
            }
            return (
              <span key={i} className={cls}>
                {seg.text}
              </span>
            );
          })}
        </p>
      );
    }
    if (telos.synthesisParagraph) return telos.synthesisParagraph;
    if (summary?.headline) return summary.headline;
    return undefined;
  })();

  const showStillness = hasStillnessKitContent(telos);
  const hasNarratives = Boolean(telos.currentStateNarrative && telos.idealStateNarrative);
  const showStateCards = Boolean(
    (telos.currentStateBullets && telos.currentStateBullets.length > 0) ||
      (telos.idealStateBullets && telos.idealStateBullets.length > 0) ||
      hasNarratives,
  );

  return (
    <section className="hero" id="sec-current">
      {/* 4-card KPI Strip */}
      <div className="hero-kpi-strip">
        <StatTile
          label="Ideal State"
          value={dimStats.avg !== null ? `${dimStats.avg}%` : "—"}
          unit={
            dimStats.idealAvg !== null && dimStats.idealAvg !== 100
              ? `of ${dimStats.idealAvg}%`
              : dimStats.avg !== null
                ? "avg"
                : undefined
          }
          dim={idealDim}
          sub={idealSub}
          tip="Composite Ideal State score averaged across all life dimensions in LIFEOS/USER/TELOS/IDEAL_STATE/, comparing current scores against targets."
        />
        <StatTile
          label="Work Queue"
          value={workKpi.value}
          unit={workKpi.unit}
          dim={workKpi.dim}
          sub={workKpi.sub}
          tip="Live counts from the Work registry showing active threads currently in motion versus queued work items ready to start."
        />
        <StatTile
          label="Goals & Alignment"
          value={telos.goals.length}
          unit={telos.goals.length === 1 ? "goal" : "goals"}
          dim={goalsDim}
          sub={goalsSub}
          tip="Tracks how many goals have an implementing strategy linked. Goals without a strategy carry drift risk."
        />
        <StatTile
          label="Strategy Stack"
          value={telos.missions.length}
          unit={telos.missions.length === 1 ? "mission" : "missions"}
          dim={stackDim}
          sub={stackSub}
          tip="Top-down alignment chain: systemic problems define your mission, which sets goals executed through strategies and projects."
        />
      </div>

      {/* Compact Next Action + On-demand Briefing bar */}
      {(telos.recommendedNextAction || hasBriefing) && (
        <div className="hero-briefing-bar">
          {telos.recommendedNextAction ? (
            <div className="hero-briefing-next">
              <span className="hero-next-tag">Next</span>
              <span className="hero-briefing-text">
                {renderInlineCode(telos.recommendedNextAction)}
              </span>
            </div>
          ) : (
            <div className="hero-briefing-next">
              <span className="hero-next-tag">Status</span>
              <span className="hero-briefing-text">
                {workNarrative?.summary ?? summary?.position ?? "TELOS graph synced."}
              </span>
            </div>
          )}
          {hasBriefing && (
            <button
              type="button"
              className="telos-btn hero-briefing-btn"
              onClick={() => setBriefingOpen(true)}
              aria-haspopup="dialog"
            >
              <Info className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
              <span>Briefing</span>
            </button>
          )}
        </div>
      )}

      {/* Life Dimensions + optional StillnessKit */}
      <div
        className={showStillness ? "hero-dims-row has-stillness" : "hero-dims-row"}
        id={!showStateCards ? "sec-ideal" : undefined}
      >
        <DimensionBars
          dimensions={dimensions}
          horizon={idealState.horizon || undefined}
          note={idealState.note || undefined}
          onDimClick={(id) => (openFile ? openFile("TELOS.md") : onTrace(id))}
        />
        {showStillness && <StillnessKit telos={telos} />}
      </div>

      {/* Compact 2-column Current State vs Ideal State summary cards */}
      {showStateCards && (
        <div className="hero-state-cards">
          <div className="hero-state-card hero-state-card-current">
            <div className="hero-state-card-label">Current State</div>
            {telos.currentStateBullets && telos.currentStateBullets.length > 0 ? (
              <ul className="hero-state-card-list">
                {telos.currentStateBullets.map((b) => (
                  <li key={b.label}>
                    <span className="hero-state-card-key">{b.label}</span>
                    <span className="hero-state-card-val">{renderInlineCode(b.value)}</span>
                  </li>
                ))}
              </ul>
            ) : telos.currentStateNarrative ? (
              <p className="hero-state-card-body">{renderInlineCode(telos.currentStateNarrative)}</p>
            ) : null}
          </div>
          <div className="hero-state-card hero-state-card-ideal" id="sec-ideal">
            <div className="hero-state-card-label">Ideal State</div>
            {telos.idealStateBullets && telos.idealStateBullets.length > 0 ? (
              <ul className="hero-state-card-list">
                {telos.idealStateBullets.map((b) => (
                  <li key={b.label}>
                    <span className="hero-state-card-key">{b.label}</span>
                    <span className="hero-state-card-val">{renderInlineCode(b.value)}</span>
                  </li>
                ))}
              </ul>
            ) : telos.idealStateNarrative ? (
              <p className="hero-state-card-body">{renderInlineCode(telos.idealStateNarrative)}</p>
            ) : null}
          </div>
        </div>
      )}

      {hasBriefing && (
        <TechDetailsModal
          open={briefingOpen}
          onClose={() => setBriefingOpen(false)}
          title="TELOS Briefing"
          eyebrow="Generated synthesis"
          summary={briefingSummaryNode}
          sections={briefingSections}
        />
      )}
    </section>
  );
}
