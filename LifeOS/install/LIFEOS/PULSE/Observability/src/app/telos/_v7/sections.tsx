"use client";

// Problems · Mission · Metrics · Challenges×Strategies · Team · Budget · Recommendations · Preferences
// Cards are <div role="button"> + .telos-card; all colour lives in styles.css.

import { Fragment, useState } from "react";
import type { CSSProperties, ReactNode, MouseEvent as ReactMouseEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Goal, Project, Telos } from "./data";
import { Icons } from "./icons";
import { Marker } from "@/components/ui/chrome";

/** Render inline markdown `code` spans cleanly without raw backticks. */
export function renderInlineCode(text: string): ReactNode {
  if (!text.includes("`")) return text;
  const parts: ReactNode[] = [];
  const regex = /`([^`]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      parts.push(<Fragment key={key++}>{text.slice(last, match.index)}</Fragment>);
    }
    parts.push(
      <code key={key++} className="telos-inline-code">
        {match[1]}
      </code>,
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push(<Fragment key={key++}>{text.slice(last)}</Fragment>);
  }
  return parts;
}

interface RBtnProps {
  className?: string;
  style?: CSSProperties;
  onClick?: (e: ReactMouseEvent | ReactKeyboardEvent) => void;
  children?: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

function RBtn({ className = "", style, onClick, children, onMouseEnter, onMouseLeave }: RBtnProps) {
  const kd = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (onClick) onClick(e);
    }
  };
  return (
    <div
      role="button"
      tabIndex={0}
      className={className}
      style={style}
      onClick={onClick}
      onKeyDown={kd}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>
  );
}

interface CommonSectionProps {
  telos: Telos;
  onTrace: (id: string | null) => void;
  showIds: boolean;
  openFile?: (name: string) => void;
}

// Inline reference-pill row. Renders a label + clickable ID pills.
// Click a pill → onTrace(id) opens the trace modal so the user can navigate
// the relationship graph by following the chain. Hidden when empty.
function RefRow({ label, ids, onTrace }: { label: string; ids: readonly string[]; onTrace: (id: string | null) => void }) {
  if (ids.length === 0) return null;
  return (
    <div className="ref-row">
      <span className="ref-label">{label}:</span>
      {ids.map(refId => (
        <span key={refId} role="button" tabIndex={0} className="ref-pill mono"
          onClick={(e)=>{e.stopPropagation();onTrace(refId);}}
          onKeyDown={(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();onTrace(refId);}}}>
          {refId}
        </span>
      ))}
    </div>
  );
}

// ---------- PROBLEMS ----------
export function Problems({ telos, onTrace, showIds, openFile }: CommonSectionProps) {
  if (telos.problems.length === 0) return null;
  return (
    <section className="problems" id="sec-problems">
      <header className="band-head">
        <div>
          <h2 className="band-title">Problems</h2>
          <p className="band-sub">The systemic issues above Mission. These are why the Mission exists.</p>
        </div>
      </header>
      <div className="prob-grid">
        {telos.problems.map((p) => (
          <RBtn key={p.id} className="telos-card prob" onClick={() => openFile ? openFile("TELOS.md") : onTrace(p.id)}>
            <div className="prob-head">
              <Marker dim={p.severity === "high" ? "err" : p.severity === "med" ? "warn" : "neutral"} shape="circle" />
              {showIds && <span className="prob-id mono telos-id-label">{p.id}</span>}
              <span className="prob-title">{renderInlineCode(p.title)}</span>
            </div>
            {p.note && <p className="prob-note muted">{renderInlineCode(p.note)}</p>}
            <RefRow label="affects" ids={p.affects} onTrace={onTrace} />
          </RBtn>
        ))}
      </div>
    </section>
  );
}

// ---------- MISSION + GOALS ----------
interface MissionGoalsProps extends CommonSectionProps {
  missionId: string;
  onMission: (id: string) => void;
  onOpenGoal: (g: Goal) => void;
}

