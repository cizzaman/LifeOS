"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { wikiPageUrl } from "@/lib/wiki-links";
import {
  ArrowRight,
  Library,
  Bookmark,
  CircleDot,
  FileText,
  Film,
  MessageCircle,
  ScrollText,
  StickyNote,
  Wrench,
  FolderGit2,
  Mail,
  ChevronRight,
  ExternalLink,
  type LucideIcon,
} from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  StatTile,
  TabBar,
  Pill,
  Marker,
  ColumnTip,
  PipelineDiagram,
  dimStyle,
  type Dim,
  type TabSpec,
  type TechDetailSection,
  type PipelineStage,
} from "@/components/ui/chrome";

/**
 * Synapse tab — the input router (capture → journal → grade → route), made visible.
 *
 * Three tabs, stream-first:
 *   STREAM (default) — unified reverse-chron feed of new content from ALL
 *     sources (ledger captures, Knowledge notes, X-bookmark issues), origin
 *     filters, 60s auto-refresh.
 *   STATS  — the live numbers: tiles, knowledge by type, ledger by source,
 *     spreadsheet paths.
 *   SYSTEM — the documentation: the five-stage loop, the input catalog, and
 *     how this page gets its numbers.
 *
 * Holds ZERO data: everything comes from /api/synapse (the Pulse synapse module),
 * which composes the ledger worker, KNOWLEDGE scan, KV bookmark count, and
 * local _X state server-side. No secrets ever reach this bundle.
 */

interface RecentCapture {
  id: string;
  source: string;
  score: number | null;
  title: string | null;
  url: string | null;
  author: string | null;
  content_kind: string;
  excerpt: string | null;
  grade_version: string | null;
  routed_actions: string[] | null;
  captured_at: string;
  status: string;
  note: { category: string; slug: string } | null;
}
interface RecentNote {
  title: string;
  category: string;
  slug: string;
  type: string;
  created: string;
}
interface RecentIssue {
  issue: number;
  url: string;
  created_at: string;
}
interface SynapseInput {
  n: number;
  name: string;
  trigger: string;
  component: string;
  status: "live" | "roadmap";
  ledger_count: number | null;
}
interface SheetPath { name: string; count: number | null; note: string }
interface SynapseData {
  generated_at: string;
  ledger: {
    total: number;
    by_source: Record<string, number>;
    by_status: Record<string, number>;
    captured: number;
    routed: number;
    recent: RecentCapture[];
  } | null;
  knowledge: {
    total: number;
    last7d: number;
    last30d: number;
    amber_promoted: number;
    by_type: Record<string, { total: number; last7d: number; last30d: number }>;
    recent: RecentNote[];
  } | null;
  bookmarks: {
    cloud_parsed: number | null;
    local_seen: number;
    issues_created: number;
    issues_skipped: number;
    recent_issues: RecentIssue[];
  };
  sheet: { paths: SheetPath[] };
  inputs: SynapseInput[];
  errors: Record<string, string> | null;
}

type TabId = "stream" | "stats" | "system";
const TABS: TabSpec<TabId>[] = [
  { id: "stream", label: "Stream" },
  { id: "stats", label: "Stats" },
  { id: "system", label: "System" },
];

type StreamKind = "capture" | "note" | "issue";
interface StreamItem {
  kind: StreamKind;
  id: string; // capture uuid, note slug, or issue url — unique key + expand anchor
  origin: string; // ledger source, "knowledge", or "x-bookmarks"
  title: string;
  href: string | null; // external link
  internal: string | null; // in-Pulse link (knowledge wiki)
  contentKind: string | null; // article|video|tweet|paper|note|tool|project|newsletter|other (captures only)
  author: string | null;
  excerpt: string | null;
  gradeVersion: string | null;
  actions: string[] | null; // routed_actions — where routing actually sent it
  status: string | null; // captured | graded | routed (captures only)
  score: number | null;
  routed: boolean;
  note: { category: string; slug: string } | null;
  ts: string;
}

const REFRESH_MS = 60_000;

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

const nf = (n: number | null | undefined) => (n === null || n === undefined ? "—" : n.toLocaleString());

function domainOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// One icon per ledger content_kind — the at-a-glance "what is this" signal.
const CONTENT_KIND_ICON: Record<string, LucideIcon> = {
  article: FileText,
  video: Film,
  tweet: MessageCircle,
  paper: ScrollText,
  note: StickyNote,
  tool: Wrench,
  project: FolderGit2,
  newsletter: Mail,
  other: CircleDot,
};

