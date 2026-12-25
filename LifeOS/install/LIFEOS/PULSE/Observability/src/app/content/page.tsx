"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Play, X } from "lucide-react";
import {
  PageShell,
  PageHeader,
  PipelineDiagram,
  ColumnTip,
  InfoTip,
  ConfirmDialog,
  Pill,
  StatusBadge,
  Marker,
  type Dim,
  type PipelineStage,
  type TechDetailSection,
} from "@/components/ui/chrome";

// Live content production board: SSE push with automatic polling fallback.

interface Item {
  id: string;
  title: string;
  type: string;
  stage: string;
  legs: Record<string, string>;
  stage_status?: string;
  activity?: string;
  activity_at?: string;
  blocked?: boolean;
  attempt?: number;
  requested_run?: string;
  created: string;
}

interface BoardData {
  columns: string[];
  legs: string[];
  items: Item[];
  counts: Record<string, number>;
}

const STAGE_META: Record<string, { label: string; tip: string }> = {
  inbox: {
    label: "Inbox",
    tip: "Newly dropped raw audio/video waiting for intake.",
  },
  prep: {
    label: "Prep",
    tip: "Transcription and metadata preparation.",
  },
  produce: {
    label: "Produce",
    tip: "Automated edit, augment, clips (2–16), social copy, Omny & Discord prep.",
  },
  review: {
    label: "Review",
    tip: "Human editorial check before publishing.",
  },
  publishing: {
    label: "Publishing",
    tip: "Staged outbound distribution.",
  },
  done: {
    label: "Done",
    tip: "Published and archived.",
  },
};

const CONTENT_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Drop & Prep (Inbox → Transcribe)",
    body: "Raw recordings land in Inbox and advance into Prep for automated transcription, chapter segmentation, and metadata extraction.",
  },
  {
    heading: "Automated Production (Produce)",
    body: "Runs parallel production legs: edit + augment pass, 2–16 short-form clips, social copy drafts, Omny podcast packaging, and Discord announcements. Outputs are staged and never auto-published.",
  },
  {
    heading: "Review, Distribution & Archive",
    body: "Items pause in Review for human editorial sign-off, move through Publishing for outbound delivery, and settle in Done once released and archived.",
  },
  {
    heading: "Live Stream & Control Endpoints",
    body: "Connects via Server-Sent Events for instant card updates and falls back to 2.5s polling if the stream disconnects.",
    mono: [
      "GET    /api/content/stream   (SSE live updates)",
      "GET    /api/content          (2.5s poll fallback)",
      "POST   /api/content/:id/run  (queue staged production run)",
      "DELETE /api/content/:id      (remove item & stop tasks)",
    ].join("\n"),
  },
];

function legStatusDim(status: string): Dim {
  switch (status) {
    case "running":
      return "blue";
    case "done":
      return "ok";
    case "failed":
      return "err";
    case "changes-requested":
      return "warn";
    default:
      return "neutral";
  }
}

function formatLegStatus(status: string): string {
  return status.replace(/-/g, " ");
}

