"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, X } from "lucide-react";
import { ReportIssueLink } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import type { ExportColumn } from "@/lib/export";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Pill,
  Marker,
  EmptyState,
  type Dim,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface CapabilityCheck {
  id: string;
  label: string;
  status: "ready" | "partial" | "missing";
  detail: string;
}

interface CapabilityPlane {
  id: string;
  title: string;
  summary: string;
  status: "ready" | "partial" | "missing";
  checks: CapabilityCheck[];
}

interface QuestionOption {
  letter: string;
  text: string;
  recommended: boolean;
}

interface OpenQuestion {
  number: number;
  question: string;
  options: QuestionOption[];
  resolved: boolean;
}

interface ContinuousTaskSummary {
  id: string;
  slug: string;
  title: string;
  goal: string;
  status: string;
  cadence: string;
  priority: string;
  privacyTier?: "local-only" | "cloud-redacted" | "cloud-allowed";
  iteration: number;
  lastRun: string;
  repos: string[];
  tasksDone: number;
  tasksOpen: number;
  openTaskItems: string[];
  experimentsCount: number;
  openQuestions: OpenQuestion[];
  nextHandoff: string[];
  updatedAt: string;
}

interface RunHistoryEntry {
  ts: string;
  date: string;
  tasks: string[];
  activeCount: number;
  unresolvedQuestions: number;
  executed: boolean;
}

interface HarnessOverview {
  planes: CapabilityPlane[];
  tasks: ContinuousTaskSummary[];
  totals: {
    activeTasks: number;
    openItems: number;
    doneItems: number;
    experiments: number;
    openQuestions: number;
    decisionsRecorded: number;
    readyChecks: number;
    totalChecks: number;
  };
  dailyJob: {
    configured: boolean;
    schedule: string | null;
    mode?: "execute" | "brief";
    backend?: "hybrid" | "local" | "cloud";
    lastRun: RunHistoryEntry | null;
    recentRuns: RunHistoryEntry[];
    rateLimitPaused?: boolean;
    rateLimitPausedUntil?: string | null;
    lastUsagePct?: number | null;
    pauseReason?: string | null;
  };
  updatedAt: string;
}

interface WishQueueStatus {
  enabled: boolean;
  mode: "direct" | "approval";
  deliveryMode: "main" | "pull_request";
  readyCount: number;
  readyIds: string[];
  waitingApprovalCount: number;
  inProgressCount: number;
  pullRequestCount: number;
  stoppedCount: number;
  activeClaims: Array<{
    id: number;
    publicId: string;
    claimedBy: string | null;
    claimedAt: string | null;
    deliveryRef: string | null;
  }>;
}

interface ModalDoc {
  title: string;
  subtitle?: string;
  content: string;
}