// routed_actions values → human labels. Unknown actions prettify from snake_case.
const ACTION_LABEL: Record<string, string> = {
  create_knowledge_idea_entry: "knowledge idea",
  create_knowledge_research_entry: "knowledge research",
  create_work_issue: "work issue",
  create_blog_seed: "blog seed",
  add_feed_source: "feed source",
  send_to_newsletter_sheet: "newsletter sheet",
};
function actionLabel(a: string): string {
  return ACTION_LABEL[a] ?? a.replace(/_/g, " ");
}

// Score bands: what routing considers worth acting on reads green, the middle amber, the rest muted.
function scoreDim(score: number): Dim {
  return score >= 8 ? "ok" : score >= 5 ? "warn" : "neutral";
}

/** The capture lifecycle as a 3-segment track: captured → graded → routed.
 *  Filled segments show how far the item got. */
function LifecycleTrack({ status, score }: { status: string; score: number | null }) {
  const stage = status === "routed" ? 3 : status === "graded" || score !== null ? 2 : 1;
  const segs = ["captured", "graded", "routed"];
  return (
    <span
      className="inline-flex items-center gap-[3px] shrink-0"
      title={`${segs[stage - 1]} — captured → graded → routed`}
    >
      {segs.map((label, i) => (
        <span
          key={label}
          className="w-3 h-[2px]"
          style={{ background: i < stage ? "var(--accent-blue)" : "var(--line-3)" }}
        />
      ))}
    </span>
  );
}

const SYNAPSE_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Capture contract",
    body: "Every input — browser hotkey, X bookmarks, harvest, voice, feeds, Surface, and CLI — submits into a single capture payload before any AI judgment runs.",
  },
  {
    heading: "Amber ledger (D1)",
    body: "Captures are written ahead to the append-only Cloudflare D1 amber-ledger worker before grading, so raw inputs are never lost even when routing bars change.",
    mono: "GET /stats · GET /captures (bearer-authed server-side)",
  },
  {
    heading: "Grading & routing rules",
    body: "Items are scored 0–10 against TELOS priorities. High-scoring items fan out automatically every 30 minutes to Knowledge notes, Work issues, blog seeds, feed sources, or the newsletter sheet.",
    mono: "com.lifeos.amberroute (30m) · manual: amber route",
  },
  {
    heading: "Pulse data composition",
    body: "Composed server-side by /api/synapse (60s cache) from the ledger worker, MEMORY/KNOWLEDGE frontmatter scans (created, source_amber_id), Cloudflare SEEN_BOOKMARKS KV, and local _X state.",
  },
];

// The five-stage loop, rendered as a horizontal flow with live counts.
function FlowStage({ name, desc, count }: { name: string; desc: string; count?: string }) {
  return (
    <div className="flex-1 min-w-[150px] rounded-[10px] border border-line-3 p-3">
      <div className="label-caps text-ink-1">{name}</div>
      <div className="text-[12px] text-ink-3 mt-1 leading-snug">{desc}</div>
      {count && <div className="mono text-lg text-ink-1 mt-1.5">{count}</div>}
    </div>
  );
}

const chipClass = "mono text-[12px] uppercase tracking-[0.08em] px-2.5 py-1 rounded-full transition-colors";

