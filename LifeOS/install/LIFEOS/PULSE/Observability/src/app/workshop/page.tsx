"use client";

/**
 * Interactive Workshop Sandbox UI (`/workshop` and `/workshop?id=<uuid>&safe=1`).
 *
 * Covers `F-123` – `F-128`:
 * - Recursive layout tree (`row` / `column` / `stack` / `block`) with resize handles & zoom (`WorkshopCanvas`)
 * - Opaque-origin `<iframe sandbox="allow-scripts">` isolation without `allow-same-origin` (`WorkshopSandboxFrame`)
 * - Module library (7 read-only starters + cloned editable user modules) with live code editor & `CodeFindings`
 * - Transactional `POST /api/workshop/:id/commands` with optimistic `expectedRevision` (`409` conflict handling)
 * - Multi-step `Undo` / `Redo`, immutable emergency exit `Ctrl+Alt+Shift+R` -> `?safe=1` (0 iframes)
 * - Render reports + runtime design-lint (`hex-colour`, `heavy-font`, `small-text`, `empty`, `overflow`)
 * - "Lagre til dashbord" exporter creating a real declarative dashboard in `/dashboards`
 * - Full read-only mode protection
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  LayoutDashboard,
  Pencil,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Undo2,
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
  type TechDetailSection,
} from "@/components/ui/chrome";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import {
  ALLOWED_DASHBOARD_SOURCES,
  type DashboardCardSpec,
  type DashboardDetailRecord,
  type DashboardSourceType,
  type DashboardSpec,
} from "@/components/dashboards/DashboardCard";
import {
  type CodeFinding,
  type WorkshopBlockNode,
  type WorkshopFilterState,
  type WorkshopLimits,
  type WorkshopModuleRecord,
  type WorkshopNode,
  type WorkshopRecord,
  type WorkshopRenderReportPayload,
  type WorkshopRenderReportRecord,
  type WorkshopStarterTemplate,
} from "@/components/workshop/WorkshopSandboxFrame";
import { WorkshopCanvas } from "@/components/workshop/WorkshopCanvas";

const WORKSHOP_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Opphavsløs sandkasseisolasjon",
    body: "Hver blokk kjører i sin egen <iframe sandbox=\"allow-scripts\"> uten allow-same-origin, med streng CSP (connect-src 'none'), fjernet WebRTC og signerte skript-URL-er. All datahenting går gjennom den lesebeskyttede postMessage-broen til POST /api/workshop/:id/data.",
  },
  {
    heading: "Kompilering, good_version og Trygg modus",
    body: "Egendefinerte moduler kompileres null-byggesteg med Bun.Transpiler og statisk CodeFindings-skanner. En ny modulversjon fremmes til good_version kun etter en feilfri renderrapport med 0 design-lint-funn. Trykk Ctrl+Alt+Shift+R eller legg til ?safe=1 for å åpne Trygg modus med 0 iframes.",
  },
];

const ALLOWED_SOURCE_SET = new Set<string>(ALLOWED_DASHBOARD_SOURCES);

function countBlocks(node: WorkshopNode): number {
  if (node.type === "block") return 1;
  return node.children.reduce((sum, child) => sum + countBlocks(child), 0);
}

function collectBlocks(node: WorkshopNode, out: WorkshopBlockNode[] = []): WorkshopBlockNode[] {
  if (node.type === "block") {
    out.push(node);
    return out;
  }
  for (const child of node.children) {
    collectBlocks(child, out);
  }
  return out;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat("nb-NO", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

/**
 * Restores readable `"workshop"` / `"kit"` ES imports from compiled module JS
 * when opening a cloned user module in the inline code editor.
 */
function restoreEditableImports(compiledJs: string): string {
  return compiledJs
    .replace(
      /^const\s+\{([^}]+)\}\s*=\s*globalThis\.__LIFEOS_WORKSHOP_SDK__\s*;?/gm,
      'import {$1} from "workshop";',
    )
    .replace(
      /^const\s+\{([^}]+)\}\s*=\s*globalThis\.__LIFEOS_WORKSHOP_KIT__\s*;?/gm,
      'import {$1} from "kit";',
    )
    .replace(
      /^const\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\.__LIFEOS_WORKSHOP_SDK__\s*;?/gm,
      'import * as $1 from "workshop";',
    )
    .replace(
      /^const\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\.__LIFEOS_WORKSHOP_KIT__\s*;?/gm,
      'import * as $1 from "kit";',
    );
}

/**
 * Converts compatible Workshop blocks into a declarative DashboardSpec
 * for "Lagre til dashbord".
 */
function buildDashboardSpecFromWorkshop(workshop: WorkshopRecord): DashboardSpec {
  const blocks = collectBlocks(workshop.layout);
  const cards: DashboardCardSpec[] = [];

  for (let i = 0; i < blocks.length && cards.length < 12; i++) {
    const blk = blocks[i]!;
    const props = blk.props ?? {};
    const rawSource = typeof props.source === "string" ? props.source : "";
    const safeSource: DashboardSourceType = ALLOWED_SOURCE_SET.has(rawSource)
      ? (rawSource as DashboardSourceType)
      : "pulse.health";

    if (blk.module === "filters") continue;

    if (blk.module === "markdown") {
      cards.push({
        id: `ws_${i + 1}`,
        title: blk.title || "Notat",
        kind: "markdown",
        span: 6,
        source: {
          type: "markdown.note",
          content: typeof props.content === "string" ? props.content : "",
        },
      });
      continue;
    }

    if (blk.module === "kpi-row" && Array.isArray(props.items)) {
      for (const item of props.items) {
        if (cards.length >= 12) break;
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const itemSrc =
          typeof rec.source === "string" && ALLOWED_SOURCE_SET.has(rec.source)
            ? (rec.source as DashboardSourceType)
            : "pulse.health";
        cards.push({
          id: `ws_${cards.length + 1}`,
          title: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : itemSrc,
          kind: "stat",
          span: 4,
          sensitive: Boolean(rec.sensitive),
          source: { type: itemSrc },
        });
      }
      continue;
    }

    const kind =
      blk.module === "kpi"
        ? "stat"
        : blk.module === "chart"
          ? "figure-bars"
          : blk.module === "ranking"
            ? "viz-ranking"
            : "table";

    cards.push({
      id: `ws_${cards.length + 1}`,
      title:
        blk.title ||
        (typeof props.title === "string" && props.title.trim() ? props.title.trim() : null) ||
        (typeof props.label === "string" && props.label.trim() ? props.label.trim() : null) ||
        blk.module,
      kind,
      span: kind === "stat" ? 4 : 6,
      sensitive: Boolean(props.sensitive),
      source: { type: safeSource },
    });
  }

  return {
    title: `${workshop.title} (fra Workshop)`.slice(0, 140),
    description: workshop.description ?? "Eksportert fra interaktivt Workshop.",
    layout: "grid",
    filters: { period: "30d" },
    pages: [
      {
        id: "overview",
        title: "Oversikt",
        cards,
      },
    ],
  };
}

