"use client";

/**
 * Ledger — change-tracking and sanitized operational event log (F-139).
 * Data: GET /api/ledger (modules/ledger.ts) + GET /api/ops/events (modules/ops-events.ts).
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import {
  ColumnTip,
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  TabBar,
  dimStyle,
  type Dim,
} from "@/components/ui/chrome";

interface LedgerUpdateRow {
  timestamp: string;
  title: string;
  significance: string | null;
  change_type: string | null;
  version: string | null;
  files: number;
}

interface LedgerPayload {
  generated_at: string;
  versions: { lifeos: string | null; algorithm: string | null; system_prompt: string | null };
  registry: {
    last_updated: string | null;
    total_updates: number | null;
    recent: LedgerUpdateRow[];
  } | null;
  deploys: {
    ts: string;
    project: string;
    target: string;
    domain: string | null;
    sha: string | null;
    version: string | null;
    ok: boolean;
  }[];
  integrity: {
    last_run: { ts: string; exitCode: number; blocking: number; info?: number } | null;
    clean: boolean | null;
  };
  drift: { ts: string; count: number; tag: string } | null;
  errors: string[];
}

type OpsSeverity = "debug" | "info" | "warn" | "error";

interface OpsEventRow {
  id: number;
  ts: string;
  event_type: string;
  category: string;
  severity: OpsSeverity;
  actor: string | null;
  route: string | null;
  duration_ms: number | null;
  detail: Record<string, unknown> | null;
}

interface OpsEventCatalogEntry {
  category: string;
  defaultSeverity: OpsSeverity;
  description: string;
}

interface OpsEventsPayload {
  events: OpsEventRow[];
  count: number;
  catalog: Record<string, OpsEventCatalogEntry>;
}

const SIG_DIM: Record<string, Dim> = {
  critical: "err",
  major: "warn",
  moderate: "neutral",
  minor: "neutral",
  trivial: "neutral",
};

const SEV_DIM: Record<OpsSeverity, Dim> = {
  error: "err",
  warn: "warn",
  info: "blue",
  debug: "neutral",
};

function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("nb-NO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDetailPreview(detail: Record<string, unknown> | null): string {
  if (!detail) return "—";
  const entries = Object.entries(detail);
  if (entries.length === 0) return "—";
  return entries
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");
}

function resolveInitialTab(raw: string | null): "changes" | "ops" {
  if (raw === "ops" || raw === "driftslogg" || raw === "events") return "ops";
  return "changes";
}

function LedgerContent() {
  const searchParams = useSearchParams();
  const [tab, setTab] = useState<"changes" | "ops">(() =>
    resolveInitialTab(searchParams.get("tab")),
  );
  const [data, setData] = useState<LedgerPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [opsData, setOpsData] = useState<OpsEventsPayload | null>(null);
  const [opsError, setOpsError] = useState<string | null>(null);
  const [opsCategory, setOpsCategory] = useState<string>("all");
  const [opsSeverity, setOpsSeverity] = useState<string>("all");
  const [opsSearch, setOpsSearch] = useState<string>("");

  const fetchOpsEvents = useCallback(async () => {
    setOpsError(null);
    try {
      const res = await fetch("/api/ops/events?limit=200", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as OpsEventsPayload;
      setOpsData(json);
    } catch (e) {
      setOpsError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const load = () => {
      fetch("/api/ledger")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((j) => {
          if (alive) {
            setData(j);
            setError(null);
          }
        })
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
      void fetchOpsEvents();
    };
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [fetchOpsEvents]);

  const opsEvents = useMemo(() => opsData?.events ?? [], [opsData]);
  const opsCatalog = useMemo(() => opsData?.catalog ?? {}, [opsData]);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of Object.values(opsCatalog)) {
      if (!counts.has(entry.category)) counts.set(entry.category, 0);
    }
    for (const ev of opsEvents) {
      counts.set(ev.category, (counts.get(ev.category) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [opsCatalog, opsEvents]);

  const filteredOpsEvents = useMemo(() => {
    const q = opsSearch.trim().toLowerCase();
    return opsEvents.filter((ev) => {
      if (opsCategory !== "all" && ev.category !== opsCategory) return false;
      if (opsSeverity !== "all" && ev.severity !== opsSeverity) return false;
      if (!q) return true;
      const desc = opsCatalog[ev.event_type]?.description ?? "";
      const hay = [
        ev.event_type,
        ev.category,
        ev.severity,
        ev.actor,
        ev.route,
        desc,
        formatDetailPreview(ev.detail),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [opsEvents, opsCategory, opsSeverity, opsSearch, opsCatalog]);

  const opsColumns = useMemo<DataTableColumn<OpsEventRow>[]>(
    () => [
      {
        id: "ts",
        label: "Tidspunkt",
        sortType: "date",
        sortValue: (row) => row.ts,
        exportValue: (row) => row.ts,
        render: (row) => <span className="mono text-[12px] text-ink-3">{formatTs(row.ts)}</span>,
      },
      {
        id: "severity",
        label: "Nivå",
        sortType: "text",
        sortValue: (row) => row.severity,
        exportValue: (row) => row.severity,
        render: (row) => <Pill dim={SEV_DIM[row.severity] ?? "neutral"}>{row.severity}</Pill>,
      },
      {
        id: "category",
        label: "Kategori",
        sortType: "text",
        sortValue: (row) => row.category,
        exportValue: (row) => row.category,
        render: (row) => <Pill>{row.category}</Pill>,
      },
      {
        id: "event_type",
        label: "Hendelse",
        sortType: "text",
        sortValue: (row) => row.event_type,
        exportValue: (row) => row.event_type,
        render: (row) => {
          const desc = opsCatalog[row.event_type]?.description;
          return (
            <div className="min-w-0">
              <div className="mono text-[12px] text-ink-1 break-all">{row.event_type}</div>
              {desc && <div className="text-[12px] text-ink-3 mt-0.5 break-words">{desc}</div>}
            </div>
          );
        },
      },
      {
        id: "actor",
        label: "Aktør / Rute",
        sortType: "text",
        sortValue: (row) => row.route ?? row.actor ?? "",
        exportValue: (row) => [row.actor, row.route].filter(Boolean).join(" · "),
        render: (row) => (
          <div className="mono text-[12px] text-ink-2 min-w-0">
            {row.actor && <div className="break-all">{row.actor}</div>}
            {row.route && <div className="text-ink-3 break-all">{row.route}</div>}
            {!row.actor && !row.route && <span className="text-ink-3">—</span>}
          </div>
        ),
      },
      {
        id: "duration_ms",
        label: "Tid",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.duration_ms ?? -1,
        exportValue: (row) => row.duration_ms ?? "",
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 tabular-nums">
            {row.duration_ms !== null ? `${row.duration_ms} ms` : "—"}
          </span>
        ),
      },
      {
        id: "detail",
        label: "Sanerte detaljer",
        sortType: false,
        exportValue: (row) => formatDetailPreview(row.detail),
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 break-words">
            {formatDetailPreview(row.detail)}
          </span>
        ),
      },
    ],
    [opsCatalog],
  );

  const exportOpsColumns = useMemo<ExportColumn<OpsEventRow>[]>(
    () => [
      { key: "ts", label: "Tidspunkt" },
      { key: "severity", label: "Nivå" },
      { key: "category", label: "Kategori" },
      { key: "event_type", label: "Hendelse" },
      { key: "actor", label: "Aktør", get: (r) => r.actor ?? "" },
      { key: "route", label: "Rute", get: (r) => r.route ?? "" },
      { key: "duration_ms", label: "Varighet (ms)", get: (r) => r.duration_ms ?? "" },
      { key: "detail", label: "Detaljer", get: (r) => formatDetailPreview(r.detail) },
    ],
    [],
  );

  const exportUpdatesColumns = useMemo<ExportColumn<LedgerUpdateRow>[]>(
    () => [
      { key: "timestamp", label: "Timestamp" },
      { key: "significance", label: "Scope", get: (r) => r.significance ?? "" },
      { key: "title", label: "Update" },
      { key: "change_type", label: "Change Type", get: (r) => r.change_type ?? "" },
      { key: "version", label: "Version", get: (r) => r.version ?? "" },
      { key: "files", label: "Files" },
    ],
    [],
  );

  const headerProps = {
    art: "ledger" as const,
    title: "Ledger",
    subtitle: "Chronological record of system changes, version stamps, estate deploys, and sanitized operational events.",
    help: "Tracks active versions, integrity checks, file drift, recorded system edits, project deploys, and the sanitized Driftslogg (ops.sqlite).",
    techTitle: "Ledger, Integrity Audit & Driftslogg",
    techEyebrow: "Change Tracking & Ops Events",
    techSections: [
      {
        heading: "Ledger Data Source",
        body: "Polled every 60 seconds from the read-only ledger aggregator. Aggregates versions, update registry, integrity checks, drift, and deploy events.",
        mono: "GET /api/ledger · modules/ledger.ts",
      },
      {
        heading: "Driftslogg (ops-events)",
        body: "Sanitized system events stored in ops.sqlite with 90-day retention and automatic recursive redaction of secrets, tokens, emails, and query strings.",
        mono: "GET /api/ops/events?limit=200 · modules/ops-events.ts",
      },
      {
        heading: "Integrity & Drift",
        body: "Integrity shows whether the last automated system check exited cleanly with zero blocking errors. Drift counts files modified since the last recorded release tag.",
      },
    ],
    actions:
      tab === "ops" ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchOpsEvents()}
            className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer print-hidden"
          >
            <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
            <span>Oppdater</span>
          </button>
          <ExportMenu
            filename="lifeos-driftslogg"
            title="Driftslogg (ops.sqlite)"
            filters={{ category: opsCategory, severity: opsSeverity, search: opsSearch }}
            columns={exportOpsColumns}
            rows={filteredOpsEvents}
          />
        </div>
      ) : (
        <ExportMenu
          filename="lifeos-ledger-updates"
          title="Ledger System Updates"
          columns={exportUpdatesColumns}
          rows={data?.registry?.recent ?? []}
          label="Export"
        />
      ),
  };

  const integrityClean = data?.integrity?.clean;
  const driftCount = data?.drift?.count ?? 0;

  return (
    <PageShell>
      <PageHeader {...headerProps} />

      <TabBar
        tabs={[
          { id: "changes", label: "Changes & Deploys", badge: data?.registry?.recent?.length },
          { id: "ops", label: "Driftslogg", badge: opsEvents.length },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === "changes" && (
        <>
          {error ? (
            <Panel dim="err">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="flex items-center gap-2 text-[14px] text-ink-1">
                  <Marker dim="err" filled /> Ledger API unreachable: {error}
                </p>
                <ReportIssueLink fromPath="/ledger" errorTitle={`Ledger API error: ${error}`} />
              </div>
            </Panel>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
                <StatTile
                  label="LifeOS"
                  value={data?.versions?.lifeos ?? "—"}
                  tip="Current installed LifeOS core version."
                />
                <StatTile
                  label="Algorithm"
                  value={data?.versions?.algorithm ?? "—"}
                  tip="Current frozen version of the Algorithm doctrine."
                />
                <StatTile
                  label="Prompt"
                  value={data?.versions?.system_prompt ?? "—"}
                  tip="Current version of the core system prompt."
                />
                <StatTile
                  label="Updates"
                  value={data?.registry?.total_updates ?? "—"}
                  sub={data?.registry?.last_updated ? `last ${timeAgo(data.registry.last_updated)}` : undefined}
                  tip="Total system changes logged in the update registry."
                />
                <StatTile
                  label="Integrity"
                  value={integrityClean == null ? "—" : integrityClean ? "clean" : "blocked"}
                  dim={integrityClean == null ? "neutral" : integrityClean ? "ok" : "err"}
                  sub={data?.integrity?.last_run ? timeAgo(data.integrity.last_run.ts) : "no run recorded"}
                  tip="Result of the most recent automated system integrity verification."
                />
                <StatTile
                  label="Drift"
                  value={driftCount}
                  unit="files"
                  dim={driftCount >= 10 ? "warn" : "ok"}
                  sub={data?.drift?.tag ? `since ${data.drift.tag}` : undefined}
                  tip="Number of tracked files changed since the last tagged baseline."
                />
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <Panel className="p-0 overflow-hidden">
                  <div className="px-5 pt-4 pb-2">
                    <PanelHeader
                      title="System updates"
                      meta={data?.registry ? `latest ${data.registry.recent.length}` : undefined}
                      className="mb-1"
                    />
                  </div>
                  {data?.registry?.recent?.length ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left">
                        <thead>
                          <tr className="border-b border-line-2">
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Scope" tip="Change significance level (critical, major, moderate, minor, trivial)." />
                            </th>
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Update" tip="Summary of the system change and change type." />
                            </th>
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Version" tip="Version tag associated with this change and count of touched files." />
                            </th>
                            <th className="py-2.5 px-4 text-right">
                              <ColumnTip label="Timestamp" tip="How long ago this change was recorded." align="right" />
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line-1">
                          {data.registry.recent.map((u, i) => (
                            <tr key={i} className="hover:bg-[color:var(--surface-3)] transition-colors align-top">
                              <td className="py-2.5 px-4 whitespace-nowrap">
                                <Pill dim={SIG_DIM[u.significance ?? ""] ?? "neutral"}>
                                  {u.significance ?? "?"}
                                </Pill>
                              </td>
                              <td className="py-2.5 px-4 min-w-[180px]">
                                <div className="text-[13px] text-ink-1 break-words">{u.title}</div>
                                {u.change_type && (
                                  <div className="mono text-[12px] text-ink-3 mt-0.5">{u.change_type}</div>
                                )}
                              </td>
                              <td className="py-2.5 px-4 whitespace-nowrap mono text-[12px] text-ink-2">
                                <div>{u.version ? `v${u.version}` : "—"}</div>
                                {u.files ? <div className="text-ink-3">{u.files} files</div> : null}
                              </td>
                              <td className="py-2.5 px-4 text-right whitespace-nowrap mono text-[12px] text-ink-3">
                                {timeAgo(u.timestamp)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <EmptyState title="No registry entries readable" />
                  )}
                </Panel>

                <Panel className="p-0 overflow-hidden">
                  <div className="px-5 pt-4 pb-2">
                    <PanelHeader
                      title="Estate deploys"
                      meta={data ? `latest ${data.deploys.length}` : undefined}
                      className="mb-1"
                    />
                  </div>
                  {data?.deploys?.length ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left">
                        <thead>
                          <tr className="border-b border-line-2">
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Status" tip="Whether the gated deployment succeeded or failed." />
                            </th>
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Project" tip="Deployed project name and optional public domain." />
                            </th>
                            <th className="py-2.5 px-4">
                              <ColumnTip label="Target & Version" tip="Deployment environment plus release version or commit SHA." />
                            </th>
                            <th className="py-2.5 px-4 text-right">
                              <ColumnTip label="Timestamp" tip="How long ago the deployment completed." align="right" />
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line-1">
                          {data.deploys.map((d, i) => (
                            <tr key={i} className="hover:bg-[color:var(--surface-3)] transition-colors align-top">
                              <td className="py-2.5 px-4 whitespace-nowrap">
                                <Pill dim={d.ok ? "ok" : "err"}>{d.ok ? "ok" : "fail"}</Pill>
                              </td>
                              <td className="py-2.5 px-4 min-w-[160px]">
                                <div className="text-[13px] text-ink-1 break-words">{d.project}</div>
                                {d.domain && (
                                  <div className="mono text-[12px] text-ink-3 break-all mt-0.5">{d.domain}</div>
                                )}
                              </td>
                              <td className="py-2.5 px-4 whitespace-nowrap mono text-[12px] text-ink-2">
                                <div>{d.target}</div>
                                <div className="text-ink-3">
                                  {d.version ? `v${d.version}` : d.sha ? d.sha : "—"}
                                </div>
                              </td>
                              <td className="py-2.5 px-4 text-right whitespace-nowrap mono text-[12px] text-ink-3">
                                {timeAgo(d.ts)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <EmptyState
                      title="No deploy events yet"
                      hint="Every gated deploy records here automatically as projects ship."
                    />
                  )}
                </Panel>
              </div>
            </>
          )}
        </>
      )}

      {tab === "ops" && (
        <div className="flex flex-col gap-4">
          {opsError && (
            <Panel dim="err">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="flex items-center gap-2 text-[14px] text-ink-1">
                  <Marker dim="err" filled /> Kunne ikke hente driftsloggen: {opsError}
                </p>
                <ReportIssueLink fromPath="/ledger?tab=ops" errorTitle={`Driftslogg feilet: ${opsError}`} />
              </div>
            </Panel>
          )}

          <Panel>
            <PanelHeader
              title="Driftslogg (sanerte systemhendelser)"
              meta={`Viser ${filteredOpsEvents.length} av ${opsEvents.length} · 90 dagers retensjon`}
            />

            <div className="flex flex-col gap-3 mb-4 print-hidden">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  data-page-search=""
                  value={opsSearch}
                  onChange={(e) => setOpsSearch(e.target.value)}
                  placeholder="Søk i hendelse, aktør, rute eller detaljer…"
                  aria-label="Søk i driftslogg"
                  className="flex-1 min-w-[220px] px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                />
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrer på nivå">
                  {(["all", "error", "warn", "info", "debug"] as const).map((sev) => (
                    <button
                      key={sev}
                      type="button"
                      onClick={() => setOpsSeverity(sev)}
                      className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                      style={dimStyle("neutral", opsSeverity === sev)}
                    >
                      {sev === "all" ? "Alle nivåer" : sev}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrer på kategori">
                <button
                  type="button"
                  onClick={() => setOpsCategory("all")}
                  className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                  style={dimStyle("neutral", opsCategory === "all")}
                >
                  Alle kategorier ({opsEvents.length})
                </button>
                {categories.map(([cat, count]) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setOpsCategory(cat)}
                    className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer"
                    style={dimStyle("neutral", opsCategory === cat)}
                  >
                    {cat} ({count})
                  </button>
                ))}
              </div>
            </div>

            <DataTable
              columns={opsColumns}
              rows={filteredOpsEvents}
              rowKey={(row) => String(row.id)}
              getRowLabel={(row) => `${row.event_type} (${row.category})`}
              defaultSort={{ columnId: "ts", direction: "desc" }}
              exportFilename="lifeos-driftslogg"
              emptyLabel="Ingen driftshendelser samsvarer med gjeldende filter."
              ariaLabel="Tabell over sanerte driftshendelser"
            />
          </Panel>
        </div>
      )}
    </PageShell>
  );
}

export default function LedgerPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="py-12 text-center text-[13px] text-ink-3">Loading ledger…</div>
        </PageShell>
      }
    >
      <LedgerContent />
    </Suspense>
  );
}