export default function SynapsePage() {
  const [data, setData] = useState<SynapseData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>("stream");
  const [originFilter, setOriginFilter] = useState<string>("all");
  const [stateFilter, setStateFilter] = useState<"all" | "waiting" | "routed">("all");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [, forceTick] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(() => {
    fetch("/api/synapse")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        setData(d);
        setError(null);
        setFetchedAt(Date.now());
      })
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);

  // Initial load + 60s auto-refresh (module cache is 60s, so this is cheap).
  useEffect(() => {
    load();
    timer.current = setInterval(() => {
      load();
      forceTick((n) => n + 1); // re-render ages even if payload is cache-identical
    }, REFRESH_MS);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [load]);

  // Hash deep-links: /synapse#stats, /synapse#system. Read once on mount.
  useEffect(() => {
    const h = window.location.hash.replace("#", "");
    if (h === "stats" || h === "system" || h === "stream") setTab(h as TabId);
  }, []);
  const switchTab = (t: TabId) => {
    setTab(t);
    window.history.replaceState(null, "", t === "stream" ? window.location.pathname : `#${t}`);
  };

  const L = data?.ledger;
  const K = data?.knowledge;
  const B = data?.bookmarks;
  const sourceEntries = Object.entries(L?.by_source ?? {}).sort((a, b) => b[1] - a[1]);

  // ── Unified stream: captures + notes + issues, merged reverse-chron ──
  const stream = useMemo<StreamItem[]>(() => {
    if (!data) return [];
    const items: StreamItem[] = [];
    const promotedSlugs = new Set<string>();
    for (const c of data.ledger?.recent ?? []) {
      if (c.note) promotedSlugs.add(c.note.slug);
      items.push({
        kind: "capture",
        id: c.id,
        origin: c.source,
        title: c.title || c.url || "(text note)",
        href: c.url,
        internal: null,
        contentKind: c.content_kind || "other",
        author: c.author,
        excerpt: c.excerpt,
        gradeVersion: c.grade_version,
        actions: c.routed_actions,
        status: c.status,
        score: c.score,
        routed: c.status === "routed",
        note: c.note,
        ts: c.captured_at,
      });
    }
    for (const n of data.knowledge?.recent ?? []) {
      // A promoted note already rides on its capture row — don't show it twice.
      if (promotedSlugs.has(n.slug)) continue;
      items.push({
        kind: "note",
        id: `note:${n.category}/${n.slug}`,
        origin: "knowledge",
        title: n.title,
        href: null,
        internal: wikiPageUrl(encodeURIComponent(n.category), encodeURIComponent(n.slug)),
        contentKind: null,
        author: null,
        excerpt: null,
        gradeVersion: null,
        actions: null,
        status: null,
        score: null,
        routed: false,
        note: null,
        ts: n.created,
      });
    }
    for (const i of data.bookmarks?.recent_issues ?? []) {
      items.push({
        kind: "issue",
        id: `issue:${i.issue}`,
        origin: "x-bookmarks",
        title: `X bookmark → work issue #${i.issue}`,
        href: i.url,
        internal: null,
        contentKind: null,
        author: null,
        excerpt: null,
        gradeVersion: null,
        actions: null,
        status: null,
        score: null,
        routed: false,
        note: null,
        ts: i.created_at,
      });
    }
    return items.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  }, [data]);

  const origins = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of stream) counts.set(it.origin, (counts.get(it.origin) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [stream]);

  const visible = stream.filter((i) => {
    if (originFilter !== "all" && i.origin !== originFilter) return false;
    if (stateFilter === "waiting") return i.kind === "capture" && !i.routed;
    if (stateFilter === "routed") return i.kind === "capture" && i.routed;
    return true;
  });

  const pipelineStages = useMemo<PipelineStage[]>(() => {
    const liveInputs = data?.inputs.filter((i) => i.status === "live").length;
    const waiting = L?.captured ?? 0;
    return [
      {
        id: "capture",
        label: "Capture",
        count: liveInputs,
        status: liveInputs ? "ok" : "idle",
        tip: "Notes, links, bookmarks, and voice thoughts enter through one shared capture contract.",
      },
      {
        id: "ledger",
        label: "Ledger",
        count: L?.total,
        status: L ? "ok" : "idle",
        tip: "Every capture is stored permanently in the append-only amber ledger before any grading.",
      },
      {
        id: "grade",
        label: "Grade",
        count: L ? waiting : undefined,
        status: waiting > 0 ? "active" : L ? "ok" : "idle",
        tip: "Each waiting capture is scored 0–10 against your TELOS priorities to decide if it warrants action.",
      },
      {
        id: "route",
        label: "Route",
        count: L?.routed,
        status: L ? "ok" : "idle",
        tip: "Captures clearing the bar automatically fan out to Knowledge notes, Work issues, blog seeds, or sheets.",
      },
      {
        id: "resurface",
        label: "Resurface",
        count: K?.amber_promoted,
        status: K ? "ok" : "idle",
        tip: "Promoted notes and preserved captures stay searchable and resurface across Knowledge and Pulse.",
      },
    ];
  }, [data, L, K]);

  return (
    <PageShell className="max-w-[1200px]">
      {/* ── Header ── */}
      <PageHeader
        art="synapse"
        title="Synapse"
        subtitle="Capture notes and signals once, then route them to the right home."
        help="Incoming bookmarks, notes, and signals are saved permanently first, scored against your goals, and routed to Knowledge, Work, or your feeds."
        techTitle="Synapse — Input Router & Amber Ledger"
        techEyebrow="Routing Architecture"
        techSections={SYNAPSE_TECH_SECTIONS}
        actions={<Pill>input router</Pill>}
      />

      {/* ── Five-stage visual pipeline ── */}
      <Panel className="py-3.5 px-4">
        <PipelineDiagram stages={pipelineStages} />
      </Panel>

      {/* ── Tab bar ── */}
      <TabBar
        tabs={TABS}
        active={tab}
        onChange={switchTab}
        right={
          <div className="flex items-center gap-2 mono text-[12px] text-ink-3">
            <Marker dim={error ? "err" : "ok"} />
            <span className="whitespace-nowrap">
              {error ? "offline" : fetchedAt ? `updated ${ago(new Date(fetchedAt).toISOString())} · auto 60s` : "loading…"}
            </span>
          </div>
        }
      />

      {error && (
        <div className="flex items-center gap-2 text-ink-2 text-sm">
          <Marker dim="err" /> Couldn&apos;t reach the Synapse API: {error}
        </div>
      )}
      {!data && !error && <div className="text-ink-3 text-sm">Loading…</div>}

      {/* ════ STREAM ════ */}
      {data && tab === "stream" && (
        <>
          {/* Compact stat strip */}
          <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-[12px] text-ink-3">
            <span><span className="mono text-ink-1">{nf(L?.total ?? null)}</span> preserved</span>
            <span><span className="mono text-ink-1">{nf(L?.routed ?? 0)}</span> routed · <span className="mono text-ink-1">{nf(L?.captured ?? 0)}</span> waiting</span>
            <span><span className="mono text-ink-1">{nf(K?.last7d ?? null)}</span> notes / 7d</span>
            <span><span className="mono text-ink-1">{nf(B?.cloud_parsed ?? null)}</span> bookmarks / 90d</span>
          </div>

          {/* Origin + state filter chips */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setOriginFilter("all")}
              className={chipClass}
              style={dimStyle("neutral", originFilter === "all")}
            >
              all <span className="text-ink-3">{stream.length}</span>
            </button>
            {origins.map(([o, n]) => (
              <button
                key={o}
                onClick={() => setOriginFilter(originFilter === o ? "all" : o)}
                className={chipClass}
                style={dimStyle("neutral", originFilter === o)}
              >
                {o} <span className="text-ink-3">{n}</span>
              </button>
            ))}
            <span className="w-px h-4 bg-line-2 mx-1" />
            {(["waiting", "routed"] as const).map((s) => (
              <button
                key={s}
                onClick={() => setStateFilter(stateFilter === s ? "all" : s)}
                className={chipClass}
                style={dimStyle("neutral", stateFilter === s)}
              >
                {s}
              </button>
            ))}
          </div>

          {/* The feed */}
          <Panel className="p-0 divide-y divide-line-1 overflow-hidden">
            {visible.length === 0 && <div className="p-4 text-sm text-ink-3">Nothing caught yet.</div>}
            {visible.map((it) => {
              const KindIcon =
                it.kind === "note" ? Library : it.kind === "issue" ? Bookmark : CONTENT_KIND_ICON[it.contentKind ?? "other"] ?? CircleDot;
              const domain = domainOf(it.href);
              const isOpen = expanded === it.id;
              const expandable = it.kind === "capture";
              const titleLink = it.href ?? it.internal;
              return (
                <div key={it.id} className={isOpen ? "bg-surface-3" : "transition-colors hover:bg-surface-3"}>
                  {/* ── Row ── */}
                  <div
                    className={expandable ? "flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 min-w-0 cursor-pointer select-none" : "flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 min-w-0"}
                    onClick={expandable ? () => setExpanded(isOpen ? null : it.id) : undefined}
                  >
                    {/* kind badge */}
                    <span
                      className="shrink-0 w-4 flex items-center justify-center text-ink-3"
                      title={it.kind === "capture" ? `${it.contentKind} capture` : it.kind}
                    >
                      <KindIcon className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </span>

                    {/* title + meta, two lines */}
                    <div className="flex-1 min-w-0 basis-[calc(100%-2.5rem)] sm:basis-auto">
                      <div className="break-words text-sm text-ink-1 leading-tight">
                        {titleLink ? (
                          <a
                            href={titleLink}
                            target={it.href ? "_blank" : undefined}
                            rel={it.href ? "noreferrer" : undefined}
                            className="hover:underline"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {it.title}
                          </a>
                        ) : (
                          it.title
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-ink-3 mt-0.5 min-w-0">
                        <span className="mono">{it.origin}</span>
                        {it.contentKind && it.contentKind !== "other" && (
                          <><span className="opacity-50">·</span><span>{it.contentKind}</span></>
                        )}
                        {domain && <><span className="opacity-50">·</span><span className="break-all">{domain}</span></>}
                        {it.author && <><span className="opacity-50">·</span><span className="break-words">{it.author}</span></>}
                        {/* routing destinations, inline */}
                        {(it.actions?.length ?? 0) > 0 &&
                          it.actions!.map((a) => (
                            <span key={a} className="hidden sm:inline-flex items-center gap-0.5 whitespace-nowrap text-ink-2">
                              <ArrowRight className="w-2.5 h-2.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                              {actionLabel(a)}
                            </span>
                          ))}
                        {it.routed && it.actions !== null && it.actions.length === 0 && (
                          <span className="hidden sm:inline whitespace-nowrap">→ held in amber</span>
                        )}
                      </div>
                    </div>

                    {/* note promotion */}
                    {it.note && (
                      <a
                        href={wikiPageUrl(encodeURIComponent(it.note.category), encodeURIComponent(it.note.slug))}
                        className="shrink-0 hidden sm:flex items-center mono text-[12px] uppercase tracking-[0.08em] px-2 py-0.5 rounded-full border border-line-2 text-ink-2 transition-colors hover:text-ink-1 hover:border-[color:var(--accent-blue)]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        note
                      </a>
                    )}

                    {/* score */}
                    {it.score !== null && (
                      <Pill dim={scoreDim(it.score)} className="shrink-0 text-ink-1" title={`graded ${it.score}/10 against TELOS`}>
                        {it.score}
                      </Pill>
                    )}

                    {/* lifecycle */}
                    {it.kind === "capture" && it.status ? (
                      <LifecycleTrack status={it.status} score={it.score} />
                    ) : (
                      <Pill className="shrink-0 hidden md:inline-flex">
                        {it.kind === "note" ? "curated" : "issue"}
                      </Pill>
                    )}

                    <span className="shrink-0 whitespace-nowrap mono text-[12px] text-ink-3 w-16 text-right">{ago(it.ts)}</span>
                    {expandable && (
                      <ChevronRight strokeWidth={1.5} className={isOpen ? "w-3.5 h-3.5 shrink-0 text-ink-3 rotate-90 transition-transform" : "w-3.5 h-3.5 shrink-0 text-ink-3 transition-transform"} />
                    )}
                  </div>

                  {/* ── Expanded detail ── */}
                  {isOpen && (
                    <div className="px-4 pb-3.5 sm:pl-11 flex flex-col gap-2.5 text-[12px]">
                      {it.excerpt && (
                        <p className="text-ink-2 leading-relaxed max-w-3xl border-l border-line-3 pl-3">
                          {it.excerpt}
                          {it.excerpt.length >= 240 ? "…" : ""}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-ink-3">
                        <span>
                          state{" "}
                          <span className="text-ink-1 font-medium">{it.status}</span>
                        </span>
                        <span>
                          score{" "}
                          <span className="mono text-ink-1">{it.score !== null ? `${it.score}/10` : "ungraded"}</span>
                          {it.gradeVersion && <span> · {it.gradeVersion}</span>}
                        </span>
                        <span className="flex items-center gap-1.5 flex-wrap">
                          routed to{" "}
                          {(it.actions?.length ?? 0) > 0 ? (
                            it.actions!.map((a) => <Pill key={a}>{actionLabel(a)}</Pill>)
                          ) : (
                            <span className="text-ink-2">{it.routed ? "nowhere — held in amber (below action bar)" : "not yet routed"}</span>
                          )}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ink-3">
                        <span className="mono text-[12px] break-all">{it.id}</span>
                        {it.href && (
                          <a href={it.href} target="_blank" rel="noreferrer" className="flex items-center gap-1 hover:text-ink-1" onClick={(e) => e.stopPropagation()}>
                            <ExternalLink className="w-3 h-3" strokeWidth={1.5} /> open source
                          </a>
                        )}
                        {it.note && (
                          <a
                            href={wikiPageUrl(encodeURIComponent(it.note.category), encodeURIComponent(it.note.slug))}
                            className="hover:text-ink-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            open knowledge note
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </Panel>
          <p className="text-[12px] text-ink-3">
            Merged live from three feeds: ledger captures (last 50), Knowledge Archive notes (30d), and X-bookmark work
            issues (30d). Paths without per-item records (browser hotkey → sheet) can&apos;t appear here — see System for why.
          </p>
        </>
      )}

      {/* ════ STATS ════ */}
      {data && tab === "stats" && (
        <>
          {/* ── What each number is ── */}
          <Panel className="text-[13px] leading-relaxed text-ink-2 space-y-1.5">
            <div className="label-caps mb-2">What each number is</div>
            <div><span className="font-medium text-ink-1">The ledger</span> — the amber ledger, Synapse&apos;s permanent store (a D1 database). Every capture is written here the instant it&apos;s caught, before any grading. &ldquo;Preserved&rdquo; is its row count.</div>
            <div><span className="font-medium text-ink-1">Knowledge notes</span> — curated markdown notes in the Knowledge Archive (Ideas, Research, People…). The tile counts notes created across the <em>whole archive</em> by any pipeline (harvest, research, curation); &ldquo;via Synapse&rdquo; counts only notes Synapse promoted from the amber ledger.</div>
            <div><span className="font-medium text-ink-1">Spreadsheet</span> — the newsletter capture sheet the summarize worker appends to. Counts are per instrumented path; the browser-hotkey path has no counter yet.</div>
            <div><span className="font-medium text-ink-1">X bookmarks</span> — bookmarks the every-minute cloud cron pulled from X, summarized, and sent to the sheet (rolling 90 days), plus the local <span className="mono">tb</span> sweep that turns bookmarks into work issues.</div>
          </Panel>

          {/* ── Stats tiles ── */}
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
            <StatTile
              label="Preserved"
              value={nf(L?.total ?? null)}
              sub="append-only D1 ledger rows"
              tip="Total rows written to the permanent amber ledger before any grading or filtering."
            />
            <StatTile
              label="Routed / waiting"
              value={`${nf(L?.routed ?? 0)} / ${nf(L?.captured ?? 0)}`}
              sub="routed to a home / caught, not yet routed"
              tip="Captures already delivered to a destination versus items queued for the next 30-minute routing cycle."
            />
            <StatTile
              label="Knowledge notes"
              value={nf(K?.last7d ?? null)}
              sub={`created in 7d, whole archive · ${nf(K?.last30d ?? null)} in 30d · via Synapse: ${nf(K?.amber_promoted ?? null)}`}
              tip="Curated markdown notes created across the entire Knowledge Archive in the last 7 days, including notes promoted by Synapse."
            />
            <StatTile
              label="To spreadsheet"
              value={nf((B?.cloud_parsed ?? 0) + (L?.by_source?.["surface"] ?? 0))}
              sub="observed 90d: bookmark cron + Surface saves (hotkey path un-instrumented)"
              tip="Items appended to the newsletter capture sheet over the last 90 days across instrumented sources."
            />
            <StatTile
              label="X bookmarks"
              value={nf(B?.cloud_parsed ?? null)}
              sub={`cloud cron, last 90d · ${nf(B?.local_seen ?? 0)} via local tb · ${nf(B?.issues_created ?? 0)} became issues`}
              tip="Bookmarks parsed by the cloud cron in the last 90 days, plus local tb sweep items converted into work issues."
            />
          </div>

          {/* ── Knowledge base breakdown ── */}
          <div>
            <h2 className="label-caps mb-1">Knowledge base — what got saved</h2>
            <p className="text-[12px] text-ink-3 mb-3">
              Notes created in the Knowledge Archive by <em>all</em> pipelines, by type.
              Synapse&apos;s own contribution is the &ldquo;via Synapse&rdquo; row — {nf(K?.amber_promoted ?? 0)} notes promoted from the
              ledger by the 30-min routing scheduler.
            </p>
            <Panel className="p-0 overflow-x-auto">
              <table className="w-full text-sm min-w-[480px]">
                <thead>
                  <tr className="label-caps text-left border-b border-line-2">
                    <th className="px-4 py-2.5 font-normal">
                      <ColumnTip label="Note type" tip="Knowledge Archive category (such as ideas, research, people, or companies)." />
                    </th>
                    <th className="px-4 py-2.5 font-normal text-right">
                      <ColumnTip label="7 days" align="right" tip="Notes in this category created during the last 7 days." />
                    </th>
                    <th className="px-4 py-2.5 font-normal text-right">
                      <ColumnTip label="30 days" align="right" tip="Notes in this category created during the last 30 days." />
                    </th>
                    <th className="px-4 py-2.5 font-normal text-right">
                      <ColumnTip label="All time" align="right" tip="Total markdown notes currently stored in this category." />
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-1">
                  {Object.entries(K?.by_type ?? {})
                    .sort((a, b) => b[1].last30d - a[1].last30d || b[1].total - a[1].total)
                    .map(([type, c]) => (
                      <tr key={type}>
                        <td className="px-4 py-2.5 text-ink-1">{type}</td>
                        <td className="px-4 py-2.5 text-right mono text-ink-2">{nf(c.last7d)}</td>
                        <td className="px-4 py-2.5 text-right mono text-ink-2">{nf(c.last30d)}</td>
                        <td className="px-4 py-2.5 text-right mono text-ink-3">{nf(c.total)}</td>
                      </tr>
                    ))}
                  <tr className="border-t border-line-2">
                    <td className="px-4 py-2.5 text-ink-1">via Synapse routing (all types)</td>
                    <td className="px-4 py-2.5 text-right mono text-ink-1" colSpan={3}>{nf(K?.amber_promoted ?? 0)}</td>
                  </tr>
                </tbody>
              </table>
            </Panel>
          </div>

          {/* ── Ledger by source + sheet paths ── */}
          <div className="grid md:grid-cols-2 gap-6">
            <div>
              <h2 className="label-caps mb-3">Ledger by source</h2>
              <Panel className="p-0 divide-y divide-line-1">
                {sourceEntries.length === 0 && <div className="p-4 text-sm text-ink-3">No captures yet.</div>}
                {sourceEntries.map(([source, n]) => (
                  <div key={source} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <span className="text-ink-2 mono break-all">{source}</span>
                    <span className="text-ink-1 mono">{nf(n)}</span>
                  </div>
                ))}
              </Panel>
            </div>
            <div>
              <h2 className="label-caps mb-3">Spreadsheet sends (per path)</h2>
              <Panel className="p-0 divide-y divide-line-1">
                {data.sheet.paths.map((p) => (
                  <div key={p.name} className="px-4 py-2.5">
                    <div className="flex items-center justify-between gap-3 text-sm">
                      <span className="text-ink-2">{p.name}</span>
                      <span className="text-ink-1 mono shrink-0">{nf(p.count)}</span>
                    </div>
                    <div className="text-[12px] text-ink-3 mt-1 leading-snug">{p.note}</div>
                  </div>
                ))}
              </Panel>
            </div>
          </div>
        </>
      )}

      {/* ════ SYSTEM ════ */}
      {data && tab === "system" && (
        <>
          <Panel className="text-[13px] leading-relaxed text-ink-2 max-w-3xl">
            <div className="label-caps mb-2">What Synapse is</div>
            <p className="mb-2">
              Synapse is the input router: anything worth keeping — a page, a tweet, a spoken thought, a feed item —
              gets caught by the nearest input, written to the amber ledger <em>before</em> any judgment,
              then graded against TELOS and routed to where it&apos;s useful: a Knowledge note, a work issue, a blog seed,
              the newsletter sheet.
            </p>
            <p>
              The name is the mechanic: a synapse is weighted transmission — grading sets the weight, routing propagates what clears the bar. The journal keeps the old name: like an insect in amber, nothing captured is ever lost, because the raw capture is preserved before any judgment can reject it.
            </p>
          </Panel>

          {/* ── The flow ── */}
          <div>
            <h2 className="label-caps mb-3">The one loop</h2>
            <div className="flex flex-wrap items-stretch gap-2 mb-3">
              <FlowStage
                name="Capture"
                desc="8 live inputs, 3 roadmap — hotkey, bookmarks, harvest, voice, feed, Surface, CLI"
                count={`${data.inputs.filter((i) => i.status === "live").length} live inputs`}
              />
              <div className="hidden lg:flex items-center text-ink-3"><ArrowRight className="w-4 h-4" strokeWidth={1.5} /></div>
              <FlowStage
                name="Journal"
                desc="write-ahead to the amber ledger, before grading — nothing is ever lost"
                count={nf(L?.total ?? null)}
              />
              <div className="hidden lg:flex items-center text-ink-3"><ArrowRight className="w-4 h-4" strokeWidth={1.5} /></div>
              <FlowStage
                name="Grade"
                desc="scored against TELOS — is this good for what the principal is actually doing?"
              />
              <div className="hidden lg:flex items-center text-ink-3"><ArrowRight className="w-4 h-4" strokeWidth={1.5} /></div>
              <FlowStage
                name="Route"
                desc="fan to KNOWLEDGE notes, Type:queue / Type:project issues, blog seeds, newsletter"
                count={`${nf(L?.routed ?? 0)} routed`}
              />
              <div className="hidden lg:flex items-center text-ink-3"><ArrowRight className="w-4 h-4" strokeWidth={1.5} /></div>
              <FlowStage
                name="Resurface"
                desc="amber search · this page · promotion of the best rows to curated notes"
              />
            </div>
            <p className="text-[12px] text-ink-3">
              Destinations: KNOWLEDGE <span className="text-ink-2">idea</span> notes · work issues{" "}
              <span className="text-ink-2">Type:queue / Type:project</span> · newsletter sheet · blog seeds · feed source registry.
              Routing runs unattended every 30 min (<span className="text-ink-2">com.lifeos.amberroute</span>) and on demand via <span className="text-ink-2">amber route</span>.
            </p>
          </div>

          {/* ── Inputs catalog ── */}
          <div>
            <h2 className="label-caps mb-3">Inputs — every way an idea gets caught</h2>
            <Panel className="p-0 overflow-x-auto mb-2">
              <table className="w-full text-sm min-w-[640px]">
                <thead>
                  <tr className="label-caps text-left border-b border-line-2">
                    <th className="px-4 py-2.5 font-normal">#</th>
                    <th className="px-4 py-2.5 font-normal">
                      <ColumnTip label="Input" tip="Capture channel feeding items into Synapse." />
                    </th>
                    <th className="px-4 py-2.5 font-normal">
                      <ColumnTip label="Trigger" tip="How an item enters this capture path (manual hotkey, cron schedule, or CLI)." />
                    </th>
                    <th className="px-4 py-2.5 font-normal">
                      <ColumnTip label="Component" tip="Worker, script, or tool responsible for ingesting items from this input." />
                    </th>
                    <th className="px-4 py-2.5 font-normal text-right">
                      <ColumnTip label="Ledger rows" align="right" tip="Count of amber ledger captures tagged with this input source." />
                    </th>
                    <th className="px-4 py-2.5 font-normal text-right">
                      <ColumnTip label="Status" align="right" tip="Whether this input is live today or planned on the roadmap." />
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-1">
                  {data.inputs.map((i) => (
                    <tr key={i.n} className={i.status === "roadmap" ? "opacity-60" : ""}>
                      <td className="px-4 py-2.5 text-ink-3 mono">{i.n}</td>
                      <td className="px-4 py-2.5 text-ink-1">{i.name}</td>
                      <td className="px-4 py-2.5 text-ink-2">{i.trigger}</td>
                      <td className="px-4 py-2.5 text-ink-2 mono text-[12px]">{i.component}</td>
                      <td className="px-4 py-2.5 text-right mono text-ink-2">{i.ledger_count === null ? "—" : nf(i.ledger_count)}</td>
                      <td className="px-4 py-2.5 text-right">
                        <Pill dim={i.status === "live" ? "ok" : "neutral"}>
                          {i.status}
                        </Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
            <p className="text-[12px] text-ink-3">
              &ldquo;Ledger rows&rdquo; counts captures whose <span className="mono">source</span> tag maps to that input — inputs still
              dead-ending in the spreadsheet (hotkey, cloud bookmark cron) show &ldquo;—&rdquo; until Phase 3 wires them to the capture contract.
            </p>
          </div>

          {/* ── How this page works ── */}
          <div>
            <h2 className="label-caps mb-3">How this page gets its numbers</h2>
            <Panel className="text-[13px] leading-relaxed text-ink-2 space-y-1.5 max-w-3xl">
              <div><span><span className="text-ink-1">Ledger worker</span> — <span className="mono">/stats</span> and <span className="mono">/captures</span> on the D1-backed amber-ledger worker, bearer-authed server-side.</span></div>
              <div><span><span className="text-ink-1">Knowledge Archive</span> — a frontmatter scan of <span className="mono">MEMORY/KNOWLEDGE</span> note files (<span className="mono">created:</span>, <span className="mono">source_amber_id:</span>).</span></div>
              <div><span><span className="text-ink-1">X bookmarks</span> — SEEN_BOOKMARKS KV key count via the Cloudflare API, plus local <span className="mono">_X</span> state files for the <span className="mono">tb</span> sweep and issue creation.</span></div>
              <div className="pt-1">
                Everything is composed server-side by the Pulse <span className="mono">synapse</span> module (60s cache); no
                secrets reach the browser. Every number is a live probe of what actually ran — un-instrumented paths are
                labeled, never estimated.
              </div>
            </Panel>
          </div>
        </>
      )}

      {data && (
        <div className="mono text-[12px] text-ink-3">
          <span>
            generated {ago(data.generated_at)} · 60s cache
            {data.errors ? ` · degraded probes: ${Object.keys(data.errors).join(", ")}` : ""}
          </span>
        </div>
      )}
    </PageShell>
  );
}