// ── Overview Mode (no `?id=`) ────────────────────────────────────────────────

function WorkshopOverview({
  readOnly,
  onOpenWorkshop,
}: {
  readOnly: boolean;
  onOpenWorkshop: (id: string, safe?: boolean) => void;
}) {
  const [workshops, setWorkshops] = useState<WorkshopRecord[]>([]);
  const [templates, setTemplates] = useState<WorkshopStarterTemplate[]>([]);
  const [modules, setModules] = useState<WorkshopModuleRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkshopRecord | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [wsRes, modRes] = await Promise.all([
        fetch("/api/workshop", { cache: "no-store" }),
        fetch("/api/workshop/modules", { cache: "no-store" }),
      ]);
      if (!wsRes.ok) throw new Error(`HTTP ${wsRes.status}`);
      const wsJson = (await wsRes.json()) as {
        workshops?: WorkshopRecord[];
        templates?: WorkshopStarterTemplate[];
      };
      setWorkshops(Array.isArray(wsJson.workshops) ? wsJson.workshops : []);
      setTemplates(Array.isArray(wsJson.templates) ? wsJson.templates : []);

      if (modRes.ok) {
        const modJson = (await modRes.json()) as { modules?: WorkshopModuleRecord[] };
        setModules(Array.isArray(modJson.modules) ? modJson.modules : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke laste Workshop.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleCreateFromTemplate = async (templateId: string) => {
    if (readOnly) return;
    setBusyId(`tpl:${templateId}`);
    setError(null);
    try {
      const res = await fetch("/api/workshop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ templateId }),
      });
      const json = (await res.json().catch(() => null)) as
        | { workshop?: WorkshopRecord; message?: string }
        | null;
      if (!res.ok || !json?.workshop) {
        setError(json?.message ?? `Oppretting feilet (HTTP ${res.status}).`);
        return;
      }
      onOpenWorkshop(json.workshop.id, false);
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
      const res = await fetch(`/api/workshop/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) setError("Kunne ikke slette verkstedet.");
      else await loadOverview();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <PageShell>
      <PageHeader
        art="gear"
        title="Workshop"
        subtitle="Interaktivt blokkverksted med opphavsløse iframe-sandkasser, klonbare moduler, undo/redo og Trygg modus."
        help="Bygg egne visninger i et deklarativt layout-tre. Trykk Ctrl+Alt+Shift+R når som helst for å åpne Trygg modus (0 iframes)."
        techTitle="Workshop — Sandkasse & modulmotor"
        techEyebrow="Workshop"
        techSections={WORKSHOP_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <button
              type="button"
              onClick={() => void loadOverview()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Oppdater</span>
            </button>
            {!readOnly && (
              <button
                type="button"
                data-shortcut-new=""
                disabled={busyId !== null}
                onClick={() => void handleCreateFromTemplate("operations-overview")}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer hover:opacity-90 disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Nytt verksted</span>
              </button>
            )}
          </div>
        }
      />

      {error && (
        <Panel style={{ borderLeft: "3px solid var(--err)" }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" />
              <span>{error}</span>
            </div>
            <ReportIssueLink fromPath="/workshop" errorTitle="Feil i Workshop" />
          </div>
        </Panel>
      )}

      {/* Existing workshops */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="panel-title text-ink-1">Mine verksteder</h2>
          <Pill dim="neutral">{workshops.length}</Pill>
        </div>

        {loading ? (
          <div className="mono text-[13px] text-ink-3 py-4">Laster verksteder…</div>
        ) : workshops.length === 0 ? (
          <EmptyState
            title="Ingen verksteder opprettet ennå"
            hint="Start fra en av de 3 malene nedenfor for å prøve sandkasse-blokker og live kodekompilering."
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {workshops.map((ws) => (
              <Panel key={ws.id} className="p-4 flex flex-col gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      href={`/workshop?id=${encodeURIComponent(ws.id)}`}
                      className="panel-title text-ink-1 hover:underline break-words"
                    >
                      {ws.title}
                    </Link>
                    <Pill dim="neutral">rev {ws.revision}</Pill>
                    {ws.safeMode && <StatusBadge dim="warn">Trygg modus</StatusBadge>}
                  </div>
                  {ws.description && (
                    <p className="text-[13px] text-ink-2 mt-1 break-words">{ws.description}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 mono text-[12px] text-ink-3">
                  <span>{countBlocks(ws.layout)} blokker</span>
                  <span>·</span>
                  <span>Oppdatert {formatDateTime(ws.updatedAt)}</span>
                </div>

                <div className="mt-auto pt-3 border-t border-[color:var(--border)] flex flex-wrap items-center gap-2">
                  <Link
                    href={`/workshop?id=${encodeURIComponent(ws.id)}`}
                    className="px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 no-underline hover:opacity-90"
                  >
                    Åpne
                  </Link>
                  <Link
                    href={`/workshop?id=${encodeURIComponent(ws.id)}&safe=1`}
                    className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 no-underline hover:border-[color:var(--primary)] hover:text-ink-1"
                  >
                    Trygg modus
                  </Link>
                  {!readOnly && (
                    <button
                      type="button"
                      disabled={busyId === ws.id}
                      onClick={() => setDeleteTarget(ws)}
                      aria-label={`Slett ${ws.title}`}
                      className="ml-auto inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                    </button>
                  )}
                </div>
              </Panel>
            ))}
          </div>
        )}
      </section>

      {/* Starter templates */}
      <section className="flex flex-col gap-3 pt-2 border-t border-[color:var(--border)]">
        <h2 className="panel-title text-ink-1">Startmaler (3)</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {templates.map((tpl) => (
            <Panel key={tpl.id} className="p-4 flex flex-col gap-3">
              <div className="min-w-0">
                <div className="panel-title text-ink-1">{tpl.title}</div>
                <p className="text-[13px] text-ink-2 mt-1 break-words">{tpl.description}</p>
              </div>
              <div className="mt-auto pt-2 flex items-center justify-between gap-2">
                <span className="mono text-[12px] text-ink-3">{countBlocks(tpl.layout)} blokker</span>
                {!readOnly && (
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleCreateFromTemplate(tpl.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                    <span>{busyId === `tpl:${tpl.id}` ? "Oppretter…" : "Bruk mal"}</span>
                  </button>
                )}
              </div>
            </Panel>
          ))}
        </div>
      </section>

      {/* Module library summary */}
      <section className="flex flex-col gap-3 pt-2 border-t border-[color:var(--border)]">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="panel-title text-ink-1">Modulbibliotek</h2>
          <Pill dim="neutral">
            {modules.filter((m) => m.readonly).length} startmoduler ·{" "}
            {modules.filter((m) => !m.readonly).length} egne
          </Pill>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {modules.map((m) => (
            <Panel key={m.slug} className="p-3.5 flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[14px] font-medium text-ink-1">{m.name}</span>
                <Pill dim={m.readonly ? "neutral" : "blue"}>
                  {m.readonly ? "Startmodul" : `v${m.activeVersion}`}
                </Pill>
              </div>
              <span className="mono text-[12px] text-ink-3">{m.slug}</span>
              {m.description && (
                <p className="text-[12px] text-ink-2 leading-relaxed break-words">{m.description}</p>
              )}
            </Panel>
          ))}
        </div>
      </section>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Slett verksted"
        description={
          deleteTarget
            ? `Slette verkstedet «${deleteTarget.title}» og tilhørende renderrapporter?`
            : ""
        }
        confirmLabel="Slett verksted"
        cancelLabel="Avbryt"
        destructive
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </PageShell>
  );
}

// ── Detail Workspace Mode (`/workshop?id=<uuid>&safe=1`) ─────────────────────

function WorkshopDetailView({
  workshopId,
  urlSafeMode,
  readOnly,
  onSetUrlSafeMode,
}: {
  workshopId: string;
  urlSafeMode: boolean;
  readOnly: boolean;
  onSetUrlSafeMode: (nextSafe: boolean) => void;
}) {
  const [workshop, setWorkshop] = useState<WorkshopRecord | null>(null);
  const [modulesMap, setModulesMap] = useState<Record<string, WorkshopModuleRecord>>({});
  const [allModules, setAllModules] = useState<WorkshopModuleRecord[]>([]);
  const [limits, setLimits] = useState<WorkshopLimits | null>(null);
  const [reports, setReports] = useState<WorkshopRenderReportRecord[]>([]);
  const [liveReports, setLiveReports] = useState<Record<string, WorkshopRenderReportPayload>>({});
  const [guideData, setGuideData] = useState<{
    guideMd: string;
    typesDts: string;
    commands: string[];
  } | null>(null);

  const [activeTab, setActiveTab] = useState<"canvas" | "modules" | "reports" | "guide">("canvas");
  const [filters, setFilters] = useState<WorkshopFilterState>({ period: "30d" });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{
    expectedRevision: number;
    currentRevision: number;
  } | null>(null);
  const [busyCmd, setBusyCmd] = useState(false);

  // Inline rename
  const [renaming, setRenaming] = useState(false);
  const [renameTitle, setRenameTitle] = useState("");

  // Exported dashboard link notice
  const [exportedDash, setExportedDash] = useState<{ id: string; title: string } | null>(null);

  // Module library & live code editor state
  const [cloneSource, setCloneSource] = useState<WorkshopModuleRecord | null>(null);
  const [cloneSlug, setCloneSlug] = useState("");
  const [cloneName, setCloneName] = useState("");
  const [cloning, setCloning] = useState(false);

  const [selectedModSlug, setSelectedModSlug] = useState<string | null>(null);
  const [editorCode, setEditorCode] = useState("");
  const [editorRecipe, setEditorRecipe] = useState("");
  const [editorLoadingCode, setEditorLoadingCode] = useState(false);
  const [codeFindings, setCodeFindings] = useState<CodeFinding[]>([]);
  const [compileMessage, setCompileMessage] = useState<string | null>(null);
  const [compiling, setCompiling] = useState(false);

  const effectiveSafeMode = urlSafeMode || Boolean(workshop?.safeMode);

  // Debounced render report queue -> POST /api/workshop/:id/reports
  const pendingReportsRef = useRef<Map<string, WorkshopRenderReportPayload>>(new Map());
  const reportTimerRef = useRef<number | null>(null);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    setConflictInfo(null);
    try {
      const [wsRes, modRes, repRes] = await Promise.all([
        fetch(`/api/workshop/${encodeURIComponent(workshopId)}`, { cache: "no-store" }),
        fetch("/api/workshop/modules", { cache: "no-store" }),
        fetch(`/api/workshop/${encodeURIComponent(workshopId)}/reports?limit=50`, {
          cache: "no-store",
        }),
      ]);
      if (wsRes.status === 404) {
        setWorkshop(null);
        setError("Verkstedet ble ikke funnet.");
        return;
      }
      if (!wsRes.ok) throw new Error(`HTTP ${wsRes.status}`);
      const wsJson = (await wsRes.json()) as {
        workshop: WorkshopRecord;
        modules: Record<string, WorkshopModuleRecord>;
        limits?: WorkshopLimits;
      };
      setWorkshop(wsJson.workshop);
      setModulesMap(wsJson.modules ?? {});
      if (wsJson.limits) setLimits(wsJson.limits);

      if (modRes.ok) {
        const modJson = (await modRes.json()) as { modules?: WorkshopModuleRecord[] };
        setAllModules(Array.isArray(modJson.modules) ? modJson.modules : []);
      }
      if (repRes.ok) {
        const repJson = (await repRes.json()) as { reports?: WorkshopRenderReportRecord[] };
        setReports(Array.isArray(repJson.reports) ? repJson.reports : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Kunne ikke laste verkstedet.");
    } finally {
      setLoading(false);
    }
  }, [workshopId]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  // Load guide on demand
  useEffect(() => {
    if (activeTab !== "guide" || guideData) return;
    fetch("/api/workshop/guide", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { guideMd?: string; typesDts?: string; commands?: string[] } | null) => {
        if (json) {
          setGuideData({
            guideMd: json.guideMd ?? "",
            typesDts: json.typesDts ?? "",
            commands: Array.isArray(json.commands) ? json.commands : [],
          });
        }
      })
      .catch(() => {
        /* ignore */
      });
  }, [activeTab, guideData]);

  // Execute a transactional CommandRunner command with optimistic `expectedRevision` lock (`409`)
  const runCommand = useCallback(
    async (command: string, payload?: Record<string, unknown>) => {
      if (!workshop || readOnly) return;
      setBusyCmd(true);
      setError(null);
      setConflictInfo(null);
      try {
        const res = await fetch(`/api/workshop/${encodeURIComponent(workshop.id)}/commands`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            command,
            expectedRevision: workshop.revision,
            payload: payload ?? {},
          }),
        });
        const json = (await res.json().catch(() => null)) as
          | {
              workshop?: WorkshopRecord;
              code?: string;
              message?: string;
              expectedRevision?: number;
              currentRevision?: number;
            }
          | null;

        if (res.status === 409 && json?.code === "revision_conflict") {
          setConflictInfo({
            expectedRevision: Number(json.expectedRevision ?? workshop.revision),
            currentRevision: Number(json.currentRevision ?? workshop.revision + 1),
          });
          return;
        }

        if (!res.ok || !json?.workshop) {
          setError(json?.message ?? `Kommando '${command}' feilet (HTTP ${res.status}).`);
          return;
        }

        setWorkshop(json.workshop);
        // Refresh module signatures in case a block or version changed
        const refreshRes = await fetch(`/api/workshop/${encodeURIComponent(workshop.id)}`, {
          cache: "no-store",
        });
        if (refreshRes.ok) {
          const fresh = (await refreshRes.json()) as {
            workshop: WorkshopRecord;
            modules: Record<string, WorkshopModuleRecord>;
          };
          setWorkshop(fresh.workshop);
          setModulesMap(fresh.modules ?? {});
        }
        const modRes = await fetch("/api/workshop/modules", { cache: "no-store" });
        if (modRes.ok) {
          const modJson = (await modRes.json()) as { modules?: WorkshopModuleRecord[] };
          setAllModules(Array.isArray(modJson.modules) ? modJson.modules : []);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Nettverksfeil under kommando.");
      } finally {
        setBusyCmd(false);
      }
    },
    [workshop, readOnly],
  );

  // Immutable emergency exit `Ctrl+Alt+Shift+R` -> `?safe=1` (0 iframes!)
  const triggerEmergencySafeMode = useCallback(() => {
    onSetUrlSafeMode(true);
    setNotice("Trygg modus aktivert (Ctrl+Alt+Shift+R) — 0 iframes lastes.");
    if (!readOnly && workshop) {
      void fetch(`/api/workshop/${encodeURIComponent(workshop.id)}/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "reset_safe_mode", payload: { enabled: true } }),
      })
        .then(async (res) => {
          if (res.ok) {
            const j = (await res.json()) as { workshop?: WorkshopRecord };
            if (j.workshop) setWorkshop(j.workshop);
          }
        })
        .catch(() => {
          /* URL ?safe=1 already guarantees 0 iframes */
        });
    }
  }, [onSetUrlSafeMode, readOnly, workshop]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && e.shiftKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        e.stopPropagation();
        triggerEmergencySafeMode();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [triggerEmergencySafeMode]);

  // Flush debounced sandbox render reports to backend (`good_version` promoted only on 0 issues)
  const flushRenderReports = useCallback(() => {
    if (readOnly || effectiveSafeMode) return;
    const batch = Array.from(pendingReportsRef.current.values());
    if (batch.length === 0) return;
    pendingReportsRef.current.clear();

    void fetch(`/api/workshop/${encodeURIComponent(workshopId)}/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reports: batch }),
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json()) as {
          reports?: WorkshopRenderReportRecord[];
          promotedModules?: Array<{ slug: string; goodVersion: number }>;
        };
        if (Array.isArray(json.reports) && json.reports.length > 0) {
          setReports((prev) => [...json.reports!, ...prev].slice(0, 100));
        }
        if (Array.isArray(json.promotedModules) && json.promotedModules.length > 0) {
          const labels = json.promotedModules
            .map((p) => `${p.slug} → good_version v${p.goodVersion}`)
            .join(", ");
          setNotice(`Feilfri renderrapport fremmet ${labels}.`);
          void loadWorkspace();
        }
      })
      .catch(() => {
        /* best-effort telemetry */
      });
  }, [workshopId, readOnly, effectiveSafeMode, loadWorkspace]);

  const handleRenderReport = useCallback(
    (report: WorkshopRenderReportPayload) => {
      setLiveReports((prev) => ({ ...prev, [report.blockId]: report }));
      if (readOnly || effectiveSafeMode) return;
      pendingReportsRef.current.set(report.blockId, report);
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
      }
      reportTimerRef.current = window.setTimeout(() => {
        reportTimerRef.current = null;
        flushRenderReports();
      }, 900);
    },
    [flushRenderReports, readOnly, effectiveSafeMode],
  );

  useEffect(() => {
    return () => {
      if (reportTimerRef.current !== null) {
        window.clearTimeout(reportTimerRef.current);
      }
    };
  }, []);

  const handleExitSafeMode = async () => {
    onSetUrlSafeMode(false);
    if (!readOnly && workshop?.safeMode) {
      await runCommand("reset_safe_mode", { enabled: false });
    }
  };

  const handleExportToDashboard = async () => {
    if (!workshop || readOnly) return;
    setBusyCmd(true);
    setError(null);
    setExportedDash(null);
    try {
      const spec = buildDashboardSpecFromWorkshop(workshop);
      const res = await fetch("/api/dashboards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spec }),
      });
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string }
        | null;
      if (!res.ok || !json?.dashboard) {
        setError(json?.message ?? "Kunne ikke eksportere til dashbord.");
        return;
      }
      setExportedDash({ id: json.dashboard.id, title: json.dashboard.title });
      setNotice(`Lagret kompatible blokker til dashbordet «${json.dashboard.title}».`);
    } finally {
      setBusyCmd(false);
    }
  };

  // Clone starter/user module
  const handleCloneSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneSource || readOnly) return;
    setCloning(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/workshop/modules/${encodeURIComponent(cloneSource.slug)}/clone`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(cloneSlug.trim() ? { newSlug: cloneSlug.trim().toLowerCase() } : {}),
            ...(cloneName.trim() ? { name: cloneName.trim() } : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as
        | { module?: WorkshopModuleRecord; message?: string }
        | null;
      if (!res.ok || !json?.module) {
        setError(json?.message ?? `Kloning feilet (HTTP ${res.status}).`);
        return;
      }
      const created = json.module;
      setCloneSource(null);
      setCloneSlug("");
      setCloneName("");
      setAllModules((prev) => [...prev, created]);
      setNotice(`Klonet modulen til «${created.slug}». Du kan nå redigere koden.`);
      void openModuleEditor(created);
    } finally {
      setCloning(false);
    }
  };

  // Open editable module in code editor
  const openModuleEditor = async (mod: WorkshopModuleRecord) => {
    setSelectedModSlug(mod.slug);
    setEditorRecipe(mod.recipeMd ?? "");
    setCodeFindings([]);
    setCompileMessage(null);
    setEditorLoadingCode(true);
    try {
      const res = await fetch(mod.scriptUrl, { cache: "no-store" });
      if (res.ok) {
        const js = await res.text();
        setEditorCode(restoreEditableImports(js));
      } else {
        setEditorCode(
          `import { defineBlock } from "workshop";\nimport { clear, h, tone } from "kit";\n\nexport default defineBlock({\n  title: "${mod.name}",\n  render(root) {\n    clear(root);\n    root.appendChild(h("div", { style: { color: tone("ink") } }, "${mod.name}"));\n  },\n});\n`,
        );
      }
    } catch {
      setEditorCode("");
    } finally {
      setEditorLoadingCode(false);
    }
  };

  const handleCompileSaveModule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedModSlug || readOnly) return;
    setCompiling(true);
    setCodeFindings([]);
    setCompileMessage(null);
    try {
      const res = await fetch(
        `/api/workshop/modules/${encodeURIComponent(selectedModSlug)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: editorCode,
            recipeMd: editorRecipe,
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as
        | {
            module?: WorkshopModuleRecord;
            version?: number;
            message?: string;
            findings?: CodeFinding[];
          }
        | null;

      if (!res.ok) {
        setCodeFindings(Array.isArray(json?.findings) ? json!.findings! : []);
        setCompileMessage(json?.message ?? `Kompilering avvist (HTTP ${res.status}).`);
        return;
      }

      if (json?.module) {
        setAllModules((prev) =>
          prev.map((m) => (m.slug === json.module!.slug ? json.module! : m)),
        );
        setModulesMap((prev) =>
          prev[json.module!.slug] ? { ...prev, [json.module!.slug]: json.module! } : prev,
        );
        setCompileMessage(
          `Kompilert v${json.version ?? json.module.activeVersion} med 0 CodeFindings. Fremmes til good_version når lerretet rapporterer 0 design-lint-feil.`,
        );
      }
    } finally {
      setCompiling(false);
    }
  };

  const selectedMod = useMemo(
    () => allModules.find((m) => m.slug === selectedModSlug) ?? null,
    [allModules, selectedModSlug],
  );

  const reportColumns = useMemo<DataTableColumn<WorkshopRenderReportRecord>[]>(
    () => [
      {
        id: "createdAt",
        label: "Tidspunkt",
        sortType: "date",
        render: (r) => <span className="mono text-[12px]">{formatDateTime(r.createdAt)}</span>,
      },
      {
        id: "blockId",
        label: "Blokk",
        sortType: "text",
        render: (r) => <span className="mono text-[12px]">{r.blockId}</span>,
      },
      {
        id: "moduleSlug",
        label: "Modul & versjon",
        sortType: "text",
        render: (r) => (
          <Pill dim="neutral">
            {r.moduleSlug} v{r.moduleVersion}
          </Pill>
        ),
      },
      {
        id: "ok",
        label: "Status",
        sortType: "text",
        render: (r) => (
          <StatusBadge dim={r.ok && r.issues.length === 0 ? "ok" : "warn"}>
            {r.ok && r.issues.length === 0 ? "Ren (0 funn)" : `${r.issues.length} funn`}
          </StatusBadge>
        ),
      },
      {
        id: "issues",
        label: "Design-lint / feil",
        sortType: false,
        render: (r) =>
          r.issues.length === 0 && !r.error ? (
            <span className="text-[13px] text-ink-3">Ingen avvik</span>
          ) : (
            <ul className="mono text-[12px] text-ink-2 space-y-0.5">
              {r.issues.map((iss, idx) => (
                <li key={idx} className="break-words">
                  [{iss.kind}] {iss.message}
                </li>
              ))}
              {r.error && typeof r.error.message === "string" && (
                <li className="break-words">[error] {r.error.message}</li>
              )}
            </ul>
          ),
      },
    ],
    [],
  );

  if (loading) {
    return (
      <PageShell>
        <div className="mono text-[13px] text-ink-3 py-8">Laster verksted…</div>
      </PageShell>
    );
  }

  if (!workshop) {
    return (
      <PageShell>
        <Breadcrumbs items={[{ label: "Workshop", href: "/workshop" }, { label: "Ikke funnet" }]} />
        <EmptyState
          title="Verksted ikke funnet"
          hint={error ?? "Kontroller lenken eller gå tilbake til Workshop-oversikten."}
          action={
            <Link
              href="/workshop"
              className="px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 no-underline"
            >
              Tilbake til Workshop
            </Link>
          }
        />
      </PageShell>
    );
  }

  return (
    <PageShell>
      <Breadcrumbs
        items={[
          { label: "Workshop", href: "/workshop" },
          { label: workshop.title },
        ]}
      />

      <PageHeader
        art="gear"
        title={
          renaming && !readOnly ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setRenaming(false);
                if (renameTitle.trim() && renameTitle.trim() !== workshop.title) {
                  void runCommand("rename_workshop", { title: renameTitle.trim() });
                }
              }}
              className="inline-flex flex-wrap items-center gap-2"
            >
              <input
                type="text"
                autoFocus
                maxLength={120}
                value={renameTitle}
                onChange={(e) => setRenameTitle(e.target.value)}
                aria-label="Nytt verkstednavn"
                className="px-2.5 py-1 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--surface)] text-[20px] text-ink-1"
              />
              <button
                type="submit"
                aria-label="Lagre tittel"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] cursor-pointer"
              >
                <Check className="w-4 h-4" strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={() => setRenaming(false)}
                aria-label="Avbryt"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[8px] border border-[color:var(--border)] text-ink-2 cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </form>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-2.5">
              <span>{workshop.title}</span>
              <Pill dim="neutral">rev {workshop.revision}</Pill>
              {effectiveSafeMode && <StatusBadge dim="warn">Trygg modus (0 iframes)</StatusBadge>}
            </span>
          )
        }
        subtitle={
          workshop.description ||
          "Opphavsløse sandkasseblokker med 6-tema arv, live design-lint og transaksjonell undo/redo."
        }
        help="Trykk Ctrl+Alt+Shift+R når som helst for å aktivere Trygg modus (?safe=1) uten iframes."
        techTitle={`${workshop.title} — Sandkasse`}
        techEyebrow="Workshop"
        techSections={WORKSHOP_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            {!readOnly && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setRenameTitle(workshop.title);
                    setRenaming(true);
                  }}
                  title="Gi verkstedet nytt navn"
                  aria-label="Gi verkstedet nytt navn"
                  className="inline-flex items-center justify-center w-9 h-9 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>

                <button
                  type="button"
                  disabled={!workshop.canUndo || busyCmd}
                  onClick={() => void runCommand("undo")}
                  title="Angre siste endring"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Undo2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Angre ({workshop.undoCount})</span>
                </button>

                <button
                  type="button"
                  disabled={!workshop.canRedo || busyCmd}
                  onClick={() => void runCommand("redo")}
                  title="Gjør om"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Redo2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Gjør om ({workshop.redoCount})</span>
                </button>

                <button
                  type="button"
                  disabled={busyCmd}
                  onClick={() => void handleExportToDashboard()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                >
                  <LayoutDashboard className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Lagre til dashbord</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => {
                if (effectiveSafeMode) void handleExitSafeMode();
                else triggerEmergencySafeMode();
              }}
              title="Snarvei: Ctrl+Alt+Shift+R"
              className={cn(
                "inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border mono text-[12px] cursor-pointer",
                effectiveSafeMode
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                  : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
              )}
            >
              {effectiveSafeMode ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Avslutt trygg modus</span>
                </>
              ) : (
                <>
                  <ShieldAlert className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Trygg modus</span>
                </>
              )}
            </button>
          </div>
        }
      />

      {/* Safe Mode recovery banner (`?safe=1` or `Ctrl+Alt+Shift+R`) */}
      {effectiveSafeMode && (
        <Panel style={{ borderLeft: "3px solid var(--warn)" }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-ink-1">
                <ShieldAlert className="w-4 h-4 shrink-0" style={{ color: "var(--warn)" }} strokeWidth={1.5} />
                <span>Trygg modus aktiv — 0 iframes lastet</span>
              </div>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                Alle sandkasser er slått av slik at du trygt kan inspisere layout-treet, fjerne problematiske blokker eller gjenopprette moduler til siste fungerende versjon. Nødutgang: <code className="mono">Ctrl+Alt+Shift+R</code>.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!readOnly && (
                <button
                  type="button"
                  disabled={busyCmd}
                  onClick={() => void runCommand("restore_good_version", {})}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Gjenopprett alle til godkjent versjon</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleExitSafeMode()}
                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border-strong)] mono text-[12px] text-ink-1 cursor-pointer"
              >
                Avslutt trygg modus
              </button>
            </div>
          </div>
        </Panel>
      )}

      {/* Optimistic revision lock conflict banner (`409 Conflict`, `F-127`) */}
      {conflictInfo && (
        <Panel style={{ borderLeft: "3px solid var(--err)" }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5 min-w-0">
              <div className="flex items-center gap-2 text-[14px] font-medium text-ink-1">
                <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: "var(--err)" }} strokeWidth={1.5} />
                <span>Revisjonskonflikt (HTTP 409)</span>
              </div>
              <p className="text-[13px] text-ink-2">
                Verkstedet ble endret et annet sted (forventet rev {conflictInfo.expectedRevision}, server har rev {conflictInfo.currentRevision}). Last inn nyeste versjon før du fortsetter.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadWorkspace()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Last siste revisjon</span>
            </button>
          </div>
        </Panel>
      )}

      {notice && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
          style={{ borderLeft: "3px solid var(--ok)" }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span>{notice}</span>
            {exportedDash && (
              <Link
                href={`/dashboards?id=${encodeURIComponent(exportedDash.id)}`}
                className="inline-flex items-center gap-1 mono text-[12px] underline text-ink-1"
              >
                <span>Åpne «{exportedDash.title}»</span>
                <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.5} />
              </Link>
            )}
          </div>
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
            <div className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" />
              <span>{error}</span>
            </div>
            <ReportIssueLink fromPath="/workshop" errorTitle="Feil i Workshop" />
          </div>
        </Panel>
      )}

      {/* Workspace Tabs */}
      <TabBar
        tabs={[
          { id: "canvas", label: "Lerret", badge: countBlocks(workshop.layout) },
          { id: "modules", label: "Moduler & kode", badge: allModules.length },
          { id: "reports", label: "Renderrapporter", badge: reports.length },
          { id: "guide", label: "Guide & grenser" },
        ]}
        active={activeTab}
        onChange={setActiveTab}
      />

      {/* Tab 1: Canvas */}
      {activeTab === "canvas" && (
        <div className="flex flex-col gap-4">
          {(filters.search || filters.selectedKey) && (
            <div className="flex flex-wrap items-center gap-2 mono text-[12px] text-ink-2">
              <span>Aktive blokkfiltre:</span>
              {filters.period && <Pill dim="blue">periode: {filters.period}</Pill>}
              {filters.search && <Pill dim="blue">søk: {filters.search}</Pill>}
              {filters.selectedKey && <Pill dim="blue">valgt: {filters.selectedKey}</Pill>}
              <button
                type="button"
                onClick={() => setFilters({ period: "30d" })}
                className="px-2 py-0.5 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                Nullstill
              </button>
            </div>
          )}

          <WorkshopCanvas
            workshopId={workshop.id}
            layout={workshop.layout}
            modules={modulesMap}
            allModules={allModules}
            filters={filters}
            safeMode={effectiveSafeMode}
            readOnly={readOnly}
            latestReports={liveReports}
            onCommand={runCommand}
            onEmitFilter={(next) => setFilters((prev) => ({ ...prev, ...next }))}
            onRenderReport={handleRenderReport}
            onEmergencySafeMode={triggerEmergencySafeMode}
          />
        </div>
      )}

      {/* Tab 2: Module Library & Inline Code Editor (`F-125`, `F-126`) */}
      {activeTab === "modules" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-5 flex flex-col gap-3">
            <Panel>
              <PanelHeader
                title="Moduler"
                meta={`${allModules.filter((m) => m.readonly).length} start · ${allModules.filter((m) => !m.readonly).length} egne`}
              />
              <ul className="flex flex-col gap-2.5">
                {allModules.map((mod) => {
                  const selected = selectedModSlug === mod.slug;
                  const canRestore =
                    !mod.readonly &&
                    mod.goodVersion !== null &&
                    mod.activeVersion !== mod.goodVersion;
                  return (
                    <li
                      key={mod.slug}
                      className={cn(
                        "p-3 rounded-[10px] border bg-[color:var(--surface)] flex flex-col gap-2",
                        selected
                          ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                          : "border-[color:var(--border)]",
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-[14px] font-medium text-ink-1 break-words">
                            {mod.name}
                          </div>
                          <div className="mono text-[12px] text-ink-3">{mod.slug}</div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Pill dim={mod.readonly ? "neutral" : "blue"}>
                            {mod.readonly ? "Skrivebeskyttet" : `v${mod.activeVersion}`}
                          </Pill>
                          {mod.goodVersion !== null && (
                            <Pill dim="ok">godkjent v{mod.goodVersion}</Pill>
                          )}
                        </div>
                      </div>

                      {mod.description && (
                        <p className="text-[12px] text-ink-2 break-words">{mod.description}</p>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {!readOnly && (
                          <>
                            <button
                              type="button"
                              disabled={busyCmd}
                              onClick={() => {
                                void runCommand("add_block", {
                                  parentId: workshop.layout.id,
                                  module: mod.slug,
                                });
                                setActiveTab("canvas");
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:bg-[color:var(--primary-soft)] cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                              <span>Legg til</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setCloneSource(mod);
                                setCloneSlug(`${mod.slug}-egen`);
                                setCloneName(`${mod.name} (egen)`);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
                            >
                              <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                              <span>Klon</span>
                            </button>

                            {!mod.readonly && (
                              <button
                                type="button"
                                onClick={() => void openModuleEditor(mod)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                              >
                                <Code2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                <span>Rediger kode</span>
                              </button>
                            )}

                            {canRestore && (
                              <button
                                type="button"
                                onClick={() =>
                                  void runCommand("restore_good_version", { slug: mod.slug })
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] cursor-pointer"
                              >
                                <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} />
                                <span>Gjenopprett v{mod.goodVersion}</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Panel>

            {/* Clone form */}
            {cloneSource && !readOnly && (
              <Panel>
                <PanelHeader
                  title={`Klon modul: ${cloneSource.name}`}
                  actions={
                    <button
                      type="button"
                      onClick={() => setCloneSource(null)}
                      aria-label="Avbryt kloning"
                      className="text-ink-3 hover:text-ink-1 cursor-pointer"
                    >
                      <X className="w-4 h-4" strokeWidth={1.5} />
                    </button>
                  }
                />
                <form onSubmit={handleCloneSubmit} className="flex flex-col gap-3 text-[13px]">
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Ny slug (små bokstaver, tall, bindestrek)</span>
                    <input
                      type="text"
                      required
                      value={cloneSlug}
                      onChange={(e) => setCloneSlug(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="mono text-[12px] text-ink-3">Visningsnavn</span>
                    <input
                      type="text"
                      required
                      value={cloneName}
                      onChange={(e) => setCloneName(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1"
                    />
                  </label>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setCloneSource(null)}
                      className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 cursor-pointer"
                    >
                      Avbryt
                    </button>
                    <button
                      type="submit"
                      disabled={cloning}
                      className="px-3.5 py-1.5 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer"
                    >
                      {cloning ? "Kloner…" : "Opprett kopi"}
                    </button>
                  </div>
                </form>
              </Panel>
            )}
          </div>

          {/* Code editor & live CodeFindings panel */}
          <div className="lg:col-span-7">
            <Panel>
              <PanelHeader
                title={selectedMod ? `Kodeeditor: ${selectedMod.slug}` : "Kodeeditor"}
                meta={
                  selectedMod
                    ? `aktiv v${selectedMod.activeVersion} · godkjent ${selectedMod.goodVersion !== null ? `v${selectedMod.goodVersion}` : "ingen"}`
                    : "Klon en modul for å redigere"
                }
              />

              {!selectedMod ? (
                <EmptyState
                  title="Velg en egendefinert modul"
                  hint="Startmodulene er skrivebeskyttede. Klikk «Klon» på en startmodul for å lage en redigerbar kopi med Bun.Transpiler og live CodeFindings."
                />
              ) : readOnly ? (
                <EmptyState
                  inline
                  title="Kodeeditor er låst i lesemodus"
                  hint="Avslutt lesemodus for å kompilere og lagre egendefinerte moduler."
                />
              ) : (
                <form onSubmit={handleCompileSaveModule} className="flex flex-col gap-4">
                  <label className="flex flex-col gap-1.5">
                    <span className="label-caps text-ink-2">
                      TypeScript-kode (kun import fra &quot;workshop&quot; og &quot;kit&quot;)
                    </span>
                    <textarea
                      rows={16}
                      value={editorLoadingCode ? "Laster kildekode…" : editorCode}
                      disabled={editorLoadingCode}
                      onChange={(e) => setEditorCode(e.target.value)}
                      spellCheck={false}
                      className="px-3 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] leading-relaxed text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                    />
                  </label>

                  <label className="flex flex-col gap-1.5">
                    <span className="label-caps text-ink-2">RECIPE.md (valgfri dokumentasjon)</span>
                    <textarea
                      rows={4}
                      value={editorRecipe}
                      onChange={(e) => setEditorRecipe(e.target.value)}
                      className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1"
                    />
                  </label>

                  {compileMessage && (
                    <div
                      role="status"
                      className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
                      style={{
                        borderLeft: `3px solid ${codeFindings.length > 0 ? "var(--err)" : "var(--ok)"}`,
                      }}
                    >
                      {compileMessage}
                    </div>
                  )}

                  {/* Live CodeFindings from `PUT /api/workshop/modules/:slug` (`F-126`) */}
                  {codeFindings.length > 0 && (
                    <div
                      role="alert"
                      className="p-3.5 rounded-[10px] border border-[color:var(--border)] flex flex-col gap-2"
                      style={{ borderLeft: "3px solid var(--err)" }}
                    >
                      <div className="text-[13px] font-medium text-ink-1">
                        CodeFindings — kompilering blokkert ({codeFindings.length} funn)
                      </div>
                      <ul className="flex flex-col gap-1.5 mono text-[12px] text-ink-2">
                        {codeFindings.map((f, idx) => (
                          <li key={idx} className="break-words">
                            <span className="text-ink-1">Linje {f.line}</span> ·{" "}
                            <span className="text-ink-3">[{f.rule}]</span> — {f.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="submit"
                      disabled={compiling || editorLoadingCode}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase cursor-pointer hover:opacity-90 disabled:opacity-50"
                    >
                      <Save className="w-3.5 h-3.5" strokeWidth={1.5} />
                      <span>{compiling ? "Kompilerer…" : "Kompiler og lagre"}</span>
                    </button>
                  </div>
                </form>
              )}
            </Panel>
          </div>
        </div>
      )}

      {/* Tab 3: Render Reports & Design Lint (`F-128`) */}
      {activeTab === "reports" && (
        <Panel>
          <PanelHeader
            title="Sandkasse-renderrapporter & design-lint"
            meta={`${reports.length} lagrede rapporter (14d retensjon)`}
            actions={
              <button
                type="button"
                onClick={() => void loadWorkspace()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>Oppdater</span>
              </button>
            }
          />
          <DataTable
            columns={reportColumns}
            rows={reports}
            rowKey={(r) => String(r.id)}
            emptyLabel="Ingen renderrapporter mottatt fra sandkassene ennå."
            ariaLabel="Workshop renderrapporter"
          />
        </Panel>
      )}

      {/* Tab 4: Guide & Hard Limits (`F-125`, `F-126`) */}
      {activeTab === "guide" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <Panel className="lg:col-span-5">
            <PanelHeader title="Harde grenser (limits.ts)" />
            {limits ? (
              <dl className="flex flex-col gap-2 text-[13px]">
                {Object.entries(limits).map(([k, v]) => (
                  <div
                    key={k}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-[color:var(--border)]"
                  >
                    <dt className="mono text-[12px] text-ink-2">{k}</dt>
                    <dd className="mono text-[12px] text-ink-1">{String(v)}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <div className="mono text-[12px] text-ink-3">Laster grenser…</div>
            )}
          </Panel>

          <Panel className="lg:col-span-7">
            <PanelHeader title="Modul-API (workshop.d.ts)" />
            <pre className="p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 overflow-x-auto whitespace-pre-wrap break-words max-h-[560px]">
              {guideData?.typesDts || "Laster workshop.d.ts…"}
            </pre>
          </Panel>
        </div>
      )}
    </PageShell>
  );
}

// ── Route Entrypoint with Suspense ───────────────────────────────────────────

function WorkshopRouter() {
  const params = useSearchParams();
  const router = useRouter();
  const { readOnly } = useObserverMode();

  const id = params.get("id")?.trim() || null;
  const safeParam = params.get("safe") === "1";

  const handleOpenWorkshop = useCallback(
    (nextId: string, safe = false) => {
      router.push(
        `/workshop?id=${encodeURIComponent(nextId)}${safe ? "&safe=1" : ""}`,
      );
    },
    [router],
  );

  const handleSetUrlSafeMode = useCallback(
    (nextSafe: boolean) => {
      if (!id) return;
      router.replace(
        `/workshop?id=${encodeURIComponent(id)}${nextSafe ? "&safe=1" : ""}`,
      );
    },
    [router, id],
  );

  if (id) {
    return (
      <WorkshopDetailView
        workshopId={id}
        urlSafeMode={safeParam}
        readOnly={readOnly}
        onSetUrlSafeMode={handleSetUrlSafeMode}
      />
    );
  }

  return (
    <WorkshopOverview
      readOnly={readOnly}
      onOpenWorkshop={handleOpenWorkshop}
    />
  );
}

export default function WorkshopPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <Panel>
            <PanelHeader title="Workshop" />
            <div className="mono text-[13px] text-ink-3">Laster…</div>
          </Panel>
        </PageShell>
      }
    >
      <WorkshopRouter />
    </Suspense>
  );
}
