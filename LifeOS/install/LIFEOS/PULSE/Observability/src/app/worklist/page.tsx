"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Globe,
  KeyRound,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react";
import { DataTable, type DataTableColumn } from "@/components/controls";
import { ExportMenu } from "@/components/ExportMenu";
import {
  ConfirmDialog,
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  StatusBadge,
} from "@/components/ui/chrome";
import {
  IMPORTANCE_DIM,
  IMPORTANCE_LABELS,
  KIND_LABELS,
  STATUS_DIM,
  STATUS_LABELS,
  formatWishDate,
  formatWishDateTime,
  type WishImportance,
  type WishKind,
  type WishStatus,
} from "@/components/wishes/WishForm";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import type { ExportColumn } from "@/lib/export";
import { normalizeSearchText, safeLocalUrl } from "@/lib/palette/search-kit";
import { cn } from "@/lib/utils";

interface WorklistTask {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceKind: "wishes" | "work" | "upgrades" | "harness" | "remote";
  title: string;
  kind: string;
  importance: WishImportance;
  status: WishStatus;
  submittedAt: string | null;
  doneAt: string | null;
  url: string | null;
  remoteId?: string | number | null;
}

interface WorklistSourceStatus {
  id: string;
  name: string;
  kind: "local" | "remote";
  url?: string;
  enabled: boolean;
  hasToken?: boolean;
  status: "ok" | "unreachable" | "disabled";
  taskCount: number;
  lastOkAt: string | null;
  lastError: string | null;
}

interface WorklistApiResponse {
  tasks: WorklistTask[];
  sources: WorklistSourceStatus[];
  counts: {
    total: number;
    open: number;
    closed: number;
    local: number;
    remote: number;
  };
  filteredTotal: number;
  syncedAt: string;
}

interface WorklistSyncResult {
  sourcesSynced: number;
  pulledNew: number;
  pushedNew: number;
  prunedNotices: number;
  errors: Array<{ sourceId: string; direction: "pull" | "push"; reason: string }>;
}

const IMPORTANCE_ORDER: Record<string, number> = {
  kritisk: 0,
  viktig: 1,
  normal: 2,
  lav: 3,
};

const STATUS_ORDER: Record<string, number> = {
  new: 0,
  needs_answer: 1,
  in_progress: 2,
  done: 3,
  declined: 4,
};

function translateSourceError(reason: string | null | undefined): string {
  if (!reason) return "";
  switch (reason) {
    case "timeout":
      return "Tidsavbrudd ved henting";
    case "network_error":
      return "Nettverksfeil / utilgjengelig";
    case "redirect_blocked":
      return "Omdirigering blokkert";
    case "too_large":
      return "Svaret oversteg 1 MB-grensen";
    case "invalid_json":
    case "invalid_payload":
      return "Ugyldig svarformat fra kilde";
    case "not_https":
      return "Krever sikker https://-adresse";
    case "collector_failed":
      return "Lokal innsamling feilet";
    default:
      if (reason.startsWith("http_")) {
        return `HTTP-feil (${reason.slice(5)})`;
      }
      return reason;
  }
}

function isSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("https://")) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function validateRemoteUrlClient(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "Base-URL er påkrevd.";
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return "URL kan ikke inneholde mellomrom eller kontrolltegn.";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return "Kun sikre https://-adresser (f.eks. Tailscale HTTPS) er tillatt.";
    }
    if (parsed.username || parsed.password) {
      return "URL kan ikke inneholde innebygget brukernavn eller passord.";
    }
    if (!parsed.hostname) return "Mangler vertsnavn.";
    return null;
  } catch {
    return "Ugyldig https://-adresse.";
  }
}

function WorklistPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { observerMode, readOnly, isLocked } = useObserverMode();

  const [sourceFilter, setSourceFilter] = useState(searchParams.get("source") ?? "");
  const [statusFilter, setStatusFilter] = useState(searchParams.get("status") ?? "open");
  const [importanceFilter, setImportanceFilter] = useState(searchParams.get("importance") ?? "");
  const [searchQuery, setSearchQuery] = useState(searchParams.get("sok") ?? "");

  const [data, setData] = useState<WorklistApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [syncing, setSyncing] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [syncErrors, setSyncErrors] = useState<WorklistSyncResult["errors"]>([]);

  // External sources management state
  const [srcName, setSrcName] = useState("");
  const [srcId, setSrcId] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [srcToken, setSrcToken] = useState("");
  const [srcEnabled, setSrcEnabled] = useState(true);
  const [savingSource, setSavingSource] = useState(false);
  const [sourceMsg, setSourceMsg] = useState<string | null>(null);
  const [sourceErr, setSourceErr] = useState<string | null>(null);
  const [confirmRemoveSource, setConfirmRemoveSource] = useState<WorklistSourceStatus | null>(null);
  const [togglingSourceId, setTogglingSourceId] = useState<string | null>(null);

  const syncUrlParams = useCallback(
    (next: { source: string; status: string; importance: string; sok: string }) => {
      const qs = new URLSearchParams();
      if (next.source) qs.set("source", next.source);
      if (next.status && next.status !== "open") qs.set("status", next.status);
      if (next.importance) qs.set("importance", next.importance);
      if (next.sok.trim()) qs.set("sok", next.sok.trim());
      const str = qs.toString();
      router.replace(str ? `/worklist?${str}` : "/worklist", { scroll: false });
    },
    [router],
  );

  const loadWorklist = useCallback(async () => {
    if (observerMode) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (sourceFilter) qs.set("source", sourceFilter);
      if (statusFilter) qs.set("status", statusFilter);
      if (importanceFilter) qs.set("importance", importanceFilter);
      const url = qs.toString() ? `/api/worklist?${qs.toString()}` : "/api/worklist";
      const res = await fetch(url, { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as
        | (WorklistApiResponse & { message?: string })
        | null;
      if (!res.ok || !json) {
        setError(json?.message ?? `Kunne ikke hente arbeidsliste (HTTP ${res.status}).`);
        return;
      }
      setData(json);
    } catch {
      setError("Nettverksfeil ved henting av arbeidsliste.");
    } finally {
      setLoading(false);
    }
  }, [observerMode, sourceFilter, statusFilter, importanceFilter]);

  useEffect(() => {
    void loadWorklist();
  }, [loadWorklist]);

  // Client-side text filter (`sok`) preserving Norwegian æ/ø/å
  const visibleTasks = useMemo(() => {
    const tasks = data?.tasks ?? [];
    const normQuery = normalizeSearchText(searchQuery).trim();
    if (!normQuery) return tasks;
    const terms = normQuery.split(/\s+/).filter(Boolean);
    return tasks.filter((t) => {
      const hay = normalizeSearchText(
        `${t.id} ${t.title} ${t.sourceName} ${t.kind} ${STATUS_LABELS[t.status] ?? t.status}`,
      );
      return terms.every((term) => hay.includes(term));
    });
  }, [data?.tasks, searchQuery]);

  const remoteSources = useMemo(
    () => (data?.sources ?? []).filter((s) => s.kind === "remote"),
    [data?.sources],
  );

  const handleSyncNow = async () => {
    if (isLocked || syncing) return;
    setSyncing(true);
    setSyncFeedback(null);
    setSyncErrors([]);
    setError(null);
    try {
      const res = await fetch("/api/worklist/sync", { method: "POST" });
      const json = (await res.json().catch(() => null)) as
        | (WorklistSyncResult & { message?: string })
        | null;
      if (!res.ok || !json) {
        setError(json?.message ?? `Synkronisering feilet (HTTP ${res.status}).`);
        return;
      }
      setSyncErrors(json.errors ?? []);
      setSyncFeedback(
        `Synkroniserte ${json.sourcesSynced} eksterne ${json.sourcesSynced === 1 ? "kilde" : "kilder"}: ` +
          `${json.pulledNew} nye ferdigmeldinger hentet, ${json.pushedNew} sendt ut.`,
      );
      await loadWorklist();
    } catch {
      setError("Nettverksfeil under synkronisering.");
    } finally {
      setSyncing(false);
    }
  };

  const handleAddSource = async (e: FormEvent) => {
    e.preventDefault();
    if (isLocked || savingSource) return;
    setSourceErr(null);
    setSourceMsg(null);

    const cleanName = srcName.trim();
    if (!cleanName) {
      setSourceErr("Oppgi et navn på kilden.");
      return;
    }
    const urlError = validateRemoteUrlClient(srcUrl);
    if (urlError) {
      setSourceErr(urlError);
      return;
    }

    setSavingSource(true);
    try {
      const payload: Record<string, unknown> = {
        name: cleanName,
        url: srcUrl.trim(),
        enabled: srcEnabled,
      };
      if (srcId.trim()) payload.id = srcId.trim().toLowerCase();
      if (srcToken.trim()) payload.token = srcToken.trim();

      const res = await fetch("/api/worklist/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as {
        source?: { id: string; name: string };
        message?: string;
      } | null;
      if (!res.ok || !json?.source) {
        setSourceErr(json?.message ?? `Kunne ikke lagre ekstern kilde (HTTP ${res.status}).`);
        return;
      }
      setSourceMsg(`Ekstern kilde «${json.source.name}» (${json.source.id}) er lagret.`);
      setSrcName("");
      setSrcId("");
      setSrcUrl("");
      setSrcToken("");
      setSrcEnabled(true);
      await loadWorklist();
    } catch {
      setSourceErr("Nettverksfeil ved lagring av ekstern kilde.");
    } finally {
      setSavingSource(false);
    }
  };

  const handleToggleRemoteEnabled = async (src: WorklistSourceStatus) => {
    if (isLocked || !src.url || togglingSourceId) return;
    setTogglingSourceId(src.id);
    setSourceErr(null);
    setSourceMsg(null);
    try {
      // Omit `token` so the server preserves any existing encrypted Bearer token on disk.
      const res = await fetch("/api/worklist/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: src.id,
          name: src.name,
          url: src.url,
          enabled: !src.enabled,
        }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setSourceErr(json?.message ?? "Kunne ikke oppdatere kildestatus.");
        return;
      }
      setSourceMsg(
        src.enabled ? `Kilden «${src.name}» er pauset.` : `Kilden «${src.name}» er aktivert.`,
      );
      await loadWorklist();
    } catch {
      setSourceErr("Nettverksfeil ved oppdatering av kilde.");
    } finally {
      setTogglingSourceId(null);
    }
  };

  const handleDeleteSource = async () => {
    if (!confirmRemoveSource || isLocked) return;
    const target = confirmRemoveSource;
    setConfirmRemoveSource(null);
    setSourceErr(null);
    setSourceMsg(null);
    try {
      const res = await fetch(`/api/worklist/sources/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setSourceErr(json?.message ?? "Kunne ikke fjerne kilde.");
        return;
      }
      if (sourceFilter === target.id) {
        setSourceFilter("");
        syncUrlParams({ source: "", status: statusFilter, importance: importanceFilter, sok: searchQuery });
      }
      setSourceMsg(`Ekstern kilde «${target.name}» er fjernet.`);
      await loadWorklist();
    } catch {
      setSourceErr("Nettverksfeil ved fjerning av kilde.");
    }
  };

  const hasFilters = Boolean(
    sourceFilter || (statusFilter && statusFilter !== "open") || importanceFilter || searchQuery.trim(),
  );

  const resetFilters = () => {
    setSourceFilter("");
    setStatusFilter("open");
    setImportanceFilter("");
    setSearchQuery("");
    syncUrlParams({ source: "", status: "open", importance: "", sok: "" });
  };

  const columns = useMemo<DataTableColumn<WorklistTask>[]>(
    () => [
      {
        id: "title",
        label: "Oppgave",
        sortType: "text",
        accessor: (row) => row.title,
        render: (row) => {
          const localHref = row.url ? safeLocalUrl(row.url, "") : "";
          const remoteHttps = !localHref ? isSafeHttpsUrl(row.url) : null;

          return (
            <div className="flex flex-col gap-1 min-w-0 max-w-[460px]">
              {localHref ? (
                <Link
                  href={localHref}
                  className="text-[13px] font-medium text-ink-1 underline underline-offset-4 hover:opacity-80 break-words leading-snug"
                >
                  {row.title}
                </Link>
              ) : remoteHttps ? (
                <a
                  href={remoteHttps}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-start gap-1.5 text-[13px] font-medium text-ink-1 underline underline-offset-4 hover:opacity-80 break-words leading-snug"
                >
                  <span className="break-words">{row.title}</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.5} />
                </a>
              ) : (
                <span className="text-[13px] font-medium text-ink-1 break-words leading-snug">
                  {row.title}
                </span>
              )}
              <span className="mono text-[12px] text-ink-3 break-words">{row.id}</span>
            </div>
          );
        },
      },
      {
        id: "sourceName",
        label: "Kilde",
        sortType: "text",
        accessor: (row) => row.sourceName,
        render: (row) => (
          <Pill dim={row.sourceKind === "remote" ? "rhythms" : "blue"} showMarker>
            {row.sourceName}
          </Pill>
        ),
      },
      {
        id: "kind",
        label: "Type",
        sortType: "text",
        accessor: (row) => KIND_LABELS[row.kind as WishKind] ?? row.kind,
        render: (row) => <Pill>{KIND_LABELS[row.kind as WishKind] ?? row.kind}</Pill>,
      },
      {
        id: "importance",
        label: "Prioritet",
        sortType: "number",
        sortValue: (row) => IMPORTANCE_ORDER[row.importance] ?? 99,
        accessor: (row) => IMPORTANCE_LABELS[row.importance] ?? row.importance,
        render: (row) => (
          <span className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-1 whitespace-nowrap">
            <Marker dim={IMPORTANCE_DIM[row.importance] ?? "neutral"} />
            <span>{IMPORTANCE_LABELS[row.importance] ?? row.importance}</span>
          </span>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "number",
        sortValue: (row) => STATUS_ORDER[row.status] ?? 99,
        accessor: (row) => STATUS_LABELS[row.status] ?? row.status,
        render: (row) => (
          <StatusBadge dim={STATUS_DIM[row.status] ?? "neutral"}>
            {STATUS_LABELS[row.status] ?? row.status}
          </StatusBadge>
        ),
      },
      {
        id: "submittedAt",
        label: "Registrert",
        align: "right",
        sortType: "date",
        accessor: (row) => row.submittedAt,
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 tabular-nums whitespace-nowrap">
            {formatWishDate(row.submittedAt)}
          </span>
        ),
      },
      {
        id: "doneAt",
        label: "Ferdig",
        align: "right",
        sortType: "date",
        accessor: (row) => row.doneAt,
        render: (row) => (
          <span className="mono text-[12px] text-ink-3 tabular-nums whitespace-nowrap">
            {formatWishDate(row.doneAt)}
          </span>
        ),
      },
    ],
    [],
  );

  const exportColumns = useMemo<ExportColumn<WorklistTask>[]>(
    () => [
      { key: "id", label: "ID" },
      { key: "title", label: "Oppgave" },
      { key: "sourceName", label: "Kilde" },
      { key: "sourceKind", label: "Kildetype" },
      { key: "kind", label: "Type", get: (r) => KIND_LABELS[r.kind as WishKind] ?? r.kind },
      {
        key: "importance",
        label: "Prioritet",
        get: (r) => IMPORTANCE_LABELS[r.importance] ?? r.importance,
      },
      { key: "status", label: "Status", get: (r) => STATUS_LABELS[r.status] ?? r.status },
      { key: "submittedAt", label: "Registrert" },
      { key: "doneAt", label: "Ferdig" },
      { key: "url", label: "Lenke" },
    ],
    [],
  );

  return (
    <PageShell>
      <PageHeader
        title="Arbeidsliste"
        subtitle="Samlet prioritert arbeidsliste på tvers av lokale oppgaver (Endringsønsker, Work, Upgrades, Harness) og konfigurerte eksterne HTTPS/Tailscale-kilder."
        actions={
          <>
            {!isLocked && (
              <ExportMenu
                filename="arbeidsliste"
                title="Arbeidsliste"
                filters={{ source: sourceFilter, status: statusFilter, importance: importanceFilter, sok: searchQuery }}
                columns={exportColumns}
                rows={visibleTasks}
                disabled={visibleTasks.length === 0}
              />
            )}
            {!observerMode && (
              <button
                type="button"
                disabled={loading}
                onClick={() => void loadWorklist()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>Oppdater</span>
              </button>
            )}
            {!isLocked && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void handleSyncNow()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.08em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>{syncing ? "Synker…" : "Synk nå"}</span>
              </button>
            )}
          </>
        }
      />

      {observerMode ? (
        <Panel dim="warn">
          <div className="flex items-start gap-3">
            <Lock className="w-5 h-5 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
            <div className="flex flex-col gap-1.5 min-w-0">
              <h2 className="panel-title text-ink-1">Arbeidslisten er skjult i Observer-modus</h2>
              <p className="m-0 text-[14px] text-ink-2 leading-relaxed">
                Arbeidslisten samler oppgaver fra krypterte endringsønsker og eksterne kilder, og er
                derfor deaktivert mens Observer-modus er aktiv.
              </p>
            </div>
          </div>
        </Panel>
      ) : (
        <>
          {readOnly && (
            <Panel dim="warn" className="p-4">
              <div className="flex items-center gap-2.5 text-[13px] text-ink-1">
                <Lock className="w-4 h-4 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden="true" />
                <span>
                  Lesemodus er aktiv: du kan lese arbeidslisten, men synkronisering, eksport og
                  endring av eksterne kilder er sperret.
                </span>
              </div>
            </Panel>
          )}

          {/* Sync result feedback */}
          {syncFeedback && (
            <div
              role="status"
              aria-live="polite"
              className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 flex flex-col gap-1.5"
              style={{
                borderLeftColor: syncErrors.length > 0 ? "var(--warn)" : "var(--ok)",
                borderLeftWidth: "2px",
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Check className="w-4 h-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>{syncFeedback}</span>
              </span>
              {syncErrors.length > 0 && (
                <ul className="list-disc pl-6 m-0 mono text-[12px] text-ink-2">
                  {syncErrors.map((err, i) => (
                    <li key={`${err.sourceId}-${err.direction}-${i}`}>
                      {err.sourceId} ({err.direction === "pull" ? "henting" : "utsending"}):{" "}
                      {translateSourceError(err.reason)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {error && (
            <Panel dim="err">
              <p className="m-0 text-[14px] text-ink-1 leading-relaxed">{error}</p>
            </Panel>
          )}

          {/* Summary KPI tiles */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <StatTile
              label="Åpne oppgaver"
              value={data?.counts.open ?? 0}
              dim="blue"
              sub={`av ${data?.counts.total ?? 0} totalt`}
            />
            <StatTile
              label="Lukkede"
              value={data?.counts.closed ?? 0}
              dim="ok"
              sub="Ferdige og avslåtte"
            />
            <StatTile
              label="Lokale kilder"
              value={data?.counts.local ?? 0}
              sub="Ønsker, Work, Upgrades, Harness"
            />
            <StatTile
              label="Eksterne kilder"
              value={data?.counts.remote ?? 0}
              dim="rhythms"
              sub={
                data?.syncedAt
                  ? `Hentet ${formatWishDateTime(data.syncedAt)}`
                  : `${remoteSources.length} konfigurert`
              }
            />
          </div>

          {/* Fail-soft source status cards */}
          <Panel>
            <PanelHeader
              title="Kilder og status"
              meta="Klikk en kilde for å filtrere · eksterne kilder feiler mykt"
            />
            {loading && !data ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="skeleton h-24" />
                <div className="skeleton h-24" />
                <div className="skeleton h-24" />
                <div className="skeleton h-24" />
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                {(data?.sources ?? []).map((src) => {
                  const selected = sourceFilter === src.id;
                  const statusDim =
                    src.status === "ok"
                      ? "ok"
                      : src.status === "unreachable"
                        ? "err"
                        : "neutral";
                  const statusText =
                    src.status === "ok"
                      ? "Klar"
                      : src.status === "unreachable"
                        ? "Utilgjengelig"
                        : "Avslått";

                  return (
                    <button
                      key={src.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        const nextSource = selected ? "" : src.id;
                        setSourceFilter(nextSource);
                        syncUrlParams({
                          source: nextSource,
                          status: statusFilter,
                          importance: importanceFilter,
                          sok: searchQuery,
                        });
                      }}
                      className={cn(
                        "text-left p-3.5 min-h-[44px] rounded-[10px] border flex flex-col gap-2 cursor-pointer min-w-0",
                        selected
                          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                          : "border-[color:var(--border)] bg-[color:var(--surface)] hover:border-[color:var(--primary)]",
                      )}
                      style={
                        src.status === "unreachable"
                          ? { borderLeftColor: "var(--err)", borderLeftWidth: "2px" }
                          : undefined
                      }
                    >
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <span className="inline-flex items-center gap-1.5 text-[14px] font-medium text-ink-1 break-words min-w-0">
                          {src.kind === "remote" ? (
                            <Globe className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
                          ) : (
                            <Layers className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
                          )}
                          <span className="break-words">{src.name}</span>
                        </span>
                        <StatusBadge dim={statusDim}>{statusText}</StatusBadge>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 mono text-[12px] text-ink-2 tabular-nums">
                        <span>{src.kind === "remote" ? "Ekstern" : "Lokal"}</span>
                        <span>
                          {src.taskCount} {src.taskCount === 1 ? "oppgave" : "oppgaver"}
                        </span>
                      </div>

                      {src.lastError && (
                        <div className="flex items-start gap-1.5 text-[12px] text-ink-2 leading-snug break-words">
                          <AlertTriangle
                            className="w-3.5 h-3.5 shrink-0 mt-0.5"
                            style={{ color: "var(--err)" }}
                            strokeWidth={1.5}
                          />
                          <span>{translateSourceError(src.lastError)}</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* Filter bar */}
          <Panel>
            <PanelHeader
              title="Filter"
              meta={`Viser ${visibleTasks.length} oppgaver`}
              actions={
                hasFilters ? (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span>Nullstill filter</span>
                  </button>
                ) : undefined
              }
            />

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="worklist-filter-sok" className="label-caps text-ink-3">
                  Søk (/)
                </label>
                <div className="relative flex items-center">
                  <Search
                    className="w-3.5 h-3.5 text-ink-3 absolute left-3 pointer-events-none"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <input
                    id="worklist-filter-sok"
                    data-page-search=""
                    type="search"
                    value={searchQuery}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSearchQuery(val);
                      syncUrlParams({
                        source: sourceFilter,
                        status: statusFilter,
                        importance: importanceFilter,
                        sok: val,
                      });
                    }}
                    placeholder="Søk i oppgaver, ID, kilde…"
                    className="w-full min-h-[40px] pl-9 pr-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="worklist-filter-source" className="label-caps text-ink-3">
                  Kilde
                </label>
                <select
                  id="worklist-filter-source"
                  value={sourceFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSourceFilter(val);
                    syncUrlParams({
                      source: val,
                      status: statusFilter,
                      importance: importanceFilter,
                      sok: searchQuery,
                    });
                  }}
                  className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                >
                  <option value="">Alle kilder</option>
                  {(data?.sources ?? []).map((src) => (
                    <option key={src.id} value={src.id}>
                      {src.name} ({src.taskCount})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="worklist-filter-status" className="label-caps text-ink-3">
                  Status
                </label>
                <select
                  id="worklist-filter-status"
                  value={statusFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    setStatusFilter(val);
                    syncUrlParams({
                      source: sourceFilter,
                      status: val,
                      importance: importanceFilter,
                      sok: searchQuery,
                    });
                  }}
                  className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                >
                  <option value="open">Åpne</option>
                  <option value="all">Alle</option>
                  <option value="closed">Lukkede</option>
                  <option value="new">Ny</option>
                  <option value="needs_answer">Trenger svar</option>
                  <option value="in_progress">Under arbeid</option>
                  <option value="done">Ferdig</option>
                  <option value="declined">Avslått</option>
                </select>
              </div>

              <div className="flex flex-col gap-1.5 min-w-0">
                <label htmlFor="worklist-filter-priority" className="label-caps text-ink-3">
                  Prioritet
                </label>
                <select
                  id="worklist-filter-priority"
                  value={importanceFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    setImportanceFilter(val);
                    syncUrlParams({
                      source: sourceFilter,
                      status: statusFilter,
                      importance: val,
                      sok: searchQuery,
                    });
                  }}
                  className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                >
                  <option value="">Alle prioriteter</option>
                  <option value="kritisk">Kritisk</option>
                  <option value="viktig">Viktig</option>
                  <option value="normal">Normal</option>
                  <option value="lav">Lav</option>
                </select>
              </div>
            </div>
          </Panel>

          {/* Worklist DataTable */}
          <Panel>
            <PanelHeader
              title="Oppgaver"
              meta="j/k naviger · Enter/o åpne lenke"
            />
            {loading && !data ? (
              <div className="flex flex-col gap-3 py-6">
                <div className="skeleton skeleton-line" />
                <div className="skeleton skeleton-line medium" />
                <div className="skeleton skeleton-line short" />
              </div>
            ) : visibleTasks.length === 0 ? (
              <EmptyState
                title="Ingen oppgaver i valgt filter"
                hint={
                  hasFilters
                    ? "Prøv å bytte status til «Alle» eller nullstill filtrene."
                    : "Ingen åpne oppgaver akkurat nå."
                }
                action={
                  hasFilters ? (
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                    >
                      Nullstill filter
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <DataTable
                columns={columns}
                rows={visibleTasks}
                rowKey={(row) => row.id}
                getRowLabel={(row) => `${row.sourceName}: ${row.title}`}
                defaultSort={null}
                ariaLabel="Samlet arbeidsliste"
              />
            )}
          </Panel>

          {/* Manage external HTTPS/Tailscale sources (hidden in read-only / Observer mode) */}
          {!isLocked && (
            <Panel>
              <PanelHeader
                title="Eksterne arbeidsliste-kilder"
                meta="HTTPS/Tailscale · Bearer-token krypteres lokalt"
              />

              {sourceMsg && (
                <div
                  role="status"
                  aria-live="polite"
                  className="mb-4 px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-1"
                  style={{ borderLeftColor: "var(--ok)", borderLeftWidth: "2px" }}
                >
                  {sourceMsg}
                </div>
              )}

              {sourceErr && (
                <div
                  role="alert"
                  className="mb-4 px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed break-words"
                  style={{ borderLeftColor: "var(--err)", borderLeftWidth: "2px" }}
                >
                  {sourceErr}
                </div>
              )}

              {remoteSources.length === 0 ? (
                <div className="mb-5">
                  <EmptyState
                    inline
                    title="Ingen eksterne kilder konfigurert"
                    hint="Legg til en annen Pulse-instans eller HTTPS-tjeneste over Tailscale for toveis ferdigsynk."
                  />
                </div>
              ) : (
                <ul className="flex flex-col gap-2.5 list-none p-0 m-0 mb-5">
                  {remoteSources.map((src) => (
                    <li
                      key={src.id}
                      className="flex flex-wrap items-start justify-between gap-3 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]"
                    >
                      <div className="flex flex-col gap-1 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-medium text-ink-1 break-words">
                            {src.name}
                          </span>
                          <span className="mono text-[12px] text-ink-3">({src.id})</span>
                          <StatusBadge
                            dim={
                              src.status === "ok"
                                ? "ok"
                                : src.status === "unreachable"
                                  ? "err"
                                  : "neutral"
                            }
                          >
                            {src.status === "ok"
                              ? "Klar"
                              : src.status === "unreachable"
                                ? "Utilgjengelig"
                                : "Avslått"}
                          </StatusBadge>
                          {src.hasToken && (
                            <Pill>
                              <KeyRound className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                              <span>Token lagret</span>
                            </Pill>
                          )}
                        </div>
                        {src.url && (
                          <span className="mono text-[12px] text-ink-2 break-words">{src.url}</span>
                        )}
                        <span className="mono text-[12px] text-ink-3 tabular-nums">
                          {src.lastOkAt
                            ? `Sist OK ${formatWishDateTime(src.lastOkAt)}`
                            : "Ikke kontaktet ennå"}
                          {src.lastError ? ` · Feil: ${translateSourceError(src.lastError)}` : ""}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={togglingSourceId === src.id}
                          onClick={() => void handleToggleRemoteEnabled(src)}
                          className="px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer disabled:opacity-50"
                        >
                          {src.enabled ? "Pause" : "Aktiver"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveSource(src)}
                          aria-label={`Fjern kilde ${src.name}`}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                          <span>Fjern</span>
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <form
                onSubmit={handleAddSource}
                className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-4"
              >
                <div className="flex items-center gap-2">
                  <Plus className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <h3 className="panel-title text-ink-1">Legg til ekstern kilde</h3>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="wl-src-name" className="label-caps text-ink-2">
                      Navn
                    </label>
                    <input
                      id="wl-src-name"
                      type="text"
                      required
                      maxLength={100}
                      value={srcName}
                      onChange={(e) => setSrcName(e.target.value)}
                      placeholder="F.eks. Prosjekt-node"
                      className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="wl-src-id" className="label-caps text-ink-2">
                      Kilde-ID (valgfritt)
                    </label>
                    <input
                      id="wl-src-id"
                      type="text"
                      maxLength={48}
                      value={srcId}
                      onChange={(e) => setSrcId(e.target.value)}
                      placeholder="Utledes fra navn hvis tom"
                      className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="wl-src-url" className="label-caps text-ink-2">
                      Base-URL (strengt https://)
                    </label>
                    <input
                      id="wl-src-url"
                      type="url"
                      required
                      value={srcUrl}
                      onChange={(e) => setSrcUrl(e.target.value)}
                      placeholder="https://pulse-node.example.com:31337"
                      className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor="wl-src-token" className="label-caps text-ink-2">
                      Bearer-token (valgfritt)
                    </label>
                    <input
                      id="wl-src-token"
                      type="password"
                      autoComplete="off"
                      value={srcToken}
                      onChange={(e) => setSrcToken(e.target.value)}
                      placeholder="Lagres kryptert lokalt (AES-256-GCM)"
                      className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-2 text-[13px] text-ink-1 min-h-[40px] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={srcEnabled}
                      onChange={(e) => setSrcEnabled(e.target.checked)}
                    />
                    <span>Aktiv ved opprettelse</span>
                  </label>

                  <button
                    type="submit"
                    disabled={savingSource}
                    className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.08em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    {savingSource ? "Lagrer…" : "Lagre kilde"}
                  </button>
                </div>
              </form>
            </Panel>
          )}

          <ConfirmDialog
            open={Boolean(confirmRemoveSource)}
            title="Fjerne ekstern arbeidsliste-kilde?"
            description={
              confirmRemoveSource
                ? `Kilden «${confirmRemoveSource.name}» (${confirmRemoveSource.id}) og lagret token slettes lokalt.`
                : ""
            }
            confirmLabel="Fjern kilde"
            cancelLabel="Avbryt"
            destructive
            onConfirm={handleDeleteSource}
            onCancel={() => setConfirmRemoveSource(null)}
          />
        </>
      )}
    </PageShell>
  );
}

export default function WorklistPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <PageHeader title="Arbeidsliste" subtitle="Laster arbeidsliste…" />
          <Panel>
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line medium" />
          </Panel>
        </PageShell>
      }
    >
      <WorklistPageInner />
    </Suspense>
  );
}
