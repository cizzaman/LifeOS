"use client";

/**
 * Custom Declarative Dashboards (`/dashboards` and `/dashboards?id=<uuid>`).
 *
 * Covers `F-113` – `F-119`:
 * - Overview mode with 5 starter templates, zero-query visual card signatures (`<ChartGlyph>`),
 *   favourites, inline rename, duplicate, delete, and personal-data-free JSON template import/export.
 * - Detail mode with period/cross-filter bar, up to 6 pages (`TabBar`), `grid`/`story` layout toggle,
 *   pinned automation draft banner (preview / publish / discard), verified stamp (`<AiMark>`),
 *   version history & restore drawer, "Gjør dette fast" link to `/automations?dashboard=<id>`,
 *   debounced client render telemetry, and full read-only mode protection.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileJson,
  History,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import {
  Breadcrumbs,
  ConfirmDialog,
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatusBadge,
  TabBar,
  TechDetailsModal,
  type TechDetailSection,
} from "@/components/ui/chrome";
import { AiMark, PeriodStep, ReportIssueLink } from "@/components/controls";
import { ChartGlyph } from "@/components/viz";
import { ExportMenu } from "@/components/ExportMenu";
import { downloadBlob, sanitizeFilename, type ExportColumn } from "@/lib/export";
import {
  DashboardCard,
  glyphKindForCard,
  type CardTelemetryEvent,
  type CrossFilterSelection,
  type DashboardCardSpec,
  type DashboardDetailRecord,
  type DashboardLayout,
  type DashboardOperation,
  type DashboardPeriod,
  type DashboardSummaryRecord,
  type DashboardTemplateSummary,
  type DashboardVersionRecord,
  type SourceQueryResult,
} from "@/components/dashboards/DashboardCard";
import { DashboardEditorModal } from "@/components/dashboards/DashboardEditorModal";

const DASHBOARD_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Deklarativ lagring og atomiske operasjoner",
    body: "Alle egne dashbord lagres lokalt i ai-studio.sqlite (WAL + BEGIN IMMEDIATE). Endringer går utelukkende gjennom det atomiske operasjonsspråket POST /api/dashboards/:id/operations (opptil 6 sider, 12 kort per side, 24 operasjoner per transaksjon).",
  },
  {
    heading: "Utkast-pinning og versjonshistorikk",
    body: "Hver lagring tar full snapshot i dashboard_versions med forfatter (user, ai eller automation). Automatiske oppdateringer skrives alltid til draft_spec_json så publisert visning aldri overskrives stille.",
  },
  {
    heading: "Datagrunnlag og personvern",
    body: "Oversikten gjør 0 live spørringer ved listing og tegner kort-signaturen fra lagret spesifikasjon. Eksporterte JSON-maler renses for persondata og støtter kun godkjente read-only Pulse-kilder.",
  },
];

const QUICK_PERIODS: Array<{ id: DashboardPeriod; label: string }> = [
  { id: "7d", label: "7 dager" },
  { id: "30d", label: "30 dager" },
  { id: "90d", label: "90 dager" },
  { id: "ytd", label: "Hittil i år" },
];

const SPAN_CLASS_MAP: Record<number, string> = {
  1: "lg:col-span-3",
  2: "lg:col-span-3",
  3: "lg:col-span-3",
  4: "lg:col-span-4",
  5: "lg:col-span-6",
  6: "lg:col-span-6",
  7: "lg:col-span-6",
  8: "lg:col-span-8",
  9: "lg:col-span-8",
  10: "lg:col-span-12",
  11: "lg:col-span-12",
  12: "lg:col-span-12",
};

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat("nb-NO", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

function DashboardSignatureStrip({
  signature,
}: {
  signature: DashboardSummaryRecord["signature"];
}) {
  const cards = signature.cards.slice(0, 8);
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label={`Signatur: ${signature.cardCount} kort`}>
      {cards.length === 0 ? (
        <span className="mono text-[12px] text-ink-3">Tomt oppsett</span>
      ) : (
        cards.map((c) => (
          <span
            key={c.id}
            title={`${c.kind} (${c.sourceType})`}
            className="inline-flex items-center px-1.5 py-1 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)]"
          >
            <ChartGlyph kind={glyphKindForCard(c.kind)} size="sm" />
          </span>
        ))
      )}
      {signature.cards.length > 8 && (
        <span className="mono text-[12px] text-ink-3">+{signature.cards.length - 8}</span>
      )}
    </div>
  );
}

// ── Overview Mode (no `?id=`) ────────────────────────────────────────────────

function DashboardsOverview({
  readOnly,
  onOpenDashboard,
}: {
  readOnly: boolean;
  onOpenDashboard: (id: string) => void;
}) {
  const [dashboards, setDashboards] = useState<DashboardSummaryRecord[]>([]);
  const [templates, setTemplates] = useState<DashboardTemplateSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [onlyStarred, setOnlyStarred] = useState(false);

  // Inline rename
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<DashboardSummaryRecord | null>(null);

  // JSON template import modal
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importTitle, setImportTitle] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/dashboards", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        dashboards?: DashboardSummaryRecord[];
        templates?: DashboardTemplateSummary[];
      };
      setDashboards(Array.isArray(json.dashboards) ? json.dashboards : []);
      setTemplates(Array.isArray(json.templates) ? json.templates : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke laste dashbord.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const filteredDashboards = useMemo(() => {
    const q = search.trim().toLowerCase();
    return dashboards.filter((d) => {
      if (onlyStarred && !d.starred) return false;
      if (!q) return true;
      return (
        d.title.toLowerCase().includes(q) ||
        (d.description ?? "").toLowerCase().includes(q) ||
        d.layout.toLowerCase().includes(q)
      );
    });
  }, [dashboards, search, onlyStarred]);

  const handleCreateFromTemplate = async (templateId: string) => {
    if (readOnly) return;
    setBusyId(`tpl:${templateId}`);
    setError(null);
    try {
      const res = await fetch("/api/dashboards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ templateId }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? `Kunne ikke opprette dashbord (HTTP ${res.status}).`);
        return;
      }
      onOpenDashboard(json.dashboard.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nettverksfeil ved oppretting.");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleStar = async (dash: DashboardSummaryRecord) => {
    if (readOnly) return;
    setBusyId(dash.id);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dash.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ starred: !dash.starred }),
      });
      if (res.ok) {
        await loadList();
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleCommitRename = async (dash: DashboardSummaryRecord) => {
    if (readOnly) return;
    const clean = renameValue.trim();
    if (!clean || clean === dash.title) {
      setRenamingId(null);
      return;
    }
    setBusyId(dash.id);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dash.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: clean }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        setError(json?.message ?? "Kunne ikke gi dashbordet nytt navn.");
      } else {
        setRenamingId(null);
        setNotice(`Endret navn til «${clean}».`);
        await loadList();
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDuplicate = async (dash: DashboardSummaryRecord) => {
    if (readOnly) return;
    setBusyId(dash.id);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dash.id)}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Duplisering feilet.");
        return;
      }
      setNotice(`Dupliserte «${dash.title}».`);
      await loadList();
    } finally {
      setBusyId(null);
    }
  };

  const handleExportTemplateJson = async (dash: DashboardSummaryRecord) => {
    setBusyId(dash.id);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dash.id)}/export`, {
        cache: "no-store",
      });
      const json = (await res.json().catch(() => null)) as
        | { template?: unknown; message?: string }
        | null;
      if (!res.ok || !json?.template) {
        setError(json?.message ?? "Eksport av mal feilet.");
        return;
      }
      downloadBlob(
        JSON.stringify(json.template, null, 2),
        sanitizeFilename(`${dash.title}-mal`, "json"),
        "application/json;charset=utf-8",
      );
      setNotice(`Eksporterte persondatafri JSON-mal for «${dash.title}».`);
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || readOnly) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyId(target.id);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setError("Kunne ikke slette dashbordet.");
      } else {
        setNotice(`Slettet dashbordet «${target.title}».`);
        await loadList();
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    setImportError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(importText);
    } catch {
      setImportError("Teksten er ikke gyldig JSON.");
      return;
    }

    setImporting(true);
    try {
      const res = await fetch("/api/dashboards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          importJson: parsed,
          ...(importTitle.trim() ? { title: importTitle.trim() } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setImportError(json?.message ?? `Import avvist (HTTP ${res.status}).`);
        return;
      }
      setImportOpen(false);
      setImportText("");
      setImportTitle("");
      onOpenDashboard(json.dashboard.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Nettverksfeil ved import.");
    } finally {
      setImporting(false);
    }
  };

  const handleImportFile = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setImportText(reader.result);
        setImportError(null);
      }
    };
    reader.readAsText(file);
  };

  return (
    <PageShell>
      <PageHeader
        art="home"
        title="Egne dashbord"
        subtitle="Spørringsdrevne oversikter bygget på live Pulse-kilder, med versjoner, utkast og mal-deling."
        help="Lag egne dashbord fra startmaler eller importerte JSON-maler. Oversikten kjører 0 live spørringer ved listing."
        techTitle="Egne dashbord — Arkitektur"
        techEyebrow="Dashbord-motor"
        techSections={DASHBOARD_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadList()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>Oppdater</span>
            </button>

            {!readOnly && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setImportError(null);
                    setImportOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>Importer JSON-mal</span>
                </button>

                <button
                  type="button"
                  data-shortcut-new=""
                  disabled={busyId !== null}
                  onClick={() => void handleCreateFromTemplate("daily-pulse")}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer hover:opacity-90 disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>Nytt dashbord</span>
                </button>
              </>
            )}
          </div>
        }
      />

      {notice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
          style={{ borderLeft: "3px solid var(--ok)" }}
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Lukk melding"
            className="text-ink-3 hover:text-ink-1 cursor-pointer"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>
      )}

      {error && (
        <Panel style={{ borderLeft: "3px solid var(--err)" }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-ink-1 font-medium text-[14px]">
              <Marker dim="err" />
              <span>{error}</span>
            </div>
            <ReportIssueLink fromPath="/dashboards" errorTitle="Feil i dashbordoversikt" />
          </div>
        </Panel>
      )}

      {/* User's saved dashboards */}
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="panel-title text-ink-1">Mine dashbord</h2>
            <Pill dim="neutral">{dashboards.length} lagret</Pill>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              data-page-search=""
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filtrer dashbord…"
              aria-label="Filtrer dashbord"
              className="px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
            />
            <button
              type="button"
              aria-pressed={onlyStarred}
              onClick={() => setOnlyStarred((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border mono text-[12px] cursor-pointer",
                onlyStarred
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                  : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)]",
              )}
            >
              <Star className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>Favoritter</span>
            </button>
          </div>
        </div>

        {loading ? (
          <div className="mono text-[13px] text-ink-3 py-6">Laster dashbordoversikt…</div>
        ) : filteredDashboards.length === 0 ? (
          <EmptyState
            title={dashboards.length === 0 ? "Ingen egne dashbord ennå" : "Ingen treff i filteret"}
            hint={
              dashboards.length === 0
                ? "Velg en av de 5 startmalene nedenfor for å komme i gang med ett klikk."
                : "Prøv å fjerne søketekst eller favorittfilteret."
            }
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredDashboards.map((dash) => {
              const isRenaming = renamingId === dash.id;
              const isBusy = busyId === dash.id;
              return (
                <article
                  key={dash.id}
                  data-shortcut-row=""
                  data-shortcut-label={dash.title}
                  className="bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-4 flex flex-col gap-3 min-w-0"
                  style={{ boxShadow: "none" }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {isRenaming ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleCommitRename(dash);
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            type="text"
                            autoFocus
                            maxLength={140}
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            aria-label="Nytt dashbordnavn"
                            className="flex-1 min-w-0 px-2.5 py-1 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--surface)] text-[14px] text-ink-1"
                          />
                          <button
                            type="submit"
                            aria-label="Lagre navn"
                            className="inline-flex items-center justify-center w-8 h-8 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingId(null)}
                            aria-label="Avbryt omdøping"
                            className="inline-flex items-center justify-center w-8 h-8 rounded-[8px] border border-[color:var(--border)] text-ink-2 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                          </button>
                        </form>
                      ) : (
                        <Link
                          href={`/dashboards?id=${encodeURIComponent(dash.id)}`}
                          className="panel-title text-ink-1 hover:underline break-words block"
                        >
                          {dash.title}
                        </Link>
                      )}

                      {dash.description && (
                        <p className="text-[13px] text-ink-2 leading-relaxed mt-1 break-words">
                          {dash.description}
                        </p>
                      )}
                    </div>

                    {!readOnly && (
                      <button
                        type="button"
                        disabled={isBusy}
                        aria-pressed={dash.starred}
                        aria-label={dash.starred ? `Fjern favoritt ${dash.title}` : `Merk ${dash.title} som favoritt`}
                        onClick={() => void handleToggleStar(dash)}
                        className={cn(
                          "inline-flex items-center justify-center w-8 h-8 rounded-[10px] border shrink-0 cursor-pointer",
                          dash.starred
                            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                            : "border-[color:var(--border)] bg-transparent text-ink-3 hover:border-[color:var(--primary)] hover:text-ink-1",
                        )}
                      >
                        <Star
                          className="w-4 h-4"
                          strokeWidth={1.5}
                          fill={dash.starred ? "currentColor" : "none"}
                        />
                      </button>
                    )}
                  </div>

                  {/* Zero-query visual card signature (`F-117`) */}
                  <DashboardSignatureStrip signature={dash.signature} />

                  {/* Meta pills */}
                  <div className="flex flex-wrap items-center gap-2 mono text-[12px] text-ink-3">
                    <Pill dim="neutral">
                      {dash.signature.cardCount} kort · {dash.signature.pageCount}{" "}
                      {dash.signature.pageCount === 1 ? "side" : "sider"}
                    </Pill>
                    <Pill dim="neutral">{dash.layout}</Pill>
                    <Pill dim="neutral">v{dash.version}</Pill>
                    {dash.hasDraft && <StatusBadge dim="warn">Utkast</StatusBadge>}
                    {dash.verifiedAt && <AiMark status="approved" />}
                  </div>

                  <div className="mono text-[12px] text-ink-3">
                    Oppdatert {formatDateTime(dash.updatedAt)}
                  </div>

                  {/* Actions */}
                  <div className="mt-auto pt-3 border-t border-[color:var(--border)] flex flex-wrap items-center gap-1.5">
                    <Link
                      href={`/dashboards?id=${encodeURIComponent(dash.id)}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 no-underline hover:opacity-90"
                    >
                      Åpne
                    </Link>

                    {!readOnly && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setRenamingId(dash.id);
                            setRenameValue(dash.title);
                          }}
                          title="Gi nytt navn"
                          aria-label={`Gi nytt navn til ${dash.title}`}
                          className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleDuplicate(dash)}
                          title="Dupliser dashbord"
                          aria-label={`Dupliser ${dash.title}`}
                          className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleExportTemplateJson(dash)}
                          title="Eksporter som JSON-mal"
                          aria-label={`Eksporter JSON-mal for ${dash.title}`}
                          className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setDeleteTarget(dash)}
                          title="Slett dashbord"
                          aria-label={`Slett ${dash.title}`}
                          className="ml-auto inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* 5 LifeOS Starter Templates (`F-117`) */}
      <section className="flex flex-col gap-4 pt-2 border-t border-[color:var(--border)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="panel-title text-ink-1">Startmaler (5)</h2>
            <p className="text-[13px] text-ink-2 mt-0.5">
              Opprett et komplett, redigerbart dashbord med ett klikk — alle kort er koblet mot lokale Pulse-datakilder.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3.5">
          {templates.map((tpl) => {
            const creating = busyId === `tpl:${tpl.id}`;
            return (
              <Panel key={tpl.id} className="p-4 flex flex-col gap-3">
                <div className="min-w-0">
                  <div className="panel-title text-ink-1 break-words">{tpl.title}</div>
                  <p className="text-[13px] text-ink-2 leading-relaxed mt-1 break-words">
                    {tpl.description}
                  </p>
                </div>

                <DashboardSignatureStrip signature={tpl.signature} />

                <div className="mt-auto pt-2 flex items-center justify-between gap-2">
                  <span className="mono text-[12px] text-ink-3">
                    {tpl.signature.cardCount} kort · {tpl.layout}
                  </span>
                  {!readOnly && (
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void handleCreateFromTemplate(tpl.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                    >
                      <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>{creating ? "Oppretter…" : "Bruk mal"}</span>
                    </button>
                  )}
                </div>
              </Panel>
            );
          })}
        </div>
      </section>

      {/* Delete confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Slett dashbord"
        description={
          deleteTarget
            ? `Er du sikker på at du vil slette «${deleteTarget.title}» og all tilhørende versjons- og korthistorikk?`
            : ""
        }
        confirmLabel="Slett dashbord"
        cancelLabel="Avbryt"
        destructive
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* JSON template import modal */}
      <TechDetailsModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        wide
        eyebrow="Mal-deling uten persondata"
        title="Importer JSON-mal"
      >
        <form onSubmit={handleImportSubmit} className="flex flex-col gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="label-caps text-ink-2">Valgfri egen tittel</span>
              <input
                type="text"
                maxLength={140}
                value={importTitle}
                onChange={(e) => setImportTitle(e.target.value)}
                placeholder="Bruk tittel fra malen hvis tom"
                className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1"
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="label-caps text-ink-2">Last opp .json-fil</span>
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => handleImportFile(e.target.files?.[0] ?? null)}
                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2"
              />
            </label>
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="label-caps text-ink-2">JSON-spesifikasjon</span>
            <textarea
              rows={10}
              required
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder='{"format": "lifeos.dashboard.template.v1", "spec": { ... }}'
              className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1"
            />
          </label>

          {importError && (
            <div
              role="alert"
              className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
              style={{ borderLeft: "3px solid var(--err)" }}
            >
              {importError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setImportOpen(false)}
              className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] mono text-[12px] uppercase text-ink-2 cursor-pointer"
            >
              Avbryt
            </button>
            <button
              type="submit"
              disabled={importing}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer disabled:opacity-50"
            >
              <FileJson className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>{importing ? "Importerer…" : "Importer dashbord"}</span>
            </button>
          </div>
        </form>
      </TechDetailsModal>
    </PageShell>
  );
}

// ── Detail Mode (`?id=<uuid>`) ───────────────────────────────────────────────

function DashboardDetailView({
  dashboardId,
  readOnly,
  onNavigateDashboard,
  onBackToOverview,
}: {
  dashboardId: string;
  readOnly: boolean;
  onNavigateDashboard: (id: string) => void;
  onBackToOverview: () => void;
}) {
  const [dashboard, setDashboard] = useState<DashboardDetailRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [activePageId, setActivePageId] = useState<string>("");
  const [viewingDraft, setViewingDraft] = useState(false);
  const [period, setPeriod] = useState<DashboardPeriod>("30d");
  const [crossFilter, setCrossFilter] = useState<CrossFilterSelection | null>(null);

  const [cardResults, setCardResults] = useState<Record<string, SourceQueryResult>>({});
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryFetchedAt, setQueryFetchedAt] = useState<string | null>(null);
  const [queryNotice, setQueryNotice] = useState<string | null>(null);

  // Modals & drawers
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<DashboardCardSpec | null>(null);
  const [deleteCardTarget, setDeleteCardTarget] = useState<DashboardCardSpec | null>(null);

  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<DashboardVersionRecord[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);

  const [pagePromptMode, setPagePromptMode] = useState<"add" | "rename" | null>(null);
  const [pageNameInput, setPageNameInput] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  // Debounced render telemetry accumulator (`F-119`)
  const telemetryMapRef = useRef<Map<string, CardTelemetryEvent>>(new Map());
  const telemetryTimerRef = useRef<number | null>(null);

  const flushTelemetry = useCallback(() => {
    if (readOnly) return;
    const issues = Array.from(telemetryMapRef.current.values());
    if (issues.length === 0) return;
    telemetryMapRef.current.clear();
    const hasProblem = issues.some((i) => i.kind !== "drawn");
    void fetch(`/api/dashboards/${encodeURIComponent(dashboardId)}/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: hasProblem ? "issues" : "ok",
        issues,
      }),
    }).catch(() => {
      /* telemetry is best-effort */
    });
  }, [dashboardId, readOnly]);

  const handleCardTelemetry = useCallback(
    (event: CardTelemetryEvent) => {
      if (readOnly) return;
      telemetryMapRef.current.set(event.cardId, event);
      if (telemetryTimerRef.current !== null) {
        window.clearTimeout(telemetryTimerRef.current);
      }
      telemetryTimerRef.current = window.setTimeout(() => {
        telemetryTimerRef.current = null;
        flushTelemetry();
      }, 1200);
    },
    [flushTelemetry, readOnly],
  );

  useEffect(() => {
    return () => {
      if (telemetryTimerRef.current !== null) {
        window.clearTimeout(telemetryTimerRef.current);
      }
    };
  }, []);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboardId)}`, {
        cache: "no-store",
      });
      if (res.status === 404) {
        setDashboard(null);
        setError("Fant ikke dashbordet. Det kan ha blitt slettet.");
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { dashboard?: DashboardDetailRecord };
      if (!json.dashboard) throw new Error("Ugyldig svar fra server.");
      setDashboard(json.dashboard);
      setPeriod(json.dashboard.spec.filters?.period ?? "30d");
      setActivePageId((prev) => {
        const spec = json.dashboard!.spec;
        if (prev && spec.pages.some((p) => p.id === prev)) return prev;
        return spec.pages[0]?.id ?? "";
      });
      if (!json.dashboard.draftSpec) {
        setViewingDraft(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke laste dashbordet.");
    } finally {
      setLoading(false);
    }
  }, [dashboardId]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const activeSpec = useMemo(() => {
    if (!dashboard) return null;
    return viewingDraft && dashboard.draftSpec ? dashboard.draftSpec : dashboard.spec;
  }, [dashboard, viewingDraft]);

  const currentPage = useMemo(() => {
    if (!activeSpec) return null;
    return activeSpec.pages.find((p) => p.id === activePageId) ?? activeSpec.pages[0] ?? null;
  }, [activeSpec, activePageId]);

  // Query live Pulse data for active page
  const runPageQuery = useCallback(async () => {
    if (!dashboard || !currentPage) return;
    setQueryLoading(true);
    setQueryNotice(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pageId: currentPage.id,
          useDraft: viewingDraft && Boolean(dashboard.draftSpec),
          filters: {
            period,
            ...(crossFilter ? { crossFilters: { [crossFilter.field]: crossFilter.value } } : {}),
          },
        }),
      });
      if (res.status === 403 && readOnly) {
        setQueryNotice("Live dataspørringer via POST er pauset i serverhåndhevet lesemodus.");
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        fetchedAt?: string;
        cards?: Record<string, SourceQueryResult>;
      };
      setCardResults(json.cards ?? {});
      setQueryFetchedAt(json.fetchedAt ?? new Date().toISOString());
    } catch (err) {
      setQueryNotice(err instanceof Error ? err.message : "Kunne ikke hente kortdata.");
    } finally {
      setQueryLoading(false);
    }
  }, [dashboard, currentPage, viewingDraft, period, crossFilter, readOnly]);

  useEffect(() => {
    if (!dashboard || !currentPage) return;
    void runPageQuery();
  }, [dashboard?.id, dashboard?.version, currentPage?.id, viewingDraft, period, runPageQuery]);

  const applyOps = async (operations: DashboardOperation[], summaryText?: string) => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/operations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations,
          asDraft: false,
          author: "user",
          summary: summaryText,
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? `Endring feilet (HTTP ${res.status}).`);
        return;
      }
      setDashboard(json.dashboard);
      if (!json.dashboard.spec.pages.some((p) => p.id === activePageId)) {
        setActivePageId(json.dashboard.spec.pages[0]?.id ?? "");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nettverksfeil ved oppdatering.");
    } finally {
      setBusyAction(false);
    }
  };

  const handleSetLayout = (layout: DashboardLayout) => {
    if (!dashboard || dashboard.spec.layout === layout) return;
    void applyOps([{ op: "set_layout", layout }], `Byttet layout til ${layout}`);
  };

  const handlePeriodChange = (nextPeriod: DashboardPeriod) => {
    setPeriod(nextPeriod);
    if (!readOnly && dashboard) {
      void applyOps(
        [{ op: "set_filters", filters: { ...dashboard.spec.filters, period: nextPeriod } }],
        `Satte periode til ${nextPeriod}`,
      );
    }
  };

  const handleMoveCard = (card: DashboardCardSpec, direction: "up" | "down") => {
    if (!currentPage || readOnly) return;
    const idx = currentPage.cards.findIndex((c) => c.id === card.id);
    if (idx === -1) return;
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= currentPage.cards.length) return;
    void applyOps(
      [{ op: "move_card", cardId: card.id, toPageId: currentPage.id, toIndex: targetIdx }],
      `Flyttet kort «${card.title}»`,
    );
  };

  const handleDeleteCard = async () => {
    if (!deleteCardTarget || !currentPage) return;
    const target = deleteCardTarget;
    setDeleteCardTarget(null);
    await applyOps(
      [{ op: "remove_card", cardId: target.id, pageId: currentPage.id }],
      `Fjernet kort «${target.title}»`,
    );
  };

  const handlePublishDraft = async () => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/publish`, {
        method: "POST",
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Publisering av utkast feilet.");
        return;
      }
      setDashboard(json.dashboard);
      setViewingDraft(false);
      setNotice("Utkastet er publisert som ny gjeldende visning.");
    } finally {
      setBusyAction(false);
    }
  };

  const handleDiscardDraft = async () => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discardDraft: true }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Kunne ikke forkaste utkastet.");
        return;
      }
      setDashboard(json.dashboard);
      setViewingDraft(false);
      setNotice("Utkastet ble forkastet.");
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleVerify = async () => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    setError(null);
    try {
      const nextVerified = !Boolean(dashboard.verifiedAt);
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ verified: nextVerified }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Kunne ikke oppdatere kontrollstempel.");
        return;
      }
      setDashboard(json.dashboard);
      setNotice(nextVerified ? "Dashbordet er merket som kontrollert." : "Kontrollstempel fjernet.");
    } finally {
      setBusyAction(false);
    }
  };

  const handleDuplicate = async () => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Duplisering feilet.");
        return;
      }
      onNavigateDashboard(json.dashboard.id);
    } finally {
      setBusyAction(false);
    }
  };

  const handleOpenVersions = async () => {
    if (!dashboard) return;
    setVersionsOpen(true);
    setVersionsLoading(true);
    try {
      const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/versions`, {
        cache: "no-store",
      });
      if (res.ok) {
        const json = (await res.json()) as { versions?: DashboardVersionRecord[] };
        setVersions(Array.isArray(json.versions) ? json.versions : []);
      }
    } finally {
      setVersionsLoading(false);
    }
  };

  const handleRestoreVersion = async (version: number) => {
    if (!dashboard || readOnly) return;
    setBusyAction(true);
    try {
      const res = await fetch(
        `/api/dashboards/${encodeURIComponent(dashboard.id)}/versions/${version}/restore`,
        { method: "POST" },
      );
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Gjenoppretting av versjon feilet.");
        return;
      }
      setDashboard(json.dashboard);
      setVersionsOpen(false);
      setNotice(`Gjenopprettet versjon v${version}.`);
    } finally {
      setBusyAction(false);
    }
  };

  const handlePagePromptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pagePromptMode || !currentPage) return;
    const clean = pageNameInput.trim();
    if (!clean) return;
    if (pagePromptMode === "add") {
      await applyOps([{ op: "add_page", title: clean }], `La til side «${clean}»`);
    } else {
      await applyOps(
        [{ op: "rename_page", pageId: currentPage.id, title: clean }],
        `Ga side nytt navn «${clean}»`,
      );
    }
    setPagePromptMode(null);
    setPageNameInput("");
  };

  const handleExportTemplateJson = async () => {
    if (!dashboard) return;
    const res = await fetch(`/api/dashboards/${encodeURIComponent(dashboard.id)}/export`, {
      cache: "no-store",
    });
    if (!res.ok) return;
    const json = (await res.json()) as { template?: unknown };
    if (json.template) {
      downloadBlob(
        JSON.stringify(json.template, null, 2),
        sanitizeFilename(`${dashboard.title}-mal`, "json"),
        "application/json;charset=utf-8",
      );
    }
  };

  // Aggregated rows for page-level ExportMenu
  const pageExportRows = useMemo(() => {
    if (!currentPage) return [];
    const out: Array<Record<string, unknown>> = [];
    for (const card of currentPage.cards) {
      const res = cardResults[card.id];
      if (!res) continue;
      if (Array.isArray(res.rows) && res.rows.length > 0) {
        for (const r of res.rows) {
          out.push({
            kort: card.title,
            kilde: card.source.type,
            element: String(r.label ?? r.name ?? r.status ?? ""),
            verdi: r.value ?? "",
            status: r.status ?? "",
          });
        }
      } else if (res.metrics) {
        for (const [k, v] of Object.entries(res.metrics)) {
          out.push({
            kort: card.title,
            kilde: card.source.type,
            element: k,
            verdi: v ?? "",
            status: res.available ? "ok" : "empty",
          });
        }
      }
    }
    return out;
  }, [currentPage, cardResults]);

  const pageExportColumns: ExportColumn<Record<string, unknown>>[] = [
    { key: "kort", label: "Kort" },
    { key: "kilde", label: "Datakilde" },
    { key: "element", label: "Element" },
    { key: "verdi", label: "Verdi" },
    { key: "status", label: "Status" },
  ];

  const periodIdx = Math.max(
    0,
    QUICK_PERIODS.findIndex((p) => p.id === period),
  );

  if (loading) {
    return (
      <PageShell>
        <div className="mono text-[13px] text-ink-3 py-8">Laster dashbord…</div>
      </PageShell>
    );
  }

  if (!dashboard || !activeSpec || !currentPage) {
    return (
      <PageShell>
        <Breadcrumbs items={[{ label: "Dashbord", href: "/dashboards" }, { label: "Ikke funnet" }]} />
        <EmptyState
          title="Dashbord ikke funnet"
          hint={error ?? "Kontroller lenken eller gå tilbake til dashbordoversikten."}
          action={
            <button
              type="button"
              onClick={onBackToOverview}
              className="px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
            >
              Tilbake til oversikt
            </button>
          }
        />
      </PageShell>
    );
  }

  return (
    <PageShell>
      <Breadcrumbs
        items={[
          { label: "Dashbord", href: "/dashboards" },
          { label: activeSpec.title },
        ]}
      />

      <PageHeader
        art="home"
        title={
          <span className="inline-flex flex-wrap items-center gap-2.5">
            <span>{activeSpec.title}</span>
            <Pill dim="neutral">v{dashboard.version}</Pill>
            {dashboard.verifiedAt && (
              <AiMark
                status="approved"
                by={dashboard.verifiedBy ?? undefined}
                at={formatDateTime(dashboard.verifiedAt)}
              />
            )}
          </span>
        }
        subtitle={activeSpec.description || "Deklarativt dashbord koblet til lokale Pulse-kilder."}
        help="Klikk på kategorier i kort for kryssfiltrering, bruk Datagrunnlag for rådata og korthistorikk, eller koble dashbordet til en fast automasjon."
        techTitle={`${activeSpec.title} — Detaljer`}
        techEyebrow="Dashbord"
        techSections={DASHBOARD_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            {!readOnly && (
              <>
                <button
                  type="button"
                  data-shortcut-new=""
                  onClick={() => {
                    setEditingCard(null);
                    setEditorOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer hover:opacity-90"
                >
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Legg til kort</span>
                </button>

                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleToggleVerify()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>{dashboard.verifiedAt ? "Fjern stempel" : "Merk kontrollert"}</span>
                </button>

                <Link
                  href={`/automations?dashboard=${encodeURIComponent(dashboard.id)}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 no-underline hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]"
                >
                  <Clock className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Gjør dette fast</span>
                </Link>

                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleDuplicate()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Dupliser</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => void handleOpenVersions()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
            >
              <History className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Versjoner</span>
            </button>

            {!readOnly && (
              <ExportMenu
                filename={`${dashboard.title}-${currentPage.title}`}
                title={`${dashboard.title} — ${currentPage.title}`}
                filters={{ period, ...(crossFilter ? { crossFilter } : {}) }}
                columns={pageExportColumns}
                rows={pageExportRows}
                onExportJson={() => void handleExportTemplateJson()}
                label="Eksporter"
              />
            )}
          </div>
        }
      />

      {/* Pinned Draft Banner (e.g. written by an automation, `F-122`) */}
      {dashboard.draftSpec && (
        <div
          role="status"
          className="p-4 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] flex flex-wrap items-center justify-between gap-3 print-hidden"
          style={{ borderLeft: "3px solid var(--warn)" }}
        >
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-ink-1">
              <Marker dim="warn" />
              <span>Upublisert utkast venter på gjennomgang</span>
              <Pill dim="warn">{viewingDraft ? "Viser utkast" : "Viser publisert"}</Pill>
            </div>
            <p className="text-[13px] text-ink-2">
              Publisert visning er uendret til du godkjenner og publiserer utkastet.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setViewingDraft((v) => !v)}
              className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
            >
              {viewingDraft ? "Vis publisert" : "Forhåndsvis utkast"}
            </button>

            {!readOnly && (
              <>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handlePublishDraft()}
                  className="px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer hover:opacity-90 disabled:opacity-50"
                >
                  Publiser utkast
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleDiscardDraft()}
                  className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer disabled:opacity-50"
                >
                  Forkast
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 print-hidden"
          style={{ borderLeft: "3px solid var(--ok)" }}
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Lukk melding"
            className="text-ink-3 hover:text-ink-1 cursor-pointer"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>
      )}

      {(error || queryNotice) && (
        <div
          role="alert"
          className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
          style={{ borderLeft: "3px solid var(--warn)" }}
        >
          {error ?? queryNotice}
        </div>
      )}

      {/* Period, cross-filter & layout toolbar (`F-118`) */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] print-hidden">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1" role="group" aria-label="Periode">
            {QUICK_PERIODS.map((p) => {
              const active = period === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handlePeriodChange(p.id)}
                  className={cn(
                    "px-2.5 py-1.5 rounded-[10px] border mono text-[12px] cursor-pointer",
                    active
                      ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                      : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)]",
                  )}
                >
                  {p.id}
                </button>
              );
            })}
          </div>

          <PeriodStep
            label={QUICK_PERIODS[periodIdx]?.label ?? period}
            canPrev={periodIdx > 0}
            canNext={periodIdx < QUICK_PERIODS.length - 1}
            onPrev={() => {
              const prev = QUICK_PERIODS[periodIdx - 1];
              if (prev) handlePeriodChange(prev.id);
            }}
            onNext={() => {
              const next = QUICK_PERIODS[periodIdx + 1];
              if (next) handlePeriodChange(next.id);
            }}
          />

          {crossFilter && (
            <button
              type="button"
              onClick={() => setCrossFilter(null)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
            >
              <span>
                Kryssfilter: {crossFilter.field} = {crossFilter.value}
              </span>
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {queryFetchedAt && (
            <span className="mono text-[12px] text-ink-3">
              Hentet {formatDateTime(queryFetchedAt)}
            </span>
          )}

          <button
            type="button"
            disabled={queryLoading}
            onClick={() => void runPageQuery()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", queryLoading && "animate-spin")} strokeWidth={1.5} />
            <span>Oppdater</span>
          </button>

          {!readOnly && (
            <div className="inline-flex items-center rounded-[10px] border border-[color:var(--border)] p-0.5" role="group" aria-label="Layout">
              <button
                type="button"
                aria-pressed={activeSpec.layout === "grid"}
                onClick={() => handleSetLayout("grid")}
                className={cn(
                  "inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] mono text-[12px] cursor-pointer",
                  activeSpec.layout === "grid"
                    ? "bg-[color:var(--primary-soft)] text-ink-1"
                    : "bg-transparent text-ink-2 hover:text-ink-1",
                )}
              >
                <LayoutGrid className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Grid</span>
              </button>
              <button
                type="button"
                aria-pressed={activeSpec.layout === "story"}
                onClick={() => handleSetLayout("story")}
                className={cn(
                  "inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] mono text-[12px] cursor-pointer",
                  activeSpec.layout === "story"
                    ? "bg-[color:var(--primary-soft)] text-ink-1"
                    : "bg-transparent text-ink-2 hover:text-ink-1",
                )}
              >
                <List className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Story</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Page tabs (`TabBar`, up to 6 pages) */}
      <TabBar
        tabs={activeSpec.pages.map((p) => ({
          id: p.id,
          label: p.title,
          badge: p.cards.length,
        }))}
        active={currentPage.id}
        onChange={(id) => {
          setActivePageId(id);
          setCrossFilter(null);
        }}
        right={
          !readOnly ? (
            <div className="flex flex-wrap items-center gap-1.5 print-hidden">
              {activeSpec.pages.length < 6 && (
                <button
                  type="button"
                  onClick={() => {
                    setPagePromptMode("add");
                    setPageNameInput("");
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Ny side</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setPagePromptMode("rename");
                  setPageNameInput(currentPage.title);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Gi navn</span>
              </button>
              {activeSpec.pages.length > 1 && (
                <button
                  type="button"
                  onClick={() =>
                    void applyOps(
                      [{ op: "remove_page", pageId: currentPage.id }],
                      `Fjernet side «${currentPage.title}»`,
                    )
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Fjern side</span>
                </button>
              )}
            </div>
          ) : undefined
        }
      />

      {/* Inline page add/rename bar */}
      {pagePromptMode && !readOnly && (
        <form
          onSubmit={handlePagePromptSubmit}
          className="flex flex-wrap items-center gap-2 p-3 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--surface)] print-hidden"
        >
          <span className="mono text-[12px] text-ink-2">
            {pagePromptMode === "add" ? "Navn på ny side:" : "Nytt sidenavn:"}
          </span>
          <input
            type="text"
            autoFocus
            required
            maxLength={140}
            value={pageNameInput}
            onChange={(e) => setPageNameInput(e.target.value)}
            className="flex-1 min-w-[180px] px-3 py-1.5 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
          />
          <button
            type="submit"
            disabled={busyAction}
            className="px-3 py-1.5 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] cursor-pointer"
          >
            Lagre
          </button>
          <button
            type="button"
            onClick={() => setPagePromptMode(null)}
            className="px-3 py-1.5 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 cursor-pointer"
          >
            Avbryt
          </button>
        </form>
      )}

      {/* Cards Canvas (`grid` 12-col vs `story` single-col) */}
      {currentPage.cards.length === 0 ? (
        <EmptyState
          title="Ingen kort på denne siden ennå"
          hint="Legg til nøkkeltall, figurer, grafer, tabeller eller Markdown-notater koblet mot live Pulse-datakilder."
          action={
            !readOnly ? (
              <button
                type="button"
                onClick={() => {
                  setEditingCard(null);
                  setEditorOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Legg til første kort</span>
              </button>
            ) : undefined
          }
        />
      ) : (
        <div
          className={cn(
            activeSpec.layout === "story"
              ? "flex flex-col gap-5 max-w-[920px]"
              : "grid grid-cols-1 lg:grid-cols-12 gap-4",
          )}
        >
          {currentPage.cards.map((card, idx) => (
            <DashboardCard
              key={card.id}
              dashboardId={dashboard.id}
              card={card}
              result={cardResults[card.id] ?? null}
              loading={queryLoading}
              readOnly={readOnly}
              activeCrossFilter={crossFilter}
              onCrossFilter={setCrossFilter}
              onEdit={
                readOnly
                  ? undefined
                  : (c) => {
                      setEditingCard(c);
                      setEditorOpen(true);
                    }
              }
              onDelete={readOnly ? undefined : (c) => setDeleteCardTarget(c)}
              onMove={readOnly ? undefined : handleMoveCard}
              canMoveUp={idx > 0}
              canMoveDown={idx < currentPage.cards.length - 1}
              onTelemetry={handleCardTelemetry}
              className={
                activeSpec.layout === "grid"
                  ? SPAN_CLASS_MAP[card.span ?? 6] ?? "lg:col-span-6"
                  : undefined
              }
            />
          ))}
        </div>
      )}

      {/* Atomic card editor modal (`F-114`, `F-116`) */}
      {!readOnly && (
        <DashboardEditorModal
          open={editorOpen}
          dashboardId={dashboard.id}
          pages={activeSpec.pages}
          activePageId={currentPage.id}
          editingCard={editingCard}
          onClose={() => {
            setEditorOpen(false);
            setEditingCard(null);
          }}
          onSaved={(updated) => {
            setDashboard(updated);
            setNotice("Dashbordet ble oppdatert.");
          }}
        />
      )}

      {/* Delete card confirm */}
      <ConfirmDialog
        open={Boolean(deleteCardTarget)}
        title="Fjern kort"
        description={
          deleteCardTarget
            ? `Fjern kortet «${deleteCardTarget.title}» fra siden? Du kan alltid hente det tilbake fra Versjoner.`
            : ""
        }
        confirmLabel="Fjern kort"
        cancelLabel="Avbryt"
        destructive
        onConfirm={() => void handleDeleteCard()}
        onCancel={() => setDeleteCardTarget(null)}
      />

      {/* Version history & restore drawer (`F-115`) */}
      <TechDetailsModal
        open={versionsOpen}
        onClose={() => setVersionsOpen(false)}
        wide
        eyebrow="Versjonshistorikk"
        title={`Versjoner for ${dashboard.title}`}
      >
        {versionsLoading ? (
          <div className="mono text-[12px] text-ink-3">Laster versjoner…</div>
        ) : versions.length === 0 ? (
          <EmptyState inline title="Ingen lagrede versjoner" />
        ) : (
          <ul className="flex flex-col gap-2.5">
            {versions.map((v) => {
              const isCurrent = v.version === dashboard.version;
              const totalCards = v.spec.pages.reduce((sum, p) => sum + p.cards.length, 0);
              return (
                <li
                  key={v.id}
                  className="p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex flex-col gap-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Pill dim={isCurrent ? "ok" : "neutral"}>v{v.version}</Pill>
                      <Pill dim={v.author === "automation" ? "warn" : v.author === "ai" ? "blue" : "neutral"}>
                        {v.author}
                      </Pill>
                      <span className="text-[14px] font-medium text-ink-1 break-words">
                        {v.summary || "Lagret versjon"}
                      </span>
                    </div>
                    <div className="mono text-[12px] text-ink-3">
                      {formatDateTime(v.createdAt)} · {v.spec.pages.length}{" "}
                      {v.spec.pages.length === 1 ? "side" : "sider"} · {totalCards} kort · {v.spec.layout}
                    </div>
                  </div>

                  {!readOnly && !isCurrent && (
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => void handleRestoreVersion(v.version)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>Gjenopprett v{v.version}</span>
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </TechDetailsModal>
    </PageShell>
  );
}

// ── Route Entrypoint with Suspense ───────────────────────────────────────────

function DashboardsRouter() {
  const params = useSearchParams();
  const router = useRouter();
  const { readOnly } = useObserverMode();
  const id = params.get("id")?.trim() || null;

  const navigateToDashboard = useCallback(
    (nextId: string) => {
      router.push(`/dashboards?id=${encodeURIComponent(nextId)}`);
    },
    [router],
  );

  const navigateToOverview = useCallback(() => {
    router.push("/dashboards");
  }, [router]);

  if (id) {
    return (
      <DashboardDetailView
        dashboardId={id}
        readOnly={readOnly}
        onNavigateDashboard={navigateToDashboard}
        onBackToOverview={navigateToOverview}
      />
    );
  }

  return (
    <DashboardsOverview
      readOnly={readOnly}
      onOpenDashboard={navigateToDashboard}
    />
  );
}

export default function DashboardsPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <Panel>
            <PanelHeader title="Egne dashbord" />
            <div className="mono text-[13px] text-ink-3">Laster…</div>
          </Panel>
        </PageShell>
      }
    >
      <DashboardsRouter />
    </Suspense>
  );
}
