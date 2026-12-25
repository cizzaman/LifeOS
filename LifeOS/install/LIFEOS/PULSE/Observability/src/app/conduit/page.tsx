"use client";

import { useEffect, useState } from "react";
import { GitCommit, Cpu, MonitorSmartphone, Github } from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Marker,
  ColumnTip,
  InfoTip,
  type TechDetailSection,
} from "@/components/ui/chrome";

/**
 * Conduit tab — LifeOS's sensory layer. This component holds ZERO data; it fetches
 * everything live from /api/conduit/* (which reads USER/CONDUIT) and renders it.
 * Data/code separated by construction. The content-type read comes from a CACHED
 * hourly insight file — this component NEVER calls a model on load.
 */

interface Block { label: string; kind: "creation" | "consumption" | "neutral"; minutes: number }
interface DailyRecord {
  date: string;
  conduitVersion: string;
  totalMinutes: number;
  creationMinutes: number;
  consumptionMinutes: number;
  neutralMinutes: number;
  blocks: Block[];
  commits: number;
  sessions: number;
}
interface SourceStatus {
  id: string; label: string; captures: string; eventType: string;
  enabled: boolean; pollIntervalSec: number; eventsToday: number; lastEventTs: string | null;
}
interface SourcesReport { pollIntervalSec: number; date: string; sources: SourceStatus[] }
interface ContentType { label: string; share: number; evidence: string }
interface Insight {
  available: boolean; date: string; generatedAt?: string; level?: string; model?: string;
  eventsConsidered?: number; narrative: string; contentTypes: ContentType[];
  /** True while an on-demand run is in flight server-side. public PR 1647, @elhoim */
  building?: boolean;
}

const hm = (m: number) => `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`;
const ratioPct = (r: DailyRecord) =>
  r.creationMinutes + r.consumptionMinutes > 0
    ? Math.round((r.creationMinutes / (r.creationMinutes + r.consumptionMinutes)) * 100)
    : 0;

const sourceIcon: Record<string, React.ReactNode> = {
  appFocus: <MonitorSmartphone className="w-4 h-4" strokeWidth={1.5} />,
  git: <GitCommit className="w-4 h-4" strokeWidth={1.5} />,
  claudeSession: <Cpu className="w-4 h-4" strokeWidth={1.5} />,
  github: <Github className="w-4 h-4" strokeWidth={1.5} />,
};