export function MissionGoals({ telos, missionId, onMission, onTrace, onOpenGoal, showIds, openFile }: MissionGoalsProps) {
  const active = telos.missions.find((m) => m.id === missionId) ?? telos.missions[0];
  if (!active && telos.goals.length === 0) return null;
  const metricMap: Record<string, Telos["metrics"][number]> = Object.fromEntries(
    telos.metrics.map((m) => [m.id, m]),
  );
  return (
    <section className="mission-goals" id="sec-mission">
      <header className="band-head">
        <div>
          <h2 className="band-title">Mission &amp; Goals</h2>
          <p className="band-sub">The chosen purpose and the outcomes in its service.</p>
        </div>
        {telos.missions.length > 1 && (
          <div className="seg">
            {telos.missions.map((m) => (
              <button
                key={m.id}
                className={m.id === (active?.id ?? missionId) ? "on" : ""}
                onClick={() => onMission(m.id)}
                type="button"
              >
                {m.horizon}
              </button>
            ))}
          </div>
        )}
      </header>

      {active && (
        <RBtn
          className="telos-card mission-card"
          onClick={() => openFile ? openFile("TELOS.md") : onTrace(active.id)}
        >
          <div className="mission-eyebrow">Mission · {active.horizon}</div>
          <h3 className="mission-title">
            {showIds && <span className="mono telos-id-label">{active.id}</span>}
            {renderInlineCode(active.title)}
          </h3>
          {active.summary && <p className="mission-summary muted">{renderInlineCode(active.summary)}</p>}
          <RefRow label="addresses" ids={active.addresses ?? []} onTrace={onTrace} />
          <div className="mission-foot muted">
            {telos.goals.length} {telos.goals.length === 1 ? "goal serves" : "goals serve"} this
          </div>
        </RBtn>
      )}

      {telos.goals.length > 0 && (
        <div className="goals-grid" id="sec-goals">
          {telos.goals.map((g) => {
            const primaryMetric = metricMap[g.metrics[0]];
            const addresses = (g as Goal & { addresses?: readonly string[] }).addresses ?? [];
            const hasKpi = !!(g.kpi && g.target);
            const hasDelta = typeof g.delta === "number" && Number.isFinite(g.delta);
            const hasProgress = g.pct > 0;
            const hasDims = g.dims.length > 0;
            const hasMetric = !!primaryMetric;
            const hasFoot = hasDims || hasMetric;
            return (
              <RBtn
                key={g.id}
                className="telos-card goal-card"
                onClick={() => (openFile ? openFile("TELOS.md") : onOpenGoal(g))}
              >
                <div className="goal-head">
                  {showIds && <span className="card-id mono telos-id-label">{g.id}</span>}
                  <h3 className="goal-title">{renderInlineCode(g.title)}</h3>
                </div>
                {g.summary && <p className="goal-summary">{renderInlineCode(g.summary)}</p>}
                {hasKpi && (
                  <div className="goal-kpi">
                    <span className="kpi-val mono">{g.kpi}</span>
                    <span className="kpi-arrow">→</span>
                    <span className="kpi-target mono">{g.target}</span>
                    {hasDelta && (
                      <span className="kpi-delta mono">
                        {g.delta > 0 ? "+" : ""}
                        {g.delta}
                      </span>
                    )}
                  </div>
                )}
                {hasProgress && (
                  <div className="progress-bar">
                    <div className="progress-fill" style={{ width: g.pct + "%" }} />
                  </div>
                )}
                {hasFoot && (
                  <div className="goal-foot">
                    {hasDims && (
                      <div className="goal-dims">
                        {g.dims.map((d) => (
                          <span key={d} className={"pill pill-" + d}>
                            {d}
                          </span>
                        ))}
                      </div>
                    )}
                    {hasMetric && (
                      <span
                        role="button"
                        tabIndex={0}
                        className="metric-chip"
                        onClick={(e) => {
                          e.stopPropagation();
                          onTrace(primaryMetric.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            onTrace(primaryMetric.id);
                          }
                        }}
                      >
                        {primaryMetric.label}
                      </span>
                    )}
                  </div>
                )}
                {addresses.length > 0 && (
                  <div className="goal-refs">
                    {addresses.map((refId) => (
                      <span
                        key={refId}
                        role="button"
                        tabIndex={0}
                        className="ref-pill mono"
                        onClick={(e) => {
                          e.stopPropagation();
                          onTrace(refId);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            onTrace(refId);
                          }
                        }}
                      >
                        {refId}
                      </span>
                    ))}
                  </div>
                )}
              </RBtn>
            );
          })}
        </div>
      )}
    </section>
  );
}

