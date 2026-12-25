"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Check, Clock, KeyRound, Lock, RefreshCw, ShieldCheck, X } from "lucide-react";
import { ReportIssueLink, SecretReveal } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import type { ExportColumn } from "@/lib/export";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  TabBar,
  type Dim,
  type TechDetailSection,
} from "@/components/ui/chrome";

type ApprovalStatus = "pending" | "executing" | "approved" | "rejected" | "expired" | "failed";
type ApprovalTab = "pending" | "handled" | "expired";

interface PendingActionRecord {
  id: string;
  actionId: string;
  summary: string;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
  requestedBy: string;
  requestedVia: string;
  status: ApprovalStatus;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  hasUnrevealedSecret: boolean;
  secretLabel: string | null;
  secretSha256: string | null;
  secretRevealedAt: string | null;
}

interface CatalogActionInfo {
  id: string;
  title: string;
  description: string;
  category: string;
  reversible?: boolean;
  producesSecret?: boolean;
}

const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|apikey|api_key|key|cookie|authorization|verifier/i;

const VIA_LABELS: Record<string, string> = {
  mcp: "via: mcp",
  automation: "via: automation",
  ask: "via: ask",
  http: "via: http",
  token: "via: token",
};

const STATUS_META: Record<ApprovalStatus, { label: string; dim: Dim }> = {
  pending: { label: "Ventende", dim: "warn" },
  executing: { label: "Utfører", dim: "blue" },
  approved: { label: "Godkjent", dim: "ok" },
  rejected: { label: "Avvist", dim: "neutral" },
  expired: { label: "Utløpt", dim: "neutral" },
  failed: { label: "Feilet", dim: "err" },
};

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Menneskelig godkjenningsport",
    body: "Maskiner, MCP-klienter, automasjoner og AI kan kun foreslå handlinger merket confirm: true. Bare en interaktiv nettleserøkt med eiertilgang (og uten lesemodus) kan godkjenne eller avvise.",
    mono: "GET /api/approvals · POST /api/approvals/:id/approve · POST /api/approvals/:id/reject",
  },
  {
    heading: "Engangsvisning av hemmeligheter (SecretReveal)",
    body: "Når en godkjent handling utsteder en engangsnøkkel, krypteres den med AES-256-GCM og vises kun én gang via POST /api/approvals/:id/secret (Cache-Control: private, no-store, Referrer-Policy: no-referrer) før kryptert kopi slettes og bare SHA-256 bevares.",
    mono: "POST /api/approvals/:id/secret → 200 én gang, deretter 410 Gone",
  },
  {
    heading: "Utløpstid og atomisk låsing",
    body: "Alle ventende forespørsler utløper automatisk etter 72 timer og re-valideres atomisk under SQLite BEGIN IMMEDIATE før utførelse.",
  },
];

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("nb-NO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRemainingExpiry(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "Utløpt";
  const totalMins = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days}d ${remHours}t igjen`;
  }
  if (hours > 0) return `${hours}t ${mins}m igjen`;
  return `${Math.max(1, mins)}m igjen`;
}

function sanitizePreviewValue(key: string, val: unknown): string {
  if (SENSITIVE_KEY_RE.test(key)) return "[SKJULT]";
  if (val === null || val === undefined) return "—";
  if (typeof val === "string") {
    const cleaned = val.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    return cleaned.length > 240 ? `${cleaned.slice(0, 240)}…` : cleaned || "—";
  }
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    const json = JSON.stringify(val);
    return json.length > 240 ? `${json.slice(0, 240)}…` : json;
  } catch {
    return "[Objekt]";
  }
}

function resolveInitialTab(raw: string | null): ApprovalTab {
  if (raw === "handled" || raw === "behandlet") return "handled";
  if (raw === "expired" || raw === "utlopt") return "expired";
  return "pending";
}

function ApprovalsContent() {
  const searchParams = useSearchParams();
  const { readOnly } = useObserverMode();

  const [tab, setTab] = useState<ApprovalTab>(() => resolveInitialTab(searchParams.get("tab")));
  const [approvals, setApprovals] = useState<PendingActionRecord[]>([]);
  const [catalog, setCatalog] = useState<Record<string, CatalogActionInfo>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ dim: Dim; text: string } | null>(null);

  const fetchAll = useCallback(async () => {
    setError(null);
    try {
      const [listRes, actionsRes] = await Promise.all([
        fetch("/api/approvals?limit=200", { cache: "no-store" }),
        fetch("/api/approvals/actions", { cache: "no-store" }).catch(() => null),
      ]);
      if (!listRes.ok) throw new Error(`HTTP ${listRes.status}`);
      const listJson = (await listRes.json()) as { approvals?: PendingActionRecord[] };
      setApprovals(Array.isArray(listJson.approvals) ? listJson.approvals : []);

      if (actionsRes && actionsRes.ok) {
        const actionsJson = (await actionsRes.json()) as { actions?: CatalogActionInfo[] };
        const map: Record<string, CatalogActionInfo> = {};
        for (const a of actionsJson.actions ?? []) {
          map[a.id] = a;
        }
        setCatalog(map);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchAll();
    const timer = window.setInterval(() => {
      void fetchAll();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [fetchAll]);

  const grouped = useMemo(() => {
    const pending: PendingActionRecord[] = [];
    const handled: PendingActionRecord[] = [];
    const expired: PendingActionRecord[] = [];
    for (const item of approvals) {
      if (item.status === "pending") pending.push(item);
      else if (item.status === "expired") expired.push(item);
      else handled.push(item);
    }
    return { pending, handled, expired };
  }, [approvals]);

  const unrevealedCount = useMemo(
    () => approvals.filter((a) => a.hasUnrevealedSecret).length,
    [approvals],
  );

  const visibleItems = useMemo(() => {
    const source =
      tab === "pending"
        ? grouped.pending
        : tab === "handled"
          ? grouped.handled
          : grouped.expired;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return source;
    return source.filter((item) => {
      const info = catalog[item.actionId];
      const hay = [
        item.id,
        item.actionId,
        info?.title,
        item.summary,
        item.requestedBy,
        item.requestedVia,
        item.decisionNote,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [tab, grouped, searchQuery, catalog]);

  const handleDecision = async (item: PendingActionRecord, decision: "approve" | "reject") => {
    if (readOnly || busyId) return;
    setBusyId(item.id);
    setBanner(null);
    try {
      const note = (notes[item.id] ?? "").trim();
      const res = await fetch(`/api/approvals/${encodeURIComponent(item.id)}/${decision}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(note ? { note } : {}),
      });
      const payload = (await res.json().catch(() => null)) as {
        approval?: PendingActionRecord;
        message?: string;
      } | null;

      if (!res.ok) {
        throw new Error(payload?.message || `HTTP ${res.status}`);
      }

      const updated = payload?.approval;
      setNotes((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });

      if (decision === "approve") {
        if (updated?.hasUnrevealedSecret) {
          setTab("handled");
          setBanner({
            dim: "ok",
            text: `Handlingen «${item.actionId}» er godkjent og har utstedt en engangsnøkkel. Vis og kopier nøkkelen nedenfor under «Behandlet».`,
          });
        } else {
          setBanner({
            dim: updated?.status === "failed" ? "err" : "ok",
            text:
              updated?.status === "failed"
                ? `Handlingen «${item.actionId}» ble godkjent, men feilet under utførelse.`
                : `Handlingen «${item.actionId}» ble godkjent og utført.`,
          });
        }
      } else {
        setBanner({
          dim: "neutral",
          text: `Forespørselen «${item.actionId}» ble avvist.`,
        });
      }

      await fetchAll();
    } catch (e) {
      setBanner({
        dim: "err",
        text: `Handling mislyktes: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      setBusyId(null);
    }
  };

  const exportColumns = useMemo<ExportColumn<PendingActionRecord>[]>(
    () => [
      { key: "id", label: "ID" },
      { key: "actionId", label: "Handling" },
      { key: "status", label: "Status", get: (r) => STATUS_META[r.status]?.label ?? r.status },
      { key: "summary", label: "Oppsummering" },
      { key: "requestedVia", label: "Opprinnelse" },
      { key: "requestedBy", label: "Forespurt av" },
      { key: "createdAt", label: "Opprettet" },
      { key: "expiresAt", label: "Utløper" },
      { key: "decidedBy", label: "Behandlet av", get: (r) => r.decidedBy ?? "" },
      { key: "decidedAt", label: "Behandlet", get: (r) => r.decidedAt ?? "" },
      { key: "decisionNote", label: "Notat", get: (r) => r.decisionNote ?? "" },
    ],
    [],
  );

  return (
    <PageShell>
      <PageHeader
        art="security"
        title="Godkjenningskø"
        subtitle="Menneskelig bekreftelsesport for skrivende handlinger forespurt av AI, MCP og automasjoner."
        help="Ingen maskin eller agent kan godkjenne seg selv. Alle forespørsler utløper etter 72 timer og krever interaktiv nettleserøkt uten lesemodus."
        techTitle="Godkjenningskø og SecretReveal"
        techEyebrow="Styring og sikkerhet"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void fetchAll()}
              className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer print-hidden"
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
              <span>Oppdater</span>
            </button>
            <ExportMenu
              filename="lifeos-godkjenninger"
              title="Godkjenningslogg"
              filters={{ tab }}
              columns={exportColumns}
              rows={visibleItems}
            />
          </div>
        }
      />

      {readOnly && (
        <Panel dim="warn">
          <div className="flex items-start gap-2.5 text-[13px] text-ink-1">
            <Lock className="w-4 h-4 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden />
            <div>
              <div className="font-medium text-ink-1">Lesemodus er aktiv — godkjenninger er sperret</div>
              <p className="text-ink-2 mt-0.5">
                Godkjenn-, avvis- og engangsvisningsknapper er skjult mens lesemodus er på, og avvises med HTTP 403 på serveren.
              </p>
            </div>
          </div>
        </Panel>
      )}

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Kunne ikke hente godkjenningskøen: {error}
            </p>
            <ReportIssueLink fromPath="/approvals" errorTitle={`Godkjenningskø feilet: ${error}`} />
          </div>
        </Panel>
      )}

      {banner && (
        <Panel dim={banner.dim}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[13px] text-ink-1">
              <Marker dim={banner.dim} filled />
              <span>{banner.text}</span>
            </p>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer min-h-[40px] px-2"
            >
              Lukk
            </button>
          </div>
        </Panel>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile
          label="Ventende"
          value={grouped.pending.length}
          dim={grouped.pending.length > 0 ? "warn" : "ok"}
          sub="Utløper automatisk etter 72 timer"
        />
        <StatTile
          label="Behandlet"
          value={grouped.handled.length}
          dim="blue"
          sub={`${grouped.handled.filter((a) => a.status === "approved").length} godkjent · ${grouped.handled.filter((a) => a.status === "rejected").length} avvist`}
        />
        <StatTile
          label="Utløpt"
          value={grouped.expired.length}
          sub="Ikke behandlet innen 72t-fristen"
        />
        <StatTile
          label="Uåpnede nøkler"
          value={unrevealedCount}
          dim={unrevealedCount > 0 ? "warn" : "neutral"}
          sub="Engangshemmeligheter klare for én visning"
        />
      </div>

      <TabBar
        tabs={[
          { id: "pending", label: "Ventende", badge: grouped.pending.length },
          { id: "handled", label: "Behandlet", badge: grouped.handled.length },
          { id: "expired", label: "Utløpt", badge: grouped.expired.length },
        ]}
        active={tab}
        onChange={setTab}
        right={
          <input
            type="search"
            data-page-search=""
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Søk i handling eller oppsummering…"
            aria-label="Søk i godkjenninger"
            className="px-3 py-1.5 min-h-[40px] w-full sm:w-64 rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)] print-hidden"
          />
        }
      />

      {loading && approvals.length === 0 ? (
        <Panel>
          <div className="py-8 text-center text-[13px] text-ink-3">Laster godkjenningskø…</div>
        </Panel>
      ) : visibleItems.length === 0 ? (
        <Panel>
          <EmptyState
            title={
              tab === "pending"
                ? "Ingen ventende godkjenninger"
                : tab === "handled"
                  ? "Ingen behandlede forespørsler ennå"
                  : "Ingen utløpte forespørsler"
            }
            hint={
              tab === "pending"
                ? "Når AI Spør-panelet, MCP eller en automasjon ber om en bekreftelsespliktig handling, dukker den opp her."
                : "Prøv en annen fane eller tøm søkefeltet."
            }
          />
        </Panel>
      ) : (
        <div className="flex flex-col gap-4">
          {visibleItems.map((item) => {
            const st = STATUS_META[item.status] ?? { label: item.status, dim: "neutral" as Dim };
            const actionMeta = catalog[item.actionId];
            const payloadEntries = Object.entries(item.payload ?? {});
            const isPending = item.status === "pending";
            const isBusy = busyId === item.id;
            const viaLabel = VIA_LABELS[item.requestedVia] ?? `via: ${item.requestedVia}`;
            const resultMsg =
              item.result && typeof item.result.message === "string"
                ? item.result.message
                : null;

            return (
              <Panel
                key={item.id}
                dim={item.hasUnrevealedSecret ? "warn" : st.dim}
                className="flex flex-col gap-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Pill dim={st.dim}>{st.label}</Pill>
                      <span className="mono text-[12px] text-ink-1 break-all">{item.actionId}</span>
                      <Pill>{viaLabel}</Pill>
                      {item.hasUnrevealedSecret && (
                        <Pill dim="warn">Engangsnøkkel klar</Pill>
                      )}
                    </div>
                    <h2 className="text-[15px] font-medium text-ink-1 mt-2 break-words">
                      {item.summary}
                    </h2>
                    {actionMeta?.description && (
                      <p className="text-[13px] text-ink-2 mt-0.5 leading-relaxed">
                        {actionMeta.description}
                      </p>
                    )}
                  </div>

                  <div className="mono text-[12px] text-ink-3 flex flex-col items-start sm:items-end gap-0.5 shrink-0">
                    <span>Forespurt av: {item.requestedBy}</span>
                    <span>Opprettet: {formatDateTime(item.createdAt)}</span>
                    <span className="inline-flex items-center gap-1 text-ink-2">
                      <Clock className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                      {isPending
                        ? `Utløper ${formatDateTime(item.expiresAt)} (${formatRemainingExpiry(item.expiresAt)})`
                        : `Frist: ${formatDateTime(item.expiresAt)}`}
                    </span>
                  </div>
                </div>

                {/* Sanitized parameter preview */}
                {payloadEntries.length > 0 && (
                  <div className="rounded-[10px] border border-line-1 p-3.5 bg-[color:var(--surface-subtle)]">
                    <div className="label-caps text-ink-3 mb-2">Sanert parameterforhåndsvisning</div>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-[13px]">
                      {payloadEntries.map(([key, val]) => (
                        <div key={key} className="min-w-0">
                          <dt className="mono text-[12px] text-ink-3 break-all">{key}</dt>
                          <dd className="mono text-[12px] text-ink-1 break-words mt-0.5">
                            {sanitizePreviewValue(key, val)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}

                {/* Decision metadata for handled items */}
                {!isPending && (item.decidedBy || item.decisionNote || resultMsg) && (
                  <div className="rounded-[10px] border border-line-1 p-3.5 flex flex-col gap-1.5 text-[13px]">
                    {item.decidedBy && (
                      <div className="mono text-[12px] text-ink-2">
                        Behandlet av {item.decidedBy} · {formatDateTime(item.decidedAt)}
                      </div>
                    )}
                    {item.decisionNote && (
                      <div className="text-ink-1 break-words">Notat: {item.decisionNote}</div>
                    )}
                    {resultMsg && (
                      <div className="text-ink-2 break-words">Utfall: {resultMsg}</div>
                    )}
                  </div>
                )}

                {/* One-time SecretReveal (F-133) */}
                {item.hasUnrevealedSecret && (
                  readOnly ? (
                    <div className="rounded-[10px] border border-line-1 p-3.5 flex items-center gap-2 text-[13px] text-ink-2">
                      <KeyRound className="w-4 h-4 shrink-0" strokeWidth={1.5} aria-hidden />
                      <span>
                        Denne godkjenningen har en uåpnet engangshemmelighet ({item.secretLabel ?? "Engangsnøkkel"}). Avslutt lesemodus for å vise den.
                      </span>
                    </div>
                  ) : (
                    <SecretReveal
                      approvalId={item.id}
                      label={item.secretLabel ?? "Engangsnøkkel"}
                      onConsumed={() => void fetchAll()}
                    />
                  )
                )}

                {!item.hasUnrevealedSecret && item.secretRevealedAt && (
                  <div className="rounded-[10px] border border-line-1 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 mono text-[12px] text-ink-3">
                    <span className="inline-flex items-center gap-1.5">
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                      <span>
                        Engangshemmelighet ({item.secretLabel ?? "nøkkel"}) ble hentet og slettet {formatDateTime(item.secretRevealedAt)}
                      </span>
                    </span>
                    {item.secretSha256 && (
                      <span className="break-all">SHA-256: {item.secretSha256.slice(0, 16)}…</span>
                    )}
                  </div>
                )}

                {/* Interactive Approve / Reject controls (hidden in read-only mode) */}
                {isPending && (
                  readOnly ? (
                    <div className="pt-2 border-t border-line-1 flex items-center gap-2 mono text-[12px] text-ink-3">
                      <Lock className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                      <span>Godkjenn og avvis er skjult fordi lesemodus er aktiv.</span>
                    </div>
                  ) : (
                    <div className="pt-3 border-t border-line-1 flex flex-col sm:flex-row sm:items-center gap-3 print-hidden">
                      <input
                        type="text"
                        value={notes[item.id] ?? ""}
                        onChange={(e) =>
                          setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="Valgfritt begrunnelsesnotat…"
                        aria-label={`Notat for ${item.actionId}`}
                        maxLength={500}
                        className="flex-1 min-w-0 px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                      />
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(busyId)}
                          onClick={() => void handleDecision(item, "approve")}
                          className="inline-flex items-center gap-1.5 px-4 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer disabled:opacity-50"
                        >
                          <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                          <span>{isBusy ? "Utfører…" : "Godkjenn"}</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyId)}
                          onClick={() => void handleDecision(item, "reject")}
                          className="inline-flex items-center gap-1.5 px-4 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:text-ink-1 hover:border-[color:var(--err)] cursor-pointer disabled:opacity-50"
                        >
                          <X className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                          <span>Avvis</span>
                        </button>
                      </div>
                    </div>
                  )
                )}
              </Panel>
            );
          })}
        </div>
      )}

      {Object.keys(catalog).length > 0 && (
        <Panel>
          <PanelHeader
            title="Bekreftelsespliktige handlinger i katalogen"
            meta={`${Object.keys(catalog).length} handlinger`}
          />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {Object.values(catalog).map((act) => (
              <div
                key={act.id}
                className="rounded-[10px] border border-line-1 p-3.5 flex flex-col gap-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[14px] font-medium text-ink-1">{act.title}</span>
                  <div className="flex flex-wrap gap-1.5">
                    <Pill>{act.category}</Pill>
                    {act.producesSecret && <Pill dim="warn">Engangsnøkkel</Pill>}
                  </div>
                </div>
                <div className="mono text-[12px] text-ink-3 break-all">{act.id}</div>
                <p className="text-[13px] text-ink-2 leading-relaxed">{act.description}</p>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </PageShell>
  );
}

export default function ApprovalsPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="py-12 text-center text-[13px] text-ink-3">Laster godkjenningskø…</div>
        </PageShell>
      }
    >
      <ApprovalsContent />
    </Suspense>
  );
}
