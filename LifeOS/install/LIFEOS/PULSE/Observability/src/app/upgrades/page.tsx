"use client";

import { Fragment, useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import {
  ColumnTip,
  ConfirmDialog,
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  Pill,
  StatTile,
  TabBar,
} from "@/components/ui/chrome";

interface QueueItem {
  id: string;
  claim: string;
  source: string;
  status: string;
  created: string;
  expires_in_days: number | null;
  confidence: number;
  target_surface: string;
  evidence_count: number;
  ledger_id: string | null;
  has_patch: boolean;
  recommendation: string;
}

interface QueueResponse {
  recommended: QueueItem[];
  implemented: QueueItem[];
  closed: QueueItem[];
  stats: {
    pending: number;
    implemented: number;
    closed: number;
    by_source: Record<string, number>;
  };
}

interface UpgradeDetail {
  recommendation?: string;
  current_state?: string;
  falsifier?: string;
  evidence_signals?: string[];
  evidence?: string[];
  proposed_patch?: string;
  notes?: string[];
}

type ViewId = "recommended" | "implemented" | "closed";

const SOURCE_LABEL: Record<string, string> = {
  directive: "principal said",
  correction: "correction",
  "upgrade-skill": "upgrade scan",
  "algo-run": "/algo",
  autonomous: "autonomous",
  manual: "manual",
};

function formatTimestamp(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function RejectDialog({
  item,
  busy,
  onConfirm,
  onCancel,
}: {
  item: QueueItem | null;
  busy: boolean;
  onConfirm: (note: string) => void;
  onCancel: () => void;
}) {
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!item) {
      setNote("");
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const t = window.setTimeout(() => inputRef.current?.focus(), 15);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [item, onCancel]);

  if (!item || typeof document === "undefined") return null;

  return createPortal(
    <div className="shell-modal-scrim" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Reject upgrade candidate"
        className="palette-dialog relative w-full max-w-md overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[color:var(--border)] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="label-caps text-ink-3 mb-0.5">Dismiss Candidate</div>
            <h2 className="panel-title text-ink-1">Reject upgrade</h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            onConfirm(note.trim());
          }}
          className="p-5 flex flex-col gap-4"
        >
          <p className="text-[13px] text-ink-2 leading-relaxed break-words">
            {item.claim || item.id}
          </p>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="reject-reason-input" className="label-caps text-ink-3">
              Reason (optional)
            </label>
            <input
              id="reject-reason-input"
              ref={inputRef}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Why is this candidate being dismissed?"
              className="w-full bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] px-3 py-2 text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
            />
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[color:var(--border)]">
            <button
              type="button"
              onClick={onCancel}
              className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-3.5 py-2 rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer disabled:opacity-50"
              style={{
                borderColor: "var(--err)",
                background: "color-mix(in srgb, var(--err) 14%, transparent)",
                color: "var(--ink)",
              }}
            >
              {busy ? "Rejecting…" : "Reject"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}

function UpgradeRow({
  item,
  view,
  onAccept,
  onReject,
}: {
  item: QueueItem;
  view: ViewId;
  onAccept: (item: QueueItem) => void;
  onReject: (item: QueueItem) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<UpgradeDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const confidencePct = Math.round(item.confidence * 100);
  const expiresSoon = item.expires_in_days !== null && item.expires_in_days < 7;

  async function toggleExpand() {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail) {
      setLoadingDetail(true);
      try {
        const resp = await fetch(`/api/upgrades/${encodeURIComponent(item.id)}`);
        if (resp.ok) setDetail((await resp.json()) as UpgradeDetail);
      } finally {
        setLoadingDetail(false);
      }
    }
  }

  return (
    <Fragment>
      <tr className="hover:bg-[color:var(--surface-3)] transition-colors align-top">
        <td className="py-3 px-4 min-w-[260px]">
          <div className="text-[14px] font-medium text-ink-1 leading-snug break-words">
            {item.claim || item.id}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-3">
            {item.evidence_count > 0 && <span>{item.evidence_count} signals</span>}
            {item.ledger_id && <span className="mono text-ink-2">{item.ledger_id}</span>}
            {item.expires_in_days !== null && (
              <span className={`inline-flex items-center gap-1.5 ${expiresSoon ? "text-ink-1" : "text-ink-3"}`}>
                {expiresSoon && <Marker dim="warn" />}
                expires in {item.expires_in_days}d
              </span>
            )}
          </div>
        </td>
        <td className="py-3 px-4 whitespace-nowrap">
          <Pill>{SOURCE_LABEL[item.source] ?? item.source}</Pill>
        </td>
        <td className="py-3 px-4 whitespace-nowrap">
          <Pill dim={confidencePct >= 80 ? "ok" : confidencePct >= 50 ? "neutral" : "warn"}>
            {confidencePct}%
          </Pill>
        </td>
        <td className="py-3 px-4 whitespace-nowrap">
          {item.has_patch ? (
            <Pill dim="blue">patch → {item.target_surface}</Pill>
          ) : item.target_surface !== "unknown" ? (
            <span className="mono text-[12px] text-ink-2">{item.target_surface}</span>
          ) : (
            <span className="mono text-[12px] text-ink-3">—</span>
          )}
        </td>
        <td className="py-3 px-4 whitespace-nowrap">
          {view !== "recommended" ? (
            <Pill dim={view === "implemented" ? "ok" : "err"}>{item.status}</Pill>
          ) : (
            <span className="mono text-[12px] text-ink-3">{formatTimestamp(item.created)}</span>
          )}
        </td>
        <td className="py-3 px-4 text-right whitespace-nowrap">
          <div className="inline-flex items-center justify-end gap-1.5 flex-wrap">
            {view === "recommended" && (
              <>
                <button
                  type="button"
                  onClick={() => onAccept(item)}
                  className="px-2.5 py-1 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:opacity-90 cursor-pointer"
                >
                  {item.source === "autonomous" ? "Graduate" : "Accept"}
                </button>
                <button
                  type="button"
                  onClick={() => onReject(item)}
                  className="px-2.5 py-1 rounded-[10px] border border-line-2 mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                >
                  Reject
                </button>
              </>
            )}
            <button
              type="button"
              onClick={toggleExpand}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] border border-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:text-ink-1 cursor-pointer"
            >
              {expanded ? <ChevronUp className="w-3.5 h-3.5" strokeWidth={1.5} /> : <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.5} />}
              {expanded ? "Hide" : "Detail"}
            </button>
          </div>
        </td>
      </tr>

      {expanded && (
        <tr className="bg-[color:var(--surface-subtle)]">
          <td colSpan={6} className="px-6 py-4">
            <div className="space-y-3 text-[13px]">
              {loadingDetail && <div className="text-ink-3">Loading detail…</div>}
              {detail && (
                <>
                  {(detail.recommendation || item.recommendation) && (
                    <div>
                      <div className="label-caps mb-1">Recommendation</div>
                      <p className="text-ink-2 whitespace-pre-wrap leading-relaxed">
                        {detail.recommendation || item.recommendation}
                      </p>
                    </div>
                  )}
                  {detail.current_state && (
                    <div>
                      <div className="label-caps mb-1">Current State</div>
                      <p className="text-ink-2 whitespace-pre-wrap leading-relaxed">{detail.current_state}</p>
                    </div>
                  )}
                  {detail.falsifier && (
                    <div>
                      <div className="label-caps mb-1">Falsifier</div>
                      <p className="text-ink-2 leading-relaxed">{detail.falsifier}</p>
                    </div>
                  )}
                  {(detail.evidence_signals || detail.evidence)?.length ? (
                    <div>
                      <div className="label-caps mb-1">Evidence</div>
                      <ul className="space-y-1 text-ink-2 mono text-[12px]">
                        {(detail.evidence_signals || detail.evidence)!
                          .slice(0, 8)
                          .map((sig: string) => (
                            <li key={sig} className="break-words">
                              {sig}
                            </li>
                          ))}
                      </ul>
                    </div>
                  ) : null}
                  {detail.proposed_patch && (
                    <div>
                      <div className="label-caps mb-1">Proposed Patch (accepting applies it)</div>
                      <pre className="text-ink-2 mono text-[12px] leading-relaxed whitespace-pre-wrap max-h-80 overflow-y-auto p-3 rounded-[10px] bg-[color:var(--surface)] border border-line-2">
                        {detail.proposed_patch}
                      </pre>
                    </div>
                  )}
                  {detail.notes?.length ? (
                    <div>
                      <div className="label-caps mb-1">History</div>
                      <ul className="space-y-0.5 text-ink-3 mono text-[12px]">
                        {detail.notes.map((n: string) => (
                          <li key={n}>{n}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export default function UpgradesPage() {
  const [data, setData] = useState<QueueResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastFetch, setLastFetch] = useState<Date | null>(null);
  const [view, setView] = useState<ViewId>("recommended");
  const [actionInFlight, setActionInFlight] = useState(false);

  const [pendingAccept, setPendingAccept] = useState<QueueItem | null>(null);
  const [pendingReject, setPendingReject] = useState<QueueItem | null>(null);

  const load = useCallback(async () => {
    try {
      const resp = await fetch("/api/upgrades");
      if (!resp.ok) {
        setError(`API returned ${resp.status}`);
        return;
      }
      setData((await resp.json()) as QueueResponse);
      setError(null);
      setLastFetch(new Date());
    } catch (e) {
      setError(e instanceof Error ? e.message : "fetch failed");
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  async function performAction(item: QueueItem, action: "accept" | "reject", note?: string) {
    setActionInFlight(true);
    setActionError(null);
    try {
      const resp = await fetch(`/api/upgrades/${encodeURIComponent(item.id)}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: note || undefined }),
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        setActionError(`Action failed (${resp.status})${body.reason ? `: ${body.reason}` : ""}`);
        return;
      }
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setActionInFlight(false);
    }
  }

  const headerProps = {
    art: "upgrades" as const,
    title: "Upgrades",
    subtitle: "Review, approve, or dismiss proposed improvements to your system.",
    help: "Collects candidate improvements from your directives, corrections, upgrade scans, and nightly analysis.",
    techTitle: "Upgrade Queue & Self-Improvement Pipeline",
    techEyebrow: "Upgrades",
    techSections: [
      {
        heading: "Candidate Sources",
        body: "Unifies recommendations from user directives, harvested corrections (SatisfactionCapture.hook), Upgrade-skill scans, /algo runs, and nightly autonomous hypotheses.",
        mono: "MEMORY/UPGRADES/records/\nWISDOM/FRAMES/_hypotheses/",
      },
      {
        heading: "Acceptance & Ledger Linkage",
        body: "Accepting a patched candidate promotes the fixture, runs the regression suite, and automatically reverts on failure. Applied upgrades link to /ledger.",
        mono: "GET /api/upgrades\nPOST /api/upgrades/:id/{accept,reject}",
      },
    ],
    actions: (
      <span className="mono text-[12px] text-ink-3">
        {lastFetch ? `synced ${formatTimestamp(lastFetch.toISOString())}` : "syncing…"}
      </span>
    ),
  };

  if (data === null && !error) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="text-ink-3 text-[13px]">Loading upgrades…</div>
      </div>
    );
  }

  if (error) {
    return (
      <PageShell>
        <PageHeader {...headerProps} />
        <EmptyState
          title="Upgrades API not reachable"
          hint={<span className="mono">{error}</span>}
        />
      </PageShell>
    );
  }

  const q = data!;
  const items =
    view === "recommended" ? q.recommended : view === "implemented" ? q.implemented : q.closed;

  const VIEWS: { id: ViewId; label: string; count: number }[] = [
    { id: "recommended", label: "Recommended", count: q.stats.pending },
    { id: "implemented", label: "Implemented", count: q.stats.implemented },
    { id: "closed", label: "Rejected / Expired", count: q.stats.closed },
  ];

  const acceptDescription = pendingAccept
    ? pendingAccept.has_patch
      ? "Accept AND APPLY this patch? The fixture will be promoted and the regression suite will run — everything reverts automatically if any test fails."
      : pendingAccept.source === "autonomous"
        ? "Graduate this autonomous hypothesis to its target frame?"
        : "Accept this upgrade? It moves to accepted and waits for implementation through the ledger flow."
    : "";

  return (
    <PageShell>
      <PageHeader {...headerProps} />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile
          label="Pending"
          value={q.stats.pending}
          dim={q.stats.pending > 0 ? "blue" : "ok"}
          tip="Candidate improvements awaiting your approval or dismissal."
        />
        <StatTile
          label="Implemented"
          value={q.stats.implemented}
          dim="ok"
          tip="Approved upgrades that have been applied and recorded to the Ledger."
        />
        <StatTile
          label="Closed"
          value={q.stats.closed}
          tip="Candidates that were rejected or expired before review."
        />
        <StatTile
          label="Active Sources"
          value={Object.keys(q.stats.by_source).length}
          tip="Distinct feedback and analysis streams contributing upgrade candidates."
        />
      </div>

      {actionError && (
        <Panel className="py-3 px-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[13px] text-ink-1">
            <Marker dim="err" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss error"
            className="text-ink-3 hover:text-ink-1 cursor-pointer"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </Panel>
      )}

      <TabBar
        tabs={VIEWS.map((v) => ({ id: v.id, label: v.label, hint: v.count }))}
        active={view}
        onChange={setView}
        right={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-3">
            {Object.entries(q.stats.by_source).map(([s, n]) => (
              <span key={s}>
                {SOURCE_LABEL[s] ?? s}: <span className="text-ink-2 mono">{n}</span>
              </span>
            ))}
          </span>
        }
      />

      {items.length === 0 ? (
        view === "recommended" ? (
          <EmptyStateGuide
            section="Upgrades"
            description="No pending upgrade candidates. Directives and corrections land here automatically; nightly analysis and upgrade scans add new candidates as opportunities arise."
            hideInterview
            daPromptExample="run an upgrade scan"
          />
        ) : (
          <EmptyState title={`Nothing ${view} yet`} />
        )
      ) : (
        <Panel className="p-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-line-2">
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Candidate" tip="Proposed improvement claim, evidence signal count, and expiry window." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Source" tip="Origin that surfaced this candidate (directive, correction, upgrade scan, /algo, or autonomous)." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Priority / Conf." tip="Confidence score (0–100%) estimating signal strength and readiness." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Target" tip="System surface or file area affected, and whether an auto-applicable patch is attached." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip
                      label={view === "recommended" ? "Created" : "Status"}
                      tip={
                        view === "recommended"
                          ? "Timestamp when this candidate entered the queue."
                          : "Final recorded disposition of this upgrade candidate."
                      }
                    />
                  </th>
                  <th className="py-2.5 px-4 text-right">
                    <ColumnTip label="Actions" tip="Approve, dismiss, or expand full evidence and proposed patch." align="right" />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-1">
                {items.map((item) => (
                  <UpgradeRow
                    key={item.id}
                    item={item}
                    view={view}
                    onAccept={(it) => {
                      if (!actionInFlight) setPendingAccept(it);
                    }}
                    onReject={(it) => {
                      if (!actionInFlight) setPendingReject(it);
                    }}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <ConfirmDialog
        open={pendingAccept !== null}
        title={pendingAccept?.source === "autonomous" ? "Graduate hypothesis?" : "Accept upgrade?"}
        description={acceptDescription}
        confirmLabel={pendingAccept?.source === "autonomous" ? "Graduate" : "Accept"}
        onConfirm={() => {
          if (!pendingAccept) return;
          const target = pendingAccept;
          setPendingAccept(null);
          void performAction(target, "accept");
        }}
        onCancel={() => setPendingAccept(null)}
      />

      <RejectDialog
        item={pendingReject}
        busy={actionInFlight}
        onConfirm={(note) => {
          if (!pendingReject) return;
          const target = pendingReject;
          setPendingReject(null);
          void performAction(target, "reject", note);
        }}
        onCancel={() => setPendingReject(null)}
      />
    </PageShell>
  );
}