// ---------- METRICS ----------
interface MetricSparkProps {
  pts: readonly number[];
  color: string;
}

function MetricSpark({ pts, color }: MetricSparkProps) {
  if (!pts || pts.length === 0) return null;
  const W = 100;
  const H = 24;
  const max = Math.max(...pts);
  const min = Math.min(...pts);
  const d = pts
    .map((v, i) => `${(i / (pts.length - 1)) * W},${H - ((v - min) / Math.max(0.001, max - min)) * H}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="mspark" preserveAspectRatio="none">
      <polyline fill="none" stroke={color} strokeWidth="1.5" points={d} />
    </svg>
  );
}

export function Metrics({ telos, onTrace, showIds, openFile }: CommonSectionProps) {
  return (
    <section className="metrics" id="sec-metrics">
      <header className="band-head">
        <div>
          <h2 className="band-title">Metrics</h2>
          <p className="band-sub">First-class measurements. Each links up to a Goal, down to the Work producing it.</p>
        </div>
      </header>
      {telos.metrics.length === 0 && (
        <p className="muted">No live metrics yet — the app monitor, services, and work registry feed this section.</p>
      )}
      <div className="metric-grid">
        {telos.metrics.map((m) => (
          <RBtn key={m.id} className="telos-card metric" onClick={() => openFile ? openFile("TELOS.md") : onTrace(m.id)}>
            <div className="metric-top">
              {showIds && <span className="mono metric-id telos-id-label">{m.id}</span>}
              <span className="metric-label muted">{m.label}</span>
            </div>
            <div className="metric-row">
              <span className="metric-val mono">
                {m.value}<span className="metric-unit muted">{m.unit}</span>
              </span>
              <span className={"metric-trend " + (m.trend > 0 ? "up" : m.trend < 0 ? "down" : "flat")}>
                {m.trend > 0 ? "↗" : m.trend < 0 ? "↘" : "·"} {Math.abs(m.trend)}
              </span>
            </div>
            <MetricSpark pts={m.spark} color={`var(${m.color}, var(--accent-blue))`} />
            {m.feeds.length > 0 && (
              <div className="metric-foot muted">
                feeds {m.feeds.join(", ")}
              </div>
            )}
          </RBtn>
        ))}
      </div>
    </section>
  );
}

// ---------- CHALLENGES × STRATEGIES (2-col) ----------
type CSMode = "columns" | "graph";

interface ChallengeStrategyProps extends CommonSectionProps {
  onOpenGoal: (g: Goal) => void;
}

export function ChallengeStrategy({ telos, onTrace, showIds, openFile }: ChallengeStrategyProps) {
  const [mode, setMode] = useState<CSMode>("columns");
  const [hover, setHover] = useState<string | null>(null);
  const rel: Set<string> = hover
    ? (() => {
        const out = new Set<string>([hover]);
        const c = telos.challenges.find((x) => x.id === hover);
        const s = telos.strategies.find((x) => x.id === hover);
        if (c) telos.strategies.forEach((ss) => ss.overcomes.includes(c.id) && out.add(ss.id));
        if (s) s.overcomes.forEach((id) => out.add(id));
        return out;
      })()
    : new Set<string>();

  return (
    <section className="cs" id="sec-challenges">
      <header className="band-head">
        <div>
          <h2 className="band-title">Challenges &amp; Strategies</h2>
          <p className="band-sub">Personal blockers on the left; the plays answering them on the right. Hover to trace.</p>
        </div>
        <div className="seg">
          <button className={mode === "columns" ? "on" : ""} onClick={() => setMode("columns")} type="button">Columns</button>
          <button className={mode === "graph" ? "on" : ""} onClick={() => setMode("graph")} type="button">Graph</button>
        </div>
      </header>

      {mode === "columns" ? (
        <div className="cs-cols">
          <div className="col">
            <div className="col-head"><span>Challenges</span><span className="col-head-note">what&rsquo;s in the way</span></div>
            <div className="col-body">
              {telos.challenges.map((c) => {
                const faded = hover !== null && !rel.has(c.id);
                return (
                  <RBtn
                    key={c.id}
                    className={"cs-row challenge" + (faded ? " faded" : "") + (rel.has(c.id) ? " active" : "")}
                    onMouseEnter={() => setHover(c.id)}
                    onMouseLeave={() => setHover(null)}
                    onClick={() => openFile ? openFile("TELOS.md") : onTrace(c.id)}
                  >
                    <div className="card-row">
                      {showIds && <span className="card-id mono telos-id-label">{c.id}</span>}
                      <div className="card-title">{renderInlineCode(c.title)}</div>
                    </div>
                    {c.note && <div className="card-note muted">{renderInlineCode(c.note)}</div>}
                    <RefRow label="blocks" ids={c.blocks} onTrace={onTrace} />
                  </RBtn>
                );
              })}
            </div>
          </div>
          <div className="col" id="sec-strategies">
            <div className="col-head"><span>Strategies</span><span className="col-head-note">how we&rsquo;re answering</span></div>
            <div className="col-body">
              {telos.strategies.map((s) => {
                const faded = hover !== null && !rel.has(s.id);
                const parts = s.title.split("—").map((x) => x?.trim());
                const head = parts[0] ?? s.title;
                const rule = parts[1];
                return (
                  <RBtn
                    key={s.id}
                    className={"cs-row strategy" + (faded ? " faded" : "") + (rel.has(s.id) ? " active" : "") + (s.active ? " current" : "")}
                    onMouseEnter={() => setHover(s.id)}
                    onMouseLeave={() => setHover(null)}
                    onClick={() => openFile ? openFile("TELOS.md") : onTrace(s.id)}
                  >
                    <div className="card-row">
                      {showIds && <span className="card-id mono telos-id-label">{s.id}</span>}
                      <div className="card-title">{renderInlineCode(head)}</div>
                      {s.active && <span className="badge-now">doing this</span>}
                    </div>
                    {(s.summary || rule) && <div className="card-rule muted">{renderInlineCode(s.summary || rule)}</div>}
                    <RefRow label="overcomes" ids={s.overcomes} onTrace={onTrace} />
                    <RefRow label="implements" ids={s.implements} onTrace={onTrace} />
                  </RBtn>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="cs-graph">
          <svg viewBox="0 0 1000 520" className="force-svg" preserveAspectRatio="xMidYMid meet">
            {telos.challenges.map((c, i) => {
              const y = 60 + i * (420 / Math.max(1, telos.challenges.length - 1));
              const active = hover === null || rel.has(c.id);
              return (
                <g
                  key={c.id}
                  opacity={active ? 1 : 0.25}
                  onMouseEnter={() => setHover(c.id)}
                  onMouseLeave={() => setHover(null)}
                  style={{ cursor: "pointer" }}
                >
                  <rect x="40" y={y - 16} width="300" height="32" rx="2" fill="var(--ground)" stroke="var(--line-3)" />
                  <text x="55" y={y + 4} fill="var(--ink-1)" fontSize="12" fontFamily="var(--font-sans)">{c.title}</text>
                </g>
              );
            })}
            {telos.strategies.map((s, i) => {
              const y = 40 + i * (450 / Math.max(1, telos.strategies.length - 1));
              const active = hover === null || rel.has(s.id);
              return (
                <g
                  key={s.id}
                  opacity={active ? 1 : 0.25}
                  onMouseEnter={() => setHover(s.id)}
                  onMouseLeave={() => setHover(null)}
                  style={{ cursor: "pointer" }}
                >
                  <rect x="660" y={y - 16} width="300" height="32" rx="2" fill="var(--ground)" stroke="var(--line-3)" />
                  <text x="675" y={y + 4} fill="var(--ink-1)" fontSize="12" fontFamily="var(--font-sans)">{s.title.split("—")[0].trim()}</text>
                </g>
              );
            })}
            {telos.strategies.flatMap((s, i) => {
              const sy = 40 + i * (450 / Math.max(1, telos.strategies.length - 1));
              return s.overcomes.map((cid) => {
                const ci = telos.challenges.findIndex((c) => c.id === cid);
                const cy = 60 + ci * (420 / Math.max(1, telos.challenges.length - 1));
                const active = hover === null || (rel.has(s.id) && rel.has(cid));
                return (
                  <path
                    key={s.id + cid}
                    d={`M 340 ${cy} C 500 ${cy}, 500 ${sy}, 660 ${sy}`}
                    fill="none"
                    stroke="var(--accent-blue)"
                    strokeOpacity={active ? 0.55 : 0.12}
                    strokeWidth={active ? 1.4 : 0.7}
                  />
                );
              });
            })}
          </svg>
        </div>
      )}
    </section>
  );
}

// ---------- TEAM ----------
export function Team({ telos, onTrace, showIds, openFile }: CommonSectionProps) {
  return (
    <section className="team-sec" id="sec-team">
      <header className="band-head">
        <div>
          <h2 className="band-title">Team</h2>
          <p className="band-sub">Humans and agents doing the Work.</p>
        </div>
      </header>
      {telos.team.length === 0 && (
        <p className="muted">No team data yet — parsed from the principal, DA, and fleet identity files.</p>
      )}
      <div className="team-grid">
        {telos.team.map((t) => {
          const ownedProjects = t.owns
            .map((pid) => telos.projects.find((x) => x.id === pid))
            .filter((p): p is Project => Boolean(p));
          return (
            <RBtn key={t.id} className={"telos-card team-" + t.kind} onClick={() => openFile ? openFile("TELOS.md") : onTrace(t.id)}>
              <div className="team-top">
                <div className="avatar team-avatar">{t.avatar}</div>
                <div className="team-head">
                  <div className="team-name">
                    {showIds && <span className="mono telos-id-label">{t.id}</span>}
                    <span>{renderInlineCode(t.name)}</span>
                    <span className="team-kind">{t.kind}</span>
                  </div>
                  <div className="team-role muted">{renderInlineCode(t.role)}</div>
                </div>
              </div>
              {t.note && <p className="team-note muted">{renderInlineCode(t.note)}</p>}
              {ownedProjects.length > 0 && (
                <div className="team-owns">
                  <span className="owns-label muted">owns</span>
                  {ownedProjects.map((p) => (
                    <span
                      key={p.id}
                      role="button"
                      tabIndex={0}
                      className="owns-chip"
                      onClick={(e) => { e.stopPropagation(); onTrace(p.id); }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          e.stopPropagation();
                          onTrace(p.id);
                        }
                      }}
                    >
                      {p.title}
                    </span>
                  ))}
                </div>
              )}
            </RBtn>
          );
        })}
      </div>
    </section>
  );
}

// ---------- BUDGET ----------
export function Budget({ telos, onTrace, showIds, openFile }: CommonSectionProps) {
  // No backing parser yet (public issue 1532, @waveman2020-sudo): until the API
  // populates budget, render nothing — SectionNav's DOM filter then drops the tab
  // too, so users never see a permanently-empty section.
  if (telos.budget.length === 0) return null;
  const groups = {
    money:     telos.budget.filter((b) => b.kind === "money"),
    time:      telos.budget.filter((b) => b.kind === "time"),
    attention: telos.budget.filter((b) => b.kind === "attention"),
  };
  return (
    <section className="budget" id="sec-budget">
      <header className="band-head">
        <div>
          <h2 className="band-title">Budget</h2>
          <p className="band-sub">What&rsquo;s being spent, and on what. Money, time, attention.</p>
        </div>
      </header>
      <div className="budget-cols">
        {Object.entries(groups).map(([kind, rows]) => (
          <div key={kind} className="budget-col">
            <div className="budget-kind">{kind}</div>
            {rows.map((b) => (
              <RBtn
                key={b.id}
                className="telos-card budget-row"
                onClick={() => openFile ? openFile("TELOS.md") : onTrace(b.id)}
              >
                <div className="budget-head-row">
                  {showIds && <span className="mono card-id telos-id-label">{b.id}</span>}
                  {b.warn && <Marker dim="err" />}
                  <span className="budget-label">{b.label}</span>
                  <span className="budget-val mono">
                    {b.value}<span className="budget-of muted">/{b.of}</span>
                  </span>
                </div>
                <div className="progress-bar">
                  <div className="progress-fill" style={{ width: Math.min(100, b.pct) + "%" }} />
                </div>
                <div className="budget-note muted">
                  <span>{b.note}</span>
                  {b.funds.length > 0 && (
                    <span className="budget-funds">funds {b.funds.length} item{b.funds.length === 1 ? "" : "s"}</span>
                  )}
                </div>
              </RBtn>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------- RECOMMENDATIONS ----------
export function Recommendations({ telos, onTrace, openFile }: CommonSectionProps) {
  // No backing parser yet (public issue 1532) — hide until the API populates it.
  if (telos.recommendations.length === 0) return null;
  return (
    <section className="recs">
      <header className="band-head">
        <div>
          <h2 className="band-title">Recommendations</h2>
          <p className="band-sub">The next two or three moves, with the trace that makes the case.</p>
        </div>
      </header>
      <div className="recs-list">
        {telos.recommendations.map((r, i) => (
          <div
            key={r.id}
            role={openFile ? "button" : undefined}
            tabIndex={openFile ? 0 : undefined}
            className="telos-card rec"
            onClick={openFile ? () => openFile("TELOS.md") : undefined}
            onKeyDown={openFile ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openFile("TELOS.md");
              }
            } : undefined}
          >
            <div className="rec-n mono muted">{String(i + 1).padStart(2, "0")}</div>
            <div className="rec-body">
              <div className="rec-action">{r.action}</div>
              <div className="rec-because muted"><span className="rec-label">because</span> {r.because}</div>
              <div className="rec-trace">
                <span className="rec-label muted">traces</span>
                {r.upstream.map((id) => (
                  <span
                    key={id}
                    role="button"
                    tabIndex={0}
                    className="rec-chip mono"
                    onClick={() => onTrace(id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onTrace(id);
                      }
                    }}
                  >
                    {id}
                  </span>
                ))}
              </div>
            </div>
            <div className="rec-meta muted">
              <div><span className="rec-label">effort</span> {r.effort}</div>
              <div><span className="rec-label">impact</span> <span className="rec-impact">{r.impact}</span></div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------- PREFERENCES ----------
interface PreferencesProps {
  telos: Telos;
  openFile?: (name: string) => void;
}

interface PrefListArgs {
  label: string;
  items: readonly string[];
  tone?: string;
  file?: string;
}

export function Preferences({ telos, openFile }: PreferencesProps) {
  const [open, setOpen] = useState<boolean>(false);
  const p = telos.preferences;
  const list = ({ label, items, tone, file }: PrefListArgs) => {
    const clickable = openFile && file;
    return (
      <div
        className="pref-col"
        key={label}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? (e) => { e.stopPropagation(); openFile(file); } : undefined}
        onKeyDown={clickable ? (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            openFile(file);
          }
        } : undefined}
        style={clickable ? { cursor: "pointer" } : undefined}
      >
        <div className="pref-label muted">{label}</div>
        <div className="pref-items">
          {items.map((x, i) => (
            <span key={i} className={"pref-item " + (tone || "")}>{x}</span>
          ))}
        </div>
      </div>
    );
  };
  return (
    <section className={"telos-card prefs" + (open ? " open" : "")}>
      <div
        role="button"
        tabIndex={0}
        className="prefs-toggle"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((o) => !o);
          }
        }}
      >
        <span className="prefs-title">Preference context</span>
        <span className="prefs-sub muted">The signals that aren&rsquo;t primitives but color every decision.</span>
        <Icons.Chev
          size={14}
          style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 200ms", marginLeft: "auto", color: "var(--ink-3)" }}
        />
      </div>
      {open && (
        <div className="prefs-body">
          {list({ label: "Books", items: p.books, file: "BOOKS.md" })}
          {list({ label: "Films", items: p.films, file: "MOVIES.md" })}
          {list({ label: "Anime", items: p.anime, file: "MOVIES.md" })}
          {list({ label: "Characters", items: p.characters, file: "AUTHORS.md" })}
          {list({ label: "Aphorisms", items: p.aphorisms, tone: "aph", file: "WISDOM.md" })}
          {list({ label: "Hobbies", items: p.hobbies, file: "IDEAS.md" })}
          {list({ label: "Literature", items: p.literature, file: "AUTHORS.md" })}
        </div>
      )}
    </section>
  );
}