function ago(ts: string | null | undefined): string {
  if (!ts) return "—";
  const then = new Date(ts).getTime();
  if (Number.isNaN(then)) return "—";
  const s = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export default function ConduitPage() {
  const [today, setToday] = useState<DailyRecord | null>(null);
  const [recent, setRecent] = useState<DailyRecord[]>([]);
  const [sources, setSources] = useState<SourcesReport | null>(null);
  const [insight, setInsight] = useState<Insight | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Locally-known "a run is in flight". The server is the authority (it reports
  // `building` on /insight), but the button has to respond to the click before the
  // first poll comes back. public PR 1647, @elhoim
  const [building, setBuilding] = useState(false);

  useEffect(() => {
    fetch("/api/conduit/today").then((r) => r.json()).then(setToday).catch((e) => setError(String(e)));
    fetch("/api/conduit/recent?days=7").then((r) => r.json()).then((d) => Array.isArray(d) && setRecent(d)).catch(() => {});
    fetch("/api/conduit/sources").then((r) => r.json()).then(setSources).catch(() => {});
    fetch("/api/conduit/insight").then((r) => r.json()).then(setInsight).catch(() => {});
  }, []);

  // Poll while a run is in flight; stop as soon as the server says it's done.
  // The insight job is an inference call — seconds, not milliseconds — so the
  // POST returns 202 immediately and the result arrives through this poll.
  useEffect(() => {
    if (!building) return;
    let cancelled = false;
    const id = setInterval(async () => {
      try {
        const next: Insight = await (await fetch("/api/conduit/insight")).json();
        if (cancelled) return;
        setInsight(next);
        if (!next.building) setBuilding(false);
      } catch {
        /* transient — keep polling until the timeout below */
      }
    }, 3000);
    // Hard stop so a server-side crash can't leave the button spinning forever.
    const timeout = setTimeout(() => setBuilding(false), 180_000);
    return () => { cancelled = true; clearInterval(id); clearTimeout(timeout); };
  }, [building]);

  async function runInsight() {
    setBuilding(true);
    try {
      await fetch("/api/conduit/insight/build", { method: "POST" });
    } catch (e) {
      setBuilding(false);
      setError(String(e));
    }
  }

  const pollSec = sources?.pollIntervalSec;
  const conduitTechSections: TechDetailSection[] = [
    {
      heading: "Local-first storage",
      body: "All raw events, daily rollups, and hourly insight caches live on disk under USER/CONDUIT. Nothing leaves this machine.",
      mono: "USER/CONDUIT/",
    },
    {
      heading: "Deterministic rollups & polling",
      body: `Enabled local collectors (app focus, git commits, AI sessions, GitHub) poll${pollSec ? ` every ${pollSec}s` : " on schedule"} and roll up deterministically into creation, consumption, and neutral minutes.`,
    },
    {
      heading: "Hourly content read",
      body: "An hourly cached inference pass reads recent activity and summarizes themes. Clicking Run now posts to /api/conduit/insight/build and polls until complete.",
      mono: "bun ~/.claude/LIFEOS/PULSE/Conduit/BuildInsight.ts",
    },
  ];

  return (
    <PageShell className="max-w-[1100px]">
      <PageHeader
        art="conduit"
        title="Conduit"
        subtitle="Local activity capture and daily focus breakdown."
        help="Tracks how your time splits between creation and consumption across local apps, git commits, and sessions. All data stays on this machine."
        techTitle="Conduit — Local Sensory Layer"
        techEyebrow="Activity Capture"
        techSections={conduitTechSections}
      />

      {error && (
        <div className="flex items-center gap-2 text-ink-2 text-sm">
          <Marker dim="err" /> Couldn&apos;t reach Conduit API: {error}
        </div>
      )}
      {!today && !error && <div className="text-ink-3 text-sm">Loading…</div>}

      {today && (
        <>
          {/* Headline stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatTile
              label="Creation ratio"
              value={`${ratioPct(today)}%`}
              tip="Share of active time spent in creation versus consumption apps today."
            />
            <StatTile
              label="Tracked today"
              value={hm(today.totalMinutes)}
              tip="Total active minutes captured across all enabled local collectors today."
            />
            <StatTile
              label="LifeOS sessions"
              value={String(today.sessions)}
              tip="Number of recorded AI coding and assistant sessions today."
            />
            <StatTile
              label="Commits"
              value={String(today.commits)}
              tip="Git commits captured locally across tracked repositories today."
            />
          </div>

          {/* What's flowing in — the hourly content-type read */}
          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-1.5">
                  <span>What&apos;s flowing in</span>
                  <InfoTip
                    size="sm"
                    title="Hourly content read"
                    text="Cached hourly summary of the themes dominating your local activity today. Click Run now to refresh on demand."
                  />
                </span>
              }
              actions={
                <span className="flex flex-wrap items-center gap-3">
                  <span className="text-[12px] text-ink-3 mono">
                    {insight?.available
                      ? `hourly read · ${insight.level ?? "low"} · updated ${ago(insight.generatedAt)}`
                      : "hourly read"}
                  </span>
                  <button
                    type="button"
                    onClick={runInsight}
                    disabled={building}
                    className="text-[12px] mono px-2.5 py-1 rounded-[10px] border border-line-2 text-ink-2 transition-colors hover:text-ink-1 hover:border-[color:var(--primary)] disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {building ? "reading…" : "run now"}
                  </button>
                </span>
              }
            />
            {!insight && <div className="text-ink-3 text-sm">Loading…</div>}
            {insight && (
              <>
                <p className="text-ink-1 text-sm leading-relaxed mb-4">{insight.narrative}</p>
                {insight.contentTypes.length > 0 ? (
                  <div className="space-y-2.5">
                    {insight.contentTypes.map((t) => (
                      <ThemeBar key={t.label} t={t} />
                    ))}
                  </div>
                ) : (
                  !insight.available && (
                    <div className="text-xs text-ink-3">
                      The insight job runs on the hour. Use <span className="text-ink-2 mono">run now</span> above, or
                      from a shell:{" "}
                      <code className="text-ink-2 mono">bun ~/.claude/LIFEOS/PULSE/Conduit/BuildInsight.ts</code>
                    </div>
                  )
                )}
              </>
            )}
          </Panel>

          {/* Sources & cadence */}
          <Section
            title="Sources & cadence"
            header={
              <div className="hidden sm:flex items-center justify-between gap-4 px-4 py-2 label-caps text-ink-3">
                <ColumnTip label="Source" tip="Local collector stream and what activity signals it captures." />
                <div className="flex items-center gap-4 shrink-0 text-right">
                  <ColumnTip label="Cadence" align="right" tip="How often this collector polls for new events." />
                  <span className="w-20 inline-flex justify-end"><ColumnTip label="Today" align="right" tip="Events recorded from this source since midnight." /></span>
                  <span className="w-16 inline-flex justify-end"><ColumnTip label="Last" align="right" tip="Time elapsed since the most recent event." /></span>
                </div>
              </div>
            }
          >
            {!sources && <Row left="—" right="loading…" />}
            {sources?.sources.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 text-sm">
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="text-ink-3">{sourceIcon[s.id]}</span>
                  <span className="min-w-0">
                    <span className="text-ink-1 flex items-center gap-2">
                      {s.label}
                      <span className="inline-flex items-center gap-1.5 mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                        <Marker dim={s.enabled ? "ok" : "neutral"} />
                        {s.enabled ? "on" : "off"}
                      </span>
                    </span>
                    <span className="block text-xs text-ink-3 break-words">{s.captures}</span>
                  </span>
                </span>
                <span className="flex items-center gap-4 shrink-0 text-right">
                  <span className="text-ink-3 text-xs">every {s.pollIntervalSec}s</span>
                  <span className="text-ink-2 mono w-20">{s.eventsToday} today</span>
                  <span className="text-ink-3 mono text-xs w-16">{ago(s.lastEventTs)}</span>
                </span>
              </div>
            ))}
          </Section>

          {/* Creation vs consumption bar */}
          <div>
            <div className="flex flex-wrap justify-between text-xs mb-2 gap-2">
              <span className="flex items-center gap-2 whitespace-nowrap text-ink-2">
                <Marker dim="blue" colored /> Creation <span className="mono text-ink-1">{hm(today.creationMinutes)}</span>
              </span>
              <span className="flex items-center gap-2 whitespace-nowrap text-ink-2">
                <Marker /> Consumption <span className="mono text-ink-1">{hm(today.consumptionMinutes)}</span>
              </span>
            </div>
            <div className="progress-bar">
              <div className="progress-bar-fill" style={{ width: `${ratioPct(today)}%` }} />
            </div>
          </div>

          {/* Where the time went */}
          <Section
            title="Where the time went (today)"
            header={
              <div className="flex items-center justify-between gap-3 px-4 py-2 label-caps text-ink-3">
                <ColumnTip label="Activity block" tip="App or activity category grouped from local focus events." />
                <ColumnTip label="Kind & time" align="right" tip="Whether the block counts as creation, consumption, or neutral, plus total duration today." />
              </div>
            }
          >
            {today.blocks.length === 0 && <Row left="—" right="no app-focus events yet" />}
            {today.blocks.map((b) => (
              <Row key={b.label} left={b.label} right={hm(b.minutes)} note={b.kind} />
            ))}
          </Section>

          {/* Recent days */}
          {recent.length > 0 && (
            <Section
              title="Recent days"
              header={
                <div className="flex items-center justify-between gap-3 px-4 py-2 label-caps text-ink-3">
                  <ColumnTip label="Date" tip="Calendar day of the rolled-up activity record." />
                  <ColumnTip label="Summary" align="right" tip="Total tracked time, creation share, and LifeOS session count." />
                </div>
              }
            >
              {recent.map((r) => (
                <Row key={r.date} left={r.date} right={`${hm(r.totalMinutes)} · ${ratioPct(r)}% creation · ${r.sessions} sessions`} />
              ))}
            </Section>
          )}

          <div className="text-xs text-ink-3">
            Conduit v{today.conduitVersion} · local capture
          </div>
        </>
      )}
    </PageShell>
  );
}

function ThemeBar({ t }: { t: ContentType }) {
  const pct = Math.round(t.share * 100);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-xs mb-1.5">
        <span className="text-ink-1">{t.label}</span>
        <span className="text-ink-2 mono shrink-0">{pct}%</span>
      </div>
      <div className="progress-bar">
        <div className="progress-bar-fill" style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
      {t.evidence && <div className="text-[12px] text-ink-3 mt-1.5 break-words">{t.evidence}</div>}
    </div>
  );
}

function Section({ title, header, children }: { title: string; header?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Panel className="p-0 overflow-hidden">
      <div className="px-4 pt-4 pb-2">
        <PanelHeader title={title} className="mb-0" />
      </div>
      <div className="divide-y divide-line-1">
        {header}
        {children}
      </div>
    </Panel>
  );
}

function Row({ left, right, note }: { left: string; right: string; note?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
      <span className="text-ink-2 min-w-0 break-words">{left}</span>
      <span className="flex items-center gap-3 shrink-0">
        {note && <span className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">{note}</span>}
        <span className="text-ink-2 mono whitespace-nowrap">{right}</span>
      </span>
    </div>
  );
}