function elapsed(fromISO?: string, nowMs = Date.now()): string {
  if (!fromISO) return "";
  const s = Math.max(0, Math.round((nowMs - Date.parse(fromISO)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

function stageMetaFor(col: string): { label: string; tip: string } {
  const key = col.toLowerCase();
  return (
    STAGE_META[key] ?? {
      label: col.charAt(0).toUpperCase() + col.slice(1),
      tip: `Items currently in the ${col} stage.`,
    }
  );
}

export default function ContentPage() {
  const [data, setData] = useState<BoardData | null>(null);
  const [live, setLive] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pendingDelete, setPendingDelete] = useState<Item | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    let es: EventSource | null = null;
    const startPoll = () => {
      if (pollRef.current) return;
      const load = async () => {
        try {
          const r = await fetch("/api/content", { cache: "no-store" });
          if (r.ok) setData(await r.json());
        } catch {
          /* keep last frame */
        }
      };
      load();
      pollRef.current = setInterval(load, 2500);
    };
    try {
      es = new EventSource("/api/content/stream");
      es.onmessage = (ev) => {
        try {
          setData(JSON.parse(ev.data));
          setLive(true);
        } catch {
          /* ignore */
        }
      };
      es.onerror = () => {
        setLive(false);
        es?.close();
        startPoll();
      };
    } catch {
      startPoll();
    }
    return () => {
      es?.close();
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const columns = useMemo(
    () => data?.columns ?? ["inbox", "prep", "produce", "review", "publishing", "done"],
    [data?.columns],
  );

  const itemsByCol = useMemo(() => {
    const map: Record<string, Item[]> = {};
    for (const col of columns) map[col] = [];
    for (const it of data?.items ?? []) {
      const stage = it.stage ?? "inbox";
      if (!map[stage]) map[stage] = [];
      map[stage].push(it);
    }
    return map;
  }, [columns, data?.items]);

  const pipelineStages: PipelineStage[] = useMemo(
    () =>
      columns.map((col) => {
        const meta = stageMetaFor(col);
        const colItems = itemsByCol[col] ?? [];
        const hasError = colItems.some((it) => it.stage_status === "failed" || it.blocked);
        const hasRunning = colItems.some((it) => it.stage_status === "running" || Boolean(it.requested_run));
        const hasWarn = colItems.some((it) =>
          Object.values(it.legs ?? {}).some((st) => st === "changes-requested"),
        );

        let status: PipelineStage["status"] = "idle";
        if (hasError) status = "err";
        else if (hasRunning) status = "active";
        else if (hasWarn) status = "warn";
        else if (colItems.length > 0) status = "ok";

        return {
          id: col,
          label: meta.label,
          count: colItems.length,
          status,
          tip: meta.tip,
        };
      }),
    [columns, itemsByCol],
  );

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    try {
      await fetch(`/api/content/${target.id}`, { method: "DELETE" });
    } catch {
      /* SSE or poll will reconcile */
    }
  };

  return (
    <PageShell>
      <PageHeader
        title="Content"
        subtitle="Track recordings from raw intake through editing, review, and release."
        art="content"
        help="Each item moves through six production stages. Click Details to inspect the automated pipeline."
        techTitle="Content Production Pipeline"
        techEyebrow="Pipeline Architecture"
        techSections={CONTENT_TECH_SECTIONS}
        actions={
          <>
            <StatusBadge dim={live ? "ok" : "neutral"}>
              {live ? "Live" : "Polling"}
            </StatusBadge>
            <Pill dim="neutral">
              {data ? `${data.items.length} ${data.items.length === 1 ? "item" : "items"}` : "Loading"}
            </Pill>
          </>
        }
      />

      {/* Pipeline overview strip */}
      <section aria-label="Production pipeline overview" className="flex flex-col gap-2">
        <PipelineDiagram stages={pipelineStages} />
      </section>

      {/* Kanban board */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3 items-start">
        {columns.map((col) => {
          const meta = stageMetaFor(col);
          const items = itemsByCol[col] ?? [];
          return (
            <section
              key={col}
              className="flex flex-col rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] min-w-0 xl:min-h-[calc(100vh-300px)]"
            >
              <header className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-line-1">
                <ColumnTip
                  label={meta.label}
                  tip={meta.tip}
                  className="label-caps text-ink-1"
                />
                <span className="mono text-[12px] text-ink-3 tabular-nums shrink-0">
                  {items.length}
                </span>
              </header>

              <div className="p-3 flex flex-col gap-3 flex-1">
                {items.length === 0 ? (
                  <div className="text-[12px] text-ink-3 text-center py-6">
                    No items
                  </div>
                ) : (
                  items.map((it) => {
                    const running = it.stage_status === "running";
                    const failed = it.stage_status === "failed" || Boolean(it.blocked);
                    const done = it.stage_status === "done";
                    const statusDim: Dim = running
                      ? "blue"
                      : failed
                        ? "err"
                        : done
                          ? "ok"
                          : "neutral";
                    const statusLabel = running
                      ? "Running"
                      : failed
                        ? "Blocked"
                        : done
                          ? "Ready"
                          : "Idle";
                    const legEntries = Object.entries(it.legs ?? {});

                    return (
                      <article
                        key={it.id}
                        className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-3.5 flex flex-col gap-2.5 min-w-0"
                      >
                        {/* Title row */}
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span className="mt-1.5 shrink-0 flex">
                            <Marker dim={statusDim} filled={running} />
                          </span>
                          <h3 className="text-[14px] font-medium leading-snug text-ink-1 flex-1 min-w-0 break-words">
                            {it.title}
                          </h3>
                          <button
                            type="button"
                            aria-label={`Delete ${it.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPendingDelete(it);
                            }}
                            className="inline-flex items-center justify-center w-6 h-6 rounded-[8px] border border-transparent text-ink-3 hover:text-ink-1 hover:border-[color:var(--border)] hover:bg-[color:var(--surface-subtle)] cursor-pointer shrink-0 transition-colors"
                          >
                            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </button>
                        </div>

                        {/* Meta row: type · status · run control · timing */}
                        <div className="flex flex-wrap items-center gap-2 pl-4">
                          <Pill>{it.type}</Pill>
                          <StatusBadge dim={statusDim}>{statusLabel}</StatusBadge>

                          {it.requested_run ? (
                            <Pill dim="blue" showMarker>
                              Run queued
                            </Pill>
                          ) : (
                            !["review", "publishing", "done"].includes(it.stage) && (
                              <span className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  aria-label={`Queue staged run for ${it.title}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    fetch(`/api/content/${it.id}/run`, { method: "POST" });
                                  }}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[10px] border border-[color:var(--border-strong)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] transition-colors cursor-pointer"
                                >
                                  <Play className="w-3 h-3" strokeWidth={1.6} />
                                  <span>Run</span>
                                </button>
                                <InfoTip
                                  size="sm"
                                  title="Queue Production Run"
                                  text="Queues the staged run (edit, augment, clips, social copy). Items are staged for review and never auto-published."
                                  label="About queuing a production run"
                                />
                              </span>
                            )
                          )}

                          {(running || done) && it.activity_at && (
                            <span className="mono text-[12px] text-ink-3 tabular-nums">
                              {elapsed(it.activity_at, nowMs)}
                            </span>
                          )}
                          {failed && it.attempt ? (
                            <span className="mono text-[12px] text-ink-2 tabular-nums">
                              try {it.attempt}
                            </span>
                          ) : null}
                        </div>

                        {/* Activity line */}
                        {it.activity && (
                          <p
                            className={`text-[12px] leading-relaxed pl-4 break-words ${
                              running || failed ? "text-ink-2" : "text-ink-3"
                            }`}
                          >
                            {it.activity}
                          </p>
                        )}

                        {/* Per-leg status chips */}
                        {legEntries.length > 0 && (
                          <div className="pt-2.5 mt-0.5 border-t border-line-1 pl-4 flex flex-wrap gap-1.5">
                            {legEntries.map(([leg, status]) => {
                              const lDim = legStatusDim(status);
                              const readableStatus = formatLegStatus(status);
                              return (
                                <span
                                  key={leg}
                                  aria-label={`${leg}: ${readableStatus}`}
                                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] leading-[1.45] text-ink-2"
                                >
                                  <Marker dim={lDim} filled={status === "running"} />
                                  <span>{leg}</span>
                                  <InfoTip
                                    size="sm"
                                    title={leg}
                                    text={`Status: ${readableStatus}`}
                                    label={`${leg} status: ${readableStatus}`}
                                  />
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        destructive
        title="Delete content item?"
        description={
          pendingDelete ? (
            <>
              This will delete <span className="text-ink-1 font-medium">{pendingDelete.title}</span> and stop any
              running production tasks for this item.
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Delete & stop tasks"
        cancelLabel="Cancel"
        onConfirm={handleConfirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
    </PageShell>
  );
}