const STATUS_DIM: Record<string, { label: string; dim: Dim }> = {
  ready: { label: "Ready", dim: "ok" },
  partial: { label: "Partial", dim: "warn" },
  missing: { label: "Gap", dim: "err" },
  active: { label: "Active", dim: "ok" },
  paused: { label: "Paused", dim: "neutral" },
  blocked: { label: "Blocked", dim: "err" },
};

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Autonomous Harness",
    body: "Probes live MCP servers, APIs, repository aliases, computer-use/browser-use binaries, comms bridges, and credential guardrails on the host.",
    mono: "GET /api/harness · GET /api/harness/task?id=<slug> · GET /api/harness/memory",
  },
  {
    heading: "Continuous Task Loop",
    body: "Reads LIFEOS/USER/CONTINUOUS/*.md trackers and runs daily via PULSE.user.toml (continuous-tasks-daily → ContinuousRunner.ts) so ongoing goals never stall after one pass.",
    mono: "bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts status | prompt | run | answer <slug> \"1a, 2c\"",
  },
  {
    heading: "Decision Memory",
    body: "Numbered a/b/c questions are answered with short codes (1a, 2c) and persisted in LIFEOS/USER/PRINCIPAL/DECISIONS_MEMORY.md so the same question is never asked twice.",
  },
];

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export default function HarnessPage() {
  const [data, setData] = useState<HarnessOverview | null>(null);
  const [wishQueue, setWishQueue] = useState<WishQueueStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modalDoc, setModalDoc] = useState<ModalDoc | null>(null);
  const [modalLoading, setModalLoading] = useState(false);

  useEffect(() => {
    fetch("/api/harness", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((json: HarnessOverview) => setData(json))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));

    fetch("/api/wishes/queue", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<WishQueueStatus>) : null))
      .then((q) => {
        if (q) setWishQueue(q);
      })
      .catch(() => {
        /* fail soft if wishes module is disabled */
      });
  }, []);

  const openTaskModal = async (slug: string, title: string) => {
    setModalLoading(true);
    try {
      const res = await fetch(`/api/harness/task?id=${encodeURIComponent(slug)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const detail = (await res.json()) as ContinuousTaskSummary & { content: string };
      setModalDoc({
        title: detail.title || title,
        subtitle: `USER/CONTINUOUS/${detail.slug}.md · iteration ${detail.iteration} · last run ${detail.lastRun}`,
        content: detail.content,
      });
    } catch (e) {
      setModalDoc({ title, content: `Failed to load tracker: ${String(e)}` });
    } finally {
      setModalLoading(false);
    }
  };

  const openMemoryModal = async (which: "decisions" | "capabilities") => {
    setModalLoading(true);
    try {
      const res = await fetch("/api/harness/memory", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mem = (await res.json()) as {
        decisions: { exists: boolean; content: string };
        capabilities: { exists: boolean; content: string };
      };
      const picked = which === "decisions" ? mem.decisions : mem.capabilities;
      setModalDoc({
        title: which === "decisions" ? "Decisions Memory" : "Harness Capabilities & Guardrails",
        subtitle: which === "decisions" ? "USER/PRINCIPAL/DECISIONS_MEMORY.md" : "USER/HARNESS/CAPABILITIES.md",
        content: picked.exists ? picked.content : "_File not created yet._",
      });
    } catch (e) {
      setModalDoc({ title: "Memory", content: `Failed to load: ${String(e)}` });
    } finally {
      setModalLoading(false);
    }
  };

  const tasks = useMemo(() => data?.tasks ?? [], [data]);
  const planes = useMemo(() => data?.planes ?? [], [data]);
  const openQuestionsList = useMemo(
    () =>
      tasks.flatMap((t) =>
        t.openQuestions
          .filter((q) => !q.resolved)
          .map((q) => ({ taskSlug: t.slug, taskTitle: t.title, ...q })),
      ),
    [tasks],
  );

  const exportTaskColumns = useMemo<ExportColumn<ContinuousTaskSummary>[]>(
    () => [
      { key: "slug", label: "Slug" },
      { key: "title", label: "Title" },
      { key: "status", label: "Status" },
      { key: "cadence", label: "Cadence" },
      { key: "priority", label: "Priority" },
      { key: "iteration", label: "Iteration" },
      { key: "tasksDone", label: "Tasks Done" },
      { key: "tasksOpen", label: "Tasks Open" },
      { key: "lastRun", label: "Last Run" },
    ],
    [],
  );

  const rateLimitPaused = Boolean(data?.dailyJob.rateLimitPaused);
  const lastUsagePct = data?.dailyJob.lastUsagePct ?? null;

  return (
    <PageShell>
      <PageHeader
        art="harness"
        title="Autonomous Harness"
        subtitle="Connected tools, computer/browser hands, continuous goals, daily runner, wishes agent queue, and numbered decision memory."
        help="Tracks every capability plane, ongoing Markdown goal loop, rate-limit pause status, and change-wish code-agent queue."
        techTitle="Autonomous Harness & Continuous Tasks"
        techEyebrow="LifeOS Execution Plane"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openMemoryModal("decisions")}
              className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer transition-colors print-hidden"
            >
              Decisions Memory
            </button>
            <button
              type="button"
              onClick={() => openMemoryModal("capabilities")}
              className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer transition-colors print-hidden"
            >
              Capabilities Doc
            </button>
            <ExportMenu
              filename="lifeos-harness-goals"
              title="Autonomous Harness Goals"
              columns={exportTaskColumns}
              rows={tasks}
              label="Export"
            />
          </div>
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to load harness state: {error}
            </p>
            <ReportIssueLink fromPath="/harness" errorTitle={`Harness load failed: ${error}`} />
          </div>
        </Panel>
      )}

      {!data && !error && <div className="text-[13px] text-ink-2">Loading harness status…</div>}

      {data && (
        <div className="flex flex-col gap-5">
          {/* Rate-limit / 429 pause banner from ContinuousRunner (F-149) */}
          {(rateLimitPaused || (lastUsagePct !== null && lastUsagePct >= 80)) && (
            <Panel dim={rateLimitPaused ? "err" : "warn"}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-ink-1" strokeWidth={1.5} aria-hidden />
                  <div className="min-w-0">
                    <div className="text-[14px] font-medium text-ink-1">
                      {rateLimitPaused
                        ? "ContinuousRunner paused due to usage limit / HTTP 429"
                        : `High subscription usage detected (${lastUsagePct}%)`}
                    </div>
                    <p className="text-[13px] text-ink-2 mt-0.5 leading-relaxed">
                      {data.dailyJob.pauseReason
                        ? data.dailyJob.pauseReason
                        : "Automatic cloud iterations back off automatically when usage approaches subscription caps or returns HTTP 429."}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {lastUsagePct !== null && (
                    <Pill dim={lastUsagePct >= 95 ? "err" : "warn"}>Usage: {lastUsagePct}%</Pill>
                  )}
                  {data.dailyJob.rateLimitPausedUntil && (
                    <Pill dim="warn">Paused until {formatTimestamp(data.dailyJob.rateLimitPausedUntil)}</Pill>
                  )}
                </div>
              </div>
            </Panel>
          )}

          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <StatTile
              label="Harness Probes"
              value={`${data.totals.readyChecks}/${data.totals.totalChecks}`}
              dim={data.totals.readyChecks === data.totals.totalChecks ? "ok" : "warn"}
            />
            <StatTile label="Continuous Goals" value={data.totals.activeTasks} dim="blue" />
            <StatTile
              label="Open / Done Tasks"
              value={`${data.totals.openItems} / ${data.totals.doneItems}`}
            />
            <StatTile
              label="Open Questions"
              value={data.totals.openQuestions}
              dim={data.totals.openQuestions > 0 ? "warn" : "ok"}
            />
            <StatTile
              label="Decisions Saved"
              value={data.totals.decisionsRecorded}
              dim="freedom"
            />
          </div>

          {/* Wishes code-agent queue card (F-096) */}
          {wishQueue && (
            <Panel dim={wishQueue.enabled ? (wishQueue.readyCount > 0 ? "blue" : "ok") : "neutral"}>
              <PanelHeader
                title="Change Wishes Code-Agent Queue"
                meta={`mode: ${wishQueue.mode} · delivery: ${wishQueue.deliveryMode}`}
                actions={
                  <div className="flex flex-wrap items-center gap-2">
                    <Pill dim={wishQueue.enabled ? "ok" : "neutral"}>
                      {wishQueue.enabled ? "Agent enabled" : "Agent disabled"}
                    </Pill>
                    <Link
                      href="/wishes"
                      className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] print-hidden"
                    >
                      <span>Open Wishes</span>
                      <ArrowRight className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                    </Link>
                  </div>
                }
              />
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                <div className="rounded-[10px] border border-line-1 p-3">
                  <div className="mono text-[12px] text-ink-3">Ready</div>
                  <div className="stat-value text-ink-1 mt-1">{wishQueue.readyCount}</div>
                </div>
                <div className="rounded-[10px] border border-line-1 p-3">
                  <div className="mono text-[12px] text-ink-3">Waiting Approval</div>
                  <div className="stat-value text-ink-1 mt-1">{wishQueue.waitingApprovalCount}</div>
                </div>
                <div className="rounded-[10px] border border-line-1 p-3">
                  <div className="mono text-[12px] text-ink-3">In Progress</div>
                  <div className="stat-value text-ink-1 mt-1">{wishQueue.inProgressCount}</div>
                </div>
                <div className="rounded-[10px] border border-line-1 p-3">
                  <div className="mono text-[12px] text-ink-3">Pull Requests</div>
                  <div className="stat-value text-ink-1 mt-1">{wishQueue.pullRequestCount}</div>
                </div>
                <div className="rounded-[10px] border border-line-1 p-3">
                  <div className="mono text-[12px] text-ink-3">Stopped</div>
                  <div className="stat-value text-ink-1 mt-1">{wishQueue.stoppedCount}</div>
                </div>
              </div>
              {wishQueue.activeClaims.length > 0 && (
                <div className="mt-3 pt-3 border-t border-line-1 flex flex-wrap items-center gap-2 text-[12px] mono text-ink-2">
                  <span className="text-ink-3">Active claims:</span>
                  {wishQueue.activeClaims.map((claim) => (
                    <Link
                      key={claim.id}
                      href="/wishes"
                      className="px-2.5 py-1 rounded-[10px] border border-line-1 text-ink-1 hover:border-[color:var(--primary)]"
                    >
                      {claim.publicId}
                      {claim.claimedBy ? ` (${claim.claimedBy})` : ""}
                    </Link>
                  ))}
                </div>
              )}
            </Panel>
          )}

          <Panel>
            <PanelHeader
              title="Daily Continuation Loop"
              meta="PULSE.user.toml · continuous-tasks-daily"
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  <Pill dim={rateLimitPaused ? "err" : "ok"}>
                    {rateLimitPaused
                      ? "429 / Limit Paused"
                      : lastUsagePct !== null
                        ? `Usage ${lastUsagePct}% · Clear`
                        : "Rate-limit Clear"}
                  </Pill>
                  <Pill dim={data.dailyJob.configured ? "ok" : "warn"}>
                    {data.dailyJob.configured
                      ? `Scheduled ${data.dailyJob.schedule ?? "daily"} · ${data.dailyJob.mode === "execute" ? "safe execute" : "brief-only"} · ${data.dailyJob.backend ?? "hybrid"}`
                      : "Not scheduled"}
                  </Pill>
                </div>
              }
            />
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-[13px]">
              <div className="rounded-[10px] border border-line-1 p-3.5">
                <div className="mono text-[12px] text-ink-3 mb-1">Runner CLI</div>
                <div className="mono text-[12px] text-ink-1 break-all">
                  bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run{data.dailyJob.mode === "execute" ? ` --execute --backend ${data.dailyJob.backend ?? "hybrid"}` : ""}
                </div>
              </div>
              <div className="rounded-[10px] border border-line-1 p-3.5">
                <div className="mono text-[12px] text-ink-3 mb-1">Last Recorded Run</div>
                <div className="text-ink-1">
                  {data.dailyJob.lastRun
                    ? `${data.dailyJob.lastRun.date} (${data.dailyJob.lastRun.executed ? "executed" : "brief ready"})`
                    : "Pending first scheduled run"}
                </div>
              </div>
              <div className="rounded-[10px] border border-line-1 p-3.5">
                <div className="mono text-[12px] text-ink-3 mb-1">Quick Reply Command</div>
                <div className="mono text-[12px] text-ink-1 break-all">
                  ContinuousRunner.ts answer &lt;slug&gt; &quot;1a, 2b&quot;
                </div>
              </div>
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Capability Planes"
              meta="Live probes across MCPs, files/logs, browser & computer-use, comms, and guardrails"
            />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {planes.map((plane) => {
                const st = STATUS_DIM[plane.status] ?? { label: plane.status, dim: "neutral" as Dim };
                return (
                  <div
                    key={plane.id}
                    className="rounded-[10px] border border-line-1 p-4 flex flex-col gap-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="text-[14px] font-medium text-ink-1">{plane.title}</div>
                        <p className="text-[13px] text-ink-2 mt-0.5">{plane.summary}</p>
                      </div>
                      <Pill dim={st.dim}>{st.label}</Pill>
                    </div>
                    <div className="flex flex-col gap-1.5 pt-2 border-t border-line-1">
                      {plane.checks.map((chk) => {
                        const cSt = STATUS_DIM[chk.status] ?? { label: chk.status, dim: "neutral" as Dim };
                        return (
                          <div key={chk.id} className="flex items-start justify-between gap-3 text-[13px]">
                            <span className="flex items-center gap-2 text-ink-1 shrink-0">
                              <Marker dim={cSt.dim} filled />
                              {chk.label}
                            </span>
                            <span className="mono text-[12px] text-ink-2 text-right break-words">
                              {chk.detail}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Continuous Goals"
              meta={`${tasks.length} trackers in USER/CONTINUOUS/*.md`}
            />
            {tasks.length === 0 ? (
              <EmptyState
                title="No continuous trackers found"
                hint="Add Markdown goal trackers under ~/.config/LIFEOS/USER/CONTINUOUS/."
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {tasks.map((task) => {
                  const st = STATUS_DIM[task.status] ?? { label: task.status, dim: "neutral" as Dim };
                  const unresolved = task.openQuestions.filter((q) => !q.resolved).length;
                  return (
                    <div
                      key={task.slug}
                      className="rounded-[10px] border border-line-1 p-4 flex flex-col gap-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-[15px] font-medium text-ink-1">{task.title}</div>
                          <p className="text-[13px] text-ink-2 mt-0.5">{task.goal}</p>
                        </div>
                        <div className="flex flex-wrap gap-1.5 shrink-0">
                          <Pill dim={task.privacyTier === "local-only" ? "ok" : task.privacyTier === "cloud-redacted" ? "warn" : "neutral"}>
                            {task.privacyTier === "local-only"
                              ? "Local Only"
                              : task.privacyTier === "cloud-redacted"
                                ? "Cloud (Redacted)"
                                : "Cloud OK"}
                          </Pill>
                          <Pill dim={st.dim}>{st.label}</Pill>
                          <Pill>iter {task.iteration}</Pill>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-3 mono text-[12px] text-ink-2">
                        <span>Tasks: {task.tasksDone}/{task.tasksDone + task.tasksOpen}</span>
                        <span>Experiments: {task.experimentsCount}</span>
                        <span>Questions: {unresolved}</span>
                        <span>Last: {task.lastRun}</span>
                      </div>

                      {task.openTaskItems.length > 0 && (
                        <ul className="space-y-1 text-[13px] text-ink-2 border-t border-line-1 pt-2">
                          {task.openTaskItems.slice(0, 3).map((item, idx) => (
                            <li key={idx} className="flex items-start gap-2">
                              <span className="mt-1.5 shrink-0">
                                <Marker dim="blue" />
                              </span>
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-line-1 mt-auto">
                        <div className="flex flex-wrap gap-1.5">
                          {task.repos.slice(0, 4).map((r) => (
                            <span key={r} className="mono text-[12px] text-ink-3">
                              {r}
                            </span>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => openTaskModal(task.slug, task.title)}
                          className="mono text-[12px] px-2.5 py-1 rounded-[8px] border border-line-2 text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer transition-colors shrink-0"
                        >
                          Open .md
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          {openQuestionsList.length > 0 && (
            <Panel>
              <PanelHeader
                title="Open Numbered Questions (Reply 1a, 2c...)"
                meta={`${openQuestionsList.length} pending across continuous trackers`}
              />
              <div className="flex flex-col gap-3">
                {openQuestionsList.map((q) => (
                  <div
                    key={`${q.taskSlug}-${q.number}`}
                    className="rounded-[10px] border border-line-1 p-4 flex flex-col gap-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[14px] font-medium text-ink-1">
                        {q.number}. {q.question}
                      </span>
                      <Pill>{q.taskTitle}</Pill>
                    </div>
                    <div className="flex flex-col gap-1 text-[13px] text-ink-2">
                      {q.options.map((opt) => (
                        <div key={opt.letter} className="flex items-start gap-2">
                          <span className="mono text-[12px] text-ink-1 shrink-0">
                            {q.number}
                            {opt.letter}
                          </span>
                          <span>{opt.text}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}
        </div>
      )}

      {(modalDoc || modalLoading) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          role="dialog"
          aria-modal="true"
          onClick={() => setModalDoc(null)}
        >
          <div
            className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-[10px] border border-line-2 p-6"
            style={{ background: "var(--surface)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 pb-3 mb-4 border-b border-line-1">
              <div>
                <h2 className="text-[18px] font-medium text-ink-1">
                  {modalLoading ? "Loading..." : modalDoc?.title}
                </h2>
                {modalDoc?.subtitle && (
                  <p className="mono text-[12px] text-ink-3 mt-1">{modalDoc.subtitle}</p>
                )}
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setModalDoc(null)}
                className="p-1.5 rounded-[8px] border border-line-2 text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {modalDoc && <MarkdownRenderer content={modalDoc.content} />}
          </div>
        </div>
      )}
    </PageShell>
  );
}
