"use client";

/**
 * Declarative Dashboard Card Renderer (`F-114` – `F-119`).
 *
 * Renders all 19 widget kinds (`stat`, `live-metric`, `table`, `markdown`,
 * 7 Figure components, 8 Viz chart components) inside a flat 1px-bordered
 * 10px-radius panel with zero shadows.
 *
 * Features:
 * - Click cross-filtering (`aria-pressed`) across sibling cards
 * - Fullscreen zoom modal
 * - "Datagrunnlag" modal (raw table + source & freshness + per-card edit history)
 * - Per-card CSV/TSV/JSON/Excel/Print export via `<ExportMenu>`
 * - `data-sensitive` isolation for personal metrics in Observer mode
 * - Isolated ErrorBoundary + client render telemetry (`drawn`/`nan`/`empty_chart`/`script_error`)
 */

import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Database,
  Filter,
  Maximize2,
  Pencil,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ExportMenu } from "@/components/ExportMenu";
import { DataTable, type DataTableColumn } from "@/components/controls/DataTable";
import {
  FigureBars,
  FigureDaySchedule,
  FigureFlow,
  FigureLevels,
  FigureMatrix,
  FigureSteps,
  FigureTrack,
  type DayScheduleRow,
  type FigureBarItem,
  type FigureLevelRow,
  type FigureStepItem,
  type FlowEdge,
  type FlowNode,
  type MatrixColumn,
  type MatrixRow,
  type TrackStep,
} from "@/components/figures";
import {
  ChartGlyph,
  StatTile,
  VizCombo,
  VizHeatmap,
  VizMultiples,
  VizRanking,
  VizRing,
  VizScatter,
  VizSparkline,
  VizWaterfall,
  type ChartGlyphKind,
  type StatTileDim,
  type VizComboDatum,
  type VizMultipleSeries,
  type VizRankingItem,
  type VizRingSlice,
  type VizScatterPoint,
  type VizWaterfallStep,
} from "@/components/viz";
import {
  EmptyState,
  Marker,
  Pill,
  TechDetailsModal,
  type TechDetailTab,
} from "@/components/ui/chrome";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import type { ExportColumn } from "@/lib/export";
import type { FigureTone } from "@/lib/viz-types";

// ── Shared Dashboard Domain Types (aligned with PULSE/lib/dashboard-editor.ts) ──

export const ALLOWED_DASHBOARD_SOURCES = [
  "pulse.health",
  "pulse.usage",
  "pulse.work",
  "pulse.telos",
  "pulse.wishes",
  "pulse.jobs",
  "pulse.traffic",
  "pulse.security",
  "pulse.freshness",
  "markdown.note",
] as const;

export type DashboardSourceType = (typeof ALLOWED_DASHBOARD_SOURCES)[number];

export const DASHBOARD_SOURCE_LABELS: Record<DashboardSourceType, string> = {
  "pulse.health": "Pulse-helse",
  "pulse.usage": "AI-bruk & grenser",
  "pulse.work": "Arbeidsspor",
  "pulse.telos": "TELOS-dokumenter",
  "pulse.wishes": "Endringsønsker (aggregat)",
  "pulse.jobs": "Planlagte jobber",
  "pulse.traffic": "Lokal HTTP-trafikk",
  "pulse.security": "Sikkerhetssignaler",
  "pulse.freshness": "Dataferskhet",
  "markdown.note": "Markdown-notat",
};

export const PERSONAL_DASHBOARD_SOURCES: ReadonlySet<DashboardSourceType> = new Set([
  "pulse.work",
  "pulse.telos",
  "pulse.wishes",
  "pulse.usage",
]);

export const ALLOWED_CARD_KINDS = [
  "stat",
  "live-metric",
  "table",
  "markdown",
  "figure-bars",
  "figure-day-schedule",
  "figure-flow",
  "figure-levels",
  "figure-matrix",
  "figure-steps",
  "figure-track",
  "viz-ranking",
  "viz-heatmap",
  "viz-multiples",
  "viz-scatter",
  "viz-waterfall",
  "viz-combo",
  "viz-ring",
  "viz-sparkline",
] as const;

export type DashboardCardKind = (typeof ALLOWED_CARD_KINDS)[number];

export const ALLOWED_PERIODS = ["7d", "30d", "90d", "ytd", "custom"] as const;
export type DashboardPeriod = (typeof ALLOWED_PERIODS)[number];

export type DashboardLayout = "grid" | "story";
export type DashboardAuthor = "user" | "ai" | "automation";

export interface DashboardCardSource {
  type: DashboardSourceType;
  query?: Record<string, unknown>;
  content?: string;
}

export interface DashboardCardSpec {
  id: string;
  title: string;
  kind: DashboardCardKind;
  source: DashboardCardSource;
  span?: number;
  height?: number;
  sensitive?: boolean;
  options?: Record<string, unknown>;
}

export interface DashboardPageSpec {
  id: string;
  title: string;
  cards: DashboardCardSpec[];
}

export interface DashboardFiltersSpec {
  period?: DashboardPeriod;
  from?: string;
  to?: string;
  crossFilters?: Record<string, string>;
}

export interface DashboardSpec {
  title: string;
  description?: string;
  layout: DashboardLayout;
  filters: DashboardFiltersSpec;
  pages: DashboardPageSpec[];
}

export interface DashboardCardSignatureEntry {
  id: string;
  kind: DashboardCardKind;
  sourceType: DashboardSourceType;
  span: number;
}

export interface DashboardSignature {
  pageCount: number;
  cardCount: number;
  layout: DashboardLayout;
  cards: DashboardCardSignatureEntry[];
}

export interface DashboardTemplateSummary {
  id: string;
  title: string;
  description: string;
  layout: DashboardLayout;
  signature: DashboardSignature;
}

export interface DashboardSummaryRecord {
  id: string;
  title: string;
  description: string | null;
  layout: DashboardLayout;
  status: string;
  starred: boolean;
  hasDraft: boolean;
  verifiedAt: string | null;
  verifiedBy: string | null;
  version: number;
  signature: DashboardSignature;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardDetailRecord extends DashboardSummaryRecord {
  spec: DashboardSpec;
  draftSpec: DashboardSpec | null;
}

export interface DashboardVersionRecord {
  id: number;
  dashboardId: string;
  version: number;
  author: DashboardAuthor;
  summary: string | null;
  spec: DashboardSpec;
  createdAt: string;
}

export interface DashboardCardHistoryRecord {
  id: number;
  dashboardId: string;
  cardId: string;
  version: number;
  author: DashboardAuthor;
  opType: string;
  before: DashboardCardSpec | null;
  after: DashboardCardSpec | null;
  createdAt: string;
}

export interface SourceQueryResult {
  source: DashboardSourceType;
  ok: boolean;
  available: boolean;
  empty: boolean;
  fetchedAt: string;
  durationMs?: number;
  metrics?: Record<string, number | string | boolean | null>;
  rows?: Array<Record<string, unknown>>;
  content?: string;
  warnings?: string[];
  error?: string;
}

export interface SourceTestResult {
  ok: boolean;
  sourceType?: DashboardSourceType;
  code?: string;
  message?: string;
  durationMs: number;
  available: boolean;
  empty: boolean;
  rowCount: number;
  columns: string[];
  sample: Array<Record<string, unknown>>;
  metrics?: Record<string, number | string | boolean | null>;
  contentPreview?: string;
  warnings: string[];
  fetchedAt: string;
}

export type DashboardOperation =
  | { op: "add_page"; pageId?: string; title: string; index?: number }
  | { op: "remove_page"; pageId: string }
  | { op: "rename_page"; pageId: string; title: string }
  | {
      op: "add_card";
      pageId: string;
      card: Omit<DashboardCardSpec, "id"> & { id?: string };
      index?: number;
    }
  | {
      op: "update_card";
      cardId: string;
      pageId?: string;
      patch: Partial<Omit<DashboardCardSpec, "id">>;
    }
  | { op: "remove_card"; cardId: string; pageId?: string }
  | { op: "move_card"; cardId: string; toPageId: string; toIndex?: number }
  | { op: "set_title"; title: string; description?: string }
  | { op: "set_layout"; layout: DashboardLayout }
  | { op: "set_filters"; filters: DashboardFiltersSpec };

export interface CrossFilterSelection {
  field: string;
  value: string;
  sourceCardId: string;
}

export interface CardTelemetryEvent {
  cardId: string;
  kind: "drawn" | "nan" | "empty_chart" | "labels_overlap" | "script_error";
  message?: string;
}

export interface CardKindMeta {
  label: string;
  group: "core" | "figure" | "viz";
  glyph: ChartGlyphKind;
}

export const CARD_KIND_META: Record<DashboardCardKind, CardKindMeta> = {
  stat: { label: "Nøkkeltall", group: "core", glyph: "line" },
  "live-metric": { label: "Live-metrikker", group: "core", glyph: "rank" },
  table: { label: "Datatabell", group: "core", glyph: "table" },
  markdown: { label: "Markdown-notat", group: "core", glyph: "figure" },
  "figure-bars": { label: "Figur: Søyler", group: "figure", glyph: "bar" },
  "figure-day-schedule": { label: "Figur: 24t døgnplan", group: "figure", glyph: "stacked" },
  "figure-flow": { label: "Figur: Flytkart", group: "figure", glyph: "figure" },
  "figure-levels": { label: "Figur: Nivåer", group: "figure", glyph: "rank" },
  "figure-matrix": { label: "Figur: Matrise", group: "figure", glyph: "heat" },
  "figure-steps": { label: "Figur: Prosess-steg", group: "figure", glyph: "figure" },
  "figure-track": { label: "Figur: Livssyklus-spor", group: "figure", glyph: "figure" },
  "viz-ranking": { label: "Graf: Rangering", group: "viz", glyph: "rank" },
  "viz-heatmap": { label: "Graf: Varmekart", group: "viz", glyph: "heat" },
  "viz-multiples": { label: "Graf: Smågrafer", group: "viz", glyph: "line" },
  "viz-scatter": { label: "Graf: Spredning", group: "viz", glyph: "scatter" },
  "viz-waterfall": { label: "Graf: Fossefall", group: "viz", glyph: "waterfall" },
  "viz-combo": { label: "Graf: Kombo (søyle+linje)", group: "viz", glyph: "stacked" },
  "viz-ring": { label: "Graf: Ring", group: "viz", glyph: "ring" },
  "viz-sparkline": { label: "Graf: Gnistlinje", group: "viz", glyph: "line" },
};

export function glyphKindForCard(kind: DashboardCardKind): ChartGlyphKind {
  return CARD_KIND_META[kind]?.glyph ?? "bar";
}

// ── Error Boundary per Card ──────────────────────────────────────────────────

interface CardErrorBoundaryProps {
  cardId: string;
  onError?: (err: Error) => void;
  children: ReactNode;
}

interface CardErrorBoundaryState {
  error: Error | null;
}

class CardErrorBoundary extends Component<CardErrorBoundaryProps, CardErrorBoundaryState> {
  state: CardErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): CardErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onError?.(error);
  }

  componentDidUpdate(prevProps: CardErrorBoundaryProps): void {
    if (prevProps.cardId !== this.props.cardId && this.state.error) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div
          role="alert"
          className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-4 text-[13px] text-ink-2"
          style={{ borderLeft: "3px solid var(--err)" }}
        >
          <div className="flex items-center gap-2 text-ink-1 font-medium mb-1">
            <Marker dim="err" />
            <span>Kortet kunne ikke tegnes</span>
          </div>
          <p className="break-words">{this.state.error.message || "Ukjent renderfeil"}</p>
        </div>
      );
    }
    return this.props.children;
  }
}

// ── Data Shaping Helpers ─────────────────────────────────────────────────────

const VIZ_TONES: readonly FigureTone[] = ["1", "2", "3", "4", "5", "6", "7", "8"];

function toneAt(idx: number): FigureTone {
  return VIZ_TONES[idx % VIZ_TONES.length] ?? "1";
}

function readLabel(row: Record<string, unknown>, idx: number): string {
  const candidates = [row.label, row.name, row.title, row.status, row.id, row.day];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return `Rad ${idx + 1}`;
}

function readNumericValue(row: Record<string, unknown>): number | null {
  const candidates = [row.value, row.count, row.total, row.pct, row.durationMs, row.size];
  for (const c of candidates) {
    if (typeof c === "number") return Number.isFinite(c) ? c : Number.NaN;
    if (typeof c === "string" && c.trim() !== "") {
      const n = Number(c);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function hasAnyNaN(result: SourceQueryResult | null | undefined): boolean {
  if (!result) return false;
  if (result.metrics) {
    for (const v of Object.values(result.metrics)) {
      if (typeof v === "number" && Number.isNaN(v)) return true;
    }
  }
  if (result.rows) {
    for (const r of result.rows) {
      for (const v of Object.values(r)) {
        if (typeof v === "number" && Number.isNaN(v)) return true;
      }
    }
  }
  return false;
}

function formatDateTimeShort(iso?: string | null): string {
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

function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return "—";
  if (Number.isInteger(v)) return v.toLocaleString("nb-NO");
  return v.toLocaleString("nb-NO", { maximumFractionDigits: 1 });
}

function deriveNormalizedRows(result: SourceQueryResult | null | undefined): Array<Record<string, unknown>> {
  if (!result) return [];
  if (Array.isArray(result.rows) && result.rows.length > 0) {
    return result.rows;
  }
  if (result.metrics && Object.keys(result.metrics).length > 0) {
    return Object.entries(result.metrics).map(([k, v]) => ({
      label: k,
      value: v,
    }));
  }
  return [];
}

function applyCrossFilter(
  rows: Array<Record<string, unknown>>,
  crossFilter: CrossFilterSelection | null | undefined,
  cardId: string,
): Array<Record<string, unknown>> {
  if (!crossFilter || crossFilter.sourceCardId === cardId) return rows;
  const target = crossFilter.value.toLowerCase();
  const field = crossFilter.field;
  const filtered = rows.filter((r) => {
    const direct = r[field];
    if (direct !== undefined && String(direct).toLowerCase() === target) return true;
    return Object.values(r).some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(target));
  });
  return filtered;
}

function pickPrimaryMetric(result: SourceQueryResult | null | undefined): {
  label: string;
  value: string;
  dim: StatTileDim;
  numericSeries: Array<number | null>;
} {
  if (!result) {
    return { label: "Verdi", value: "—", dim: "neutral", numericSeries: [] };
  }
  const metrics = result.metrics ?? {};
  const entries = Object.entries(metrics);
  const rows = result.rows ?? [];
  const numericSeries = rows
    .map((r) => readNumericValue(r))
    .map((n) => (n !== null && Number.isFinite(n) ? n : null));

  if (entries.length > 0) {
    const [firstKey, firstVal] = entries[0]!;
    const strVal =
      firstVal === null || firstVal === undefined
        ? "—"
        : typeof firstVal === "number"
          ? formatNumber(firstVal)
          : String(firstVal);
    let dim: StatTileDim = "blue";
    if (strVal === "healthy" || strVal === "ok" || strVal === "fresh") dim = "ok";
    else if (strVal === "error" || strVal === "failed") dim = "err";
    else if (firstKey.toLowerCase().includes("fail") && Number(firstVal) > 0) dim = "warn";
    return { label: firstKey, value: strVal, dim, numericSeries };
  }

  return {
    label: "Antall",
    value: formatNumber(rows.length),
    dim: rows.length > 0 ? "blue" : "neutral",
    numericSeries,
  };
}

function buildColumnsForRows(rows: Array<Record<string, unknown>>): DataTableColumn<Record<string, unknown>>[] {
  if (rows.length === 0) {
    return [
      { id: "label", label: "Element", sortType: "text" },
      { id: "value", label: "Verdi", align: "right", sortType: "number" },
    ];
  }
  const keys = Array.from(
    new Set(rows.slice(0, 20).flatMap((r) => Object.keys(r))),
  ).slice(0, 8);

  return keys.map((key) => {
    const sample = rows.find((r) => r[key] !== null && r[key] !== undefined)?.[key];
    const isNum = typeof sample === "number";
    const isDate =
      typeof sample === "string" &&
      (key.toLowerCase().endsWith("at") || /^\d{4}-\d{2}-\d{2}/.test(sample));

    return {
      id: key,
      label: key,
      align: isNum ? "right" : "left",
      sortType: isNum ? "number" : isDate ? "date" : "text",
      accessor: (row) => row[key],
      render: (row) => {
        const v = row[key];
        if (v === null || v === undefined) return "—";
        if (typeof v === "number") return formatNumber(v);
        if (typeof v === "string" && isDate && v.length >= 16) {
          return formatDateTimeShort(v);
        }
        if (typeof v === "object") return JSON.stringify(v);
        return String(v);
      },
    };
  });
}

// ── Widget Body Renderer (All 19 Kinds) ──────────────────────────────────────

interface WidgetBodyProps {
  card: DashboardCardSpec;
  result: SourceQueryResult | null;
  loading: boolean;
  filteredRows: Array<Record<string, unknown>>;
  activeCrossFilter: CrossFilterSelection | null;
  onToggleCrossFilter?: (field: string, value: string) => void;
  expanded?: boolean;
}

function WidgetBody({
  card,
  result,
  loading,
  filteredRows,
  activeCrossFilter,
  onToggleCrossFilter,
  expanded = false,
}: WidgetBodyProps) {
  if (loading && !result && card.source.type !== "markdown.note") {
    return (
      <div className="py-6 text-[13px] text-ink-3 mono" role="status">
        Henter data fra {card.source.type}…
      </div>
    );
  }

  if (result && !result.ok) {
    return (
      <div
        role="alert"
        className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-3.5 text-[13px] text-ink-2"
        style={{ borderLeft: "3px solid var(--err)" }}
      >
        <div className="flex items-center gap-2 text-ink-1 font-medium mb-1">
          <Marker dim="err" />
          <span>Datakilde utilgjengelig</span>
        </div>
        <p className="break-words">{result.error || "Kunne ikke lese data fra kilden."}</p>
      </div>
    );
  }

  const rawRows = filteredRows;
  const numericRows = rawRows.map((r, idx) => ({
    row: r,
    label: readLabel(r, idx),
    value: readNumericValue(r) ?? 0,
    status: typeof r.status === "string" ? r.status : undefined,
  }));

  switch (card.kind) {
    case "markdown": {
      const text = result?.content ?? card.source.content ?? "";
      if (!text.trim()) {
        return (
          <EmptyState
            inline
            title="Tomt notatkort"
            hint="Rediger kortet for å legge til Markdown-innhold."
          />
        );
      }
      return <MarkdownRenderer content={text} />;
    }

    case "stat": {
      const primary = pickPrimaryMetric(result);
      const secondaryMetrics = Object.entries(result?.metrics ?? {}).slice(1, 4);
      const hasSpark = primary.numericSeries.filter((n) => n !== null).length >= 2;
      return (
        <StatTile
          label={DASHBOARD_SOURCE_LABELS[card.source.type]}
          value={primary.value}
          dim={primary.dim}
          sparkline={hasSpark ? { values: primary.numericSeries, tone: "1" } : undefined}
          sub={
            secondaryMetrics.length > 0 ? (
              <div className="flex flex-wrap gap-x-4 gap-y-1 mono text-[12px] text-ink-2">
                {secondaryMetrics.map(([k, v]) => (
                  <span key={k}>
                    <span className="text-ink-3">{k}: </span>
                    <span className="text-ink-1 tabular-nums">
                      {v === null || v === undefined ? "—" : String(v)}
                    </span>
                  </span>
                ))}
              </div>
            ) : result?.available === false ? (
              "Ingen data registrert på disk ennå."
            ) : (
              `Oppdatert ${formatDateTimeShort(result?.fetchedAt)}`
            )
          }
          className="border-0 p-0"
        />
      );
    }

    case "live-metric": {
      const entries = Object.entries(result?.metrics ?? {});
      if (entries.length === 0 && rawRows.length === 0) {
        return (
          <EmptyState
            inline
            title="Ingen live-metrikker"
            hint={`Kilden ${card.source.type} returnerte ingen målinger ennå.`}
          />
        );
      }
      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 mono text-[12px] text-ink-2">
            <span className="fig-hub" aria-hidden="true">
              <i />
            </span>
            <span>Live fra {card.source.type}</span>
            <span className="text-ink-3">· {formatDateTimeShort(result?.fetchedAt)}</span>
          </div>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {entries.map(([key, val], idx) => (
              <div
                key={key}
                className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 py-2.5 min-w-0"
              >
                <dt className="flex items-center gap-1.5 mono text-[12px] text-ink-3 mb-1">
                  <span
                    className="fig-key"
                    aria-hidden="true"
                    style={{ color: `var(--viz-${(idx % 8) + 1})` }}
                  />
                  <span className="break-words">{key}</span>
                </dt>
                <dd className="font-display text-[22px] font-medium text-ink-1 tabular-nums break-words">
                  {val === null || val === undefined
                    ? "—"
                    : typeof val === "number"
                      ? formatNumber(val)
                      : String(val)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      );
    }

    case "table": {
      const columns = buildColumnsForRows(rawRows);
      return (
        <DataTable
          columns={columns}
          rows={rawRows}
          rowKey={(row, idx) => `${readLabel(row, idx)}-${idx}`}
          getRowLabel={(row, idx) => readLabel(row, idx)}
          onRowClick={
            onToggleCrossFilter
              ? (row, idx) => onToggleCrossFilter("label", readLabel(row, idx))
              : undefined
          }
          emptyLabel={`Ingen rader fra ${card.source.type}`}
          ariaLabel={card.title}
        />
      );
    }

    case "figure-bars": {
      const items: FigureBarItem[] = numericRows.slice(0, 24).map((r, idx) => ({
        label: r.label,
        value: Number.isFinite(r.value) ? Math.max(0, r.value) : 0,
        tone: toneAt(idx),
      }));
      return (
        <FigureBars
          items={items}
          height={expanded ? 300 : 210}
          ariaLabel={card.title}
        />
      );
    }

    case "figure-day-schedule": {
      const grouped = new Map<string, { minutes: number[]; status?: DayScheduleRow["status"] }>();
      for (const item of numericRows) {
        const tsRaw =
          typeof item.row.startedAt === "string"
            ? item.row.startedAt
            : typeof item.row.updatedAt === "string"
              ? item.row.updatedAt
              : null;
        let minOfDay = 0;
        if (tsRaw) {
          const d = new Date(tsRaw);
          if (Number.isFinite(d.getTime())) {
            minOfDay = d.getHours() * 60 + d.getMinutes();
          }
        }
        const existing = grouped.get(item.label) ?? { minutes: [] };
        existing.minutes.push(minOfDay);
        if (item.status === "error" || item.status === "failed") existing.status = "bad";
        else if (item.status === "paused") existing.status = "paused";
        else if (!existing.status) existing.status = "ok";
        grouped.set(item.label, existing);
      }

      const scheduleRows: DayScheduleRow[] = Array.from(grouped.entries())
        .slice(0, 20)
        .map(([name, info], idx) => ({
          id: `day-${idx}`,
          name,
          schedule: `${info.minutes.length} kjøring${info.minutes.length === 1 ? "" : "er"}`,
          minutes: info.minutes.sort((a, b) => a - b),
          runsPerDay: info.minutes.length,
          status: info.status ?? "ok",
          tone: info.status === "bad" ? "bad" : toneAt(idx),
        }));

      const now = new Date();
      const nowMinute = now.getHours() * 60 + now.getMinutes();

      return (
        <FigureDaySchedule
          rows={scheduleRows}
          nowMinute={nowMinute}
          ariaLabel={card.title}
        />
      );
    }

    case "figure-flow": {
      const visible = numericRows.slice(0, 4);
      if (visible.length === 0) {
        return (
          <EmptyState
            inline
            title="Ingen flytdata"
            hint={`Kilden ${card.source.type} returnerte 0 noder.`}
          />
        );
      }
      const nodes: FlowNode[] = [
        {
          id: "src",
          label: DASHBOARD_SOURCE_LABELS[card.source.type],
          sub: card.source.type,
          x: 24,
          y: 78,
          w: 210,
          h: 64,
          tone: "primary",
        },
      ];
      const edges: FlowEdge[] = [];
      const rowHeight = 56;
      const gap = 14;
      visible.forEach((item, idx) => {
        const y = 16 + idx * (rowHeight + gap);
        const nodeId = `item-${idx}`;
        nodes.push({
          id: nodeId,
          label: item.label,
          value: formatNumber(item.value),
          x: 340,
          y,
          w: 280,
          h: rowHeight,
          tone: toneAt(idx),
        });
        edges.push({ from: "src", to: nodeId, fromSide: "right", toSide: "left", tone: toneAt(idx) });
      });
      const height = Math.max(210, 32 + visible.length * (rowHeight + gap));
      return (
        <FigureFlow
          width={960}
          height={height}
          nodes={nodes}
          edges={edges}
          ariaLabel={card.title}
        />
      );
    }

    case "figure-levels": {
      const maxVal = Math.max(1, ...numericRows.map((r) => Math.max(0, r.value)));
      const levelRows: FigureLevelRow[] = numericRows.slice(0, 12).map((r, idx) => ({
        id: `lvl-${idx}`,
        label: r.label,
        rule: r.status ?? (typeof r.row.resetsAt === "string" ? `Til ${formatDateTimeShort(r.row.resetsAt)}` : undefined),
        count: formatNumber(r.value),
        share: Math.max(0, Math.min(100, (Math.max(0, r.value) / maxVal) * 100)),
        tone: toneAt(idx),
      }));
      return <FigureLevels rows={levelRows} ariaLabel={card.title} />;
    }

    case "figure-matrix": {
      const statuses = Array.from(
        new Set(numericRows.map((r) => r.status ?? "registrert")),
      ).slice(0, 4);
      const columns: MatrixColumn[] = (statuses.length > 0 ? statuses : ["registrert"]).map(
        (s, idx) => ({
          id: s,
          label: s,
          tone: toneAt(idx),
        }),
      );
      const rows: MatrixRow[] = numericRows.slice(0, 8).map((item, idx) => {
        const colId = item.status ?? "registrert";
        const cells: MatrixRow["cells"] = {};
        for (const col of columns) {
          cells[col.id] =
            col.id === colId
              ? {
                  colId: col.id,
                  order: idx + 1,
                  summary: formatNumber(item.value),
                  state: "hit",
                }
              : {
                  colId: col.id,
                  summary: "—",
                  state: "idle",
                };
        }
        return {
          id: `mrow-${idx}`,
          label: item.label,
          cells,
        };
      });
      if (rows.length === 0) {
        return <EmptyState inline title="Ingen matriserader" hint={`Ingen data fra ${card.source.type}.`} />;
      }
      return <FigureMatrix columns={columns} rows={rows} ariaLabel={card.title} />;
    }

    case "figure-steps": {
      const steps: FigureStepItem[] = numericRows.slice(0, 8).map((item, idx) => {
        const st = item.status?.toLowerCase() ?? "";
        const state: FigureStepItem["state"] =
          st === "ok" || st === "done" || st === "healthy" || st === "fresh"
            ? "done"
            : st === "error" || st === "failed"
              ? "stopped"
              : st === "running" || st === "in_progress"
                ? "current"
                : "plain";
        return {
          id: `step-${idx}`,
          label: item.label,
          detail: formatNumber(item.value),
          code: item.status,
          state,
        };
      });
      if (steps.length === 0) {
        return <EmptyState inline title="Ingen steg å vise" hint={`Ingen data fra ${card.source.type}.`} />;
      }
      return <FigureSteps steps={steps} ariaLabel={card.title} />;
    }

    case "figure-track": {
      const steps: TrackStep[] = numericRows.slice(0, 6).map((item, idx) => ({
        id: `trk-${idx}`,
        label: item.label,
        code: item.status ?? formatNumber(item.value),
        kind:
          item.status === "error" || item.status === "failed"
            ? "check"
            : idx === 0
              ? "acting"
              : "passive",
      }));
      if (steps.length === 0) {
        return <EmptyState inline title="Ingen spordata" hint={`Ingen data fra ${card.source.type}.`} />;
      }
      return <FigureTrack steps={steps} ariaLabel={card.title} />;
    }

    case "viz-ranking": {
      const items: VizRankingItem[] = numericRows.map((item, idx) => ({
        id: `rk-${idx}-${item.label}`,
        label: item.label,
        sublabel: item.status,
        value: Number.isFinite(item.value) ? item.value : 0,
        tone: toneAt(idx),
      }));
      return (
        <VizRanking
          items={items}
          initialLimit={expanded ? 25 : 8}
          ariaLabel={card.title}
        />
      );
    }

    case "viz-heatmap": {
      const rowLabels = numericRows.slice(0, 12).map((r) => r.label);
      const numericKeys = Array.from(
        new Set(
          rawRows.slice(0, 12).flatMap((r) =>
            Object.entries(r)
              .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
              .map(([k]) => k),
          ),
        ),
      ).slice(0, 6);
      const cols = numericKeys.length > 0 ? numericKeys : ["value"];
      const matrix = numericRows.slice(0, 12).map((item) =>
        cols.map((col) => {
          const v = item.row[col];
          return typeof v === "number" && Number.isFinite(v) ? v : item.value;
        }),
      );
      return (
        <VizHeatmap
          rows={rowLabels}
          cols={cols}
          values={matrix}
          scale="sequential"
          showValues={rowLabels.length <= 10 && cols.length <= 5}
          ariaLabel={card.title}
          onCellSelect={
            onToggleCrossFilter
              ? (rIdx) => {
                  const lbl = rowLabels[rIdx];
                  if (lbl) onToggleCrossFilter("label", lbl);
                }
              : undefined
          }
        />
      );
    }

    case "viz-multiples": {
      const byGroup = new Map<string, number[]>();
      numericRows.forEach((item) => {
        const key = item.status ?? item.label;
        const arr = byGroup.get(key) ?? [];
        arr.push(item.value);
        byGroup.set(key, arr);
      });
      const series: VizMultipleSeries[] = Array.from(byGroup.entries())
        .slice(0, 8)
        .map(([label, vals], idx) => ({
          id: label,
          label,
          values: vals.length === 1 ? [0, vals[0]!] : vals,
          tone: toneAt(idx),
          latestFormatted: formatNumber(vals[vals.length - 1] ?? 0),
        }));
      return (
        <VizMultiples
          series={series}
          activeId={activeCrossFilter?.sourceCardId === card.id ? activeCrossFilter.value : null}
          onSelectSeries={
            onToggleCrossFilter
              ? (id) => {
                  if (id) onToggleCrossFilter("label", id);
                }
              : undefined
          }
          ariaLabel={card.title}
        />
      );
    }

    case "viz-scatter": {
      const points: VizScatterPoint[] = numericRows.slice(0, 30).map((item, idx) => ({
        id: `pt-${idx}`,
        label: item.label,
        x: idx + 1,
        y: Number.isFinite(item.value) ? item.value : 0,
        tone: toneAt(idx),
        group: item.status,
      }));
      return (
        <VizScatter
          points={points}
          xLabel="Rekkefølge"
          yLabel="Verdi"
          height={expanded ? 340 : 240}
          ariaLabel={card.title}
          onSelectPoint={
            onToggleCrossFilter ? (pt) => onToggleCrossFilter("label", pt.label) : undefined
          }
        />
      );
    }

    case "viz-waterfall": {
      const slice = numericRows.slice(0, 10);
      const steps: VizWaterfallStep[] = slice.map((item, idx) => ({
        id: `wf-${idx}`,
        label: item.label,
        kind: idx === 0 ? "start" : "delta",
        total: idx === 0 ? item.value : undefined,
        delta: idx === 0 ? undefined : item.value,
      }));
      if (slice.length > 1) {
        const sum = slice.reduce((acc, s) => acc + s.value, 0);
        steps.push({ id: "wf-total", label: "Totalt", kind: "total", total: sum });
      }
      return <VizWaterfall steps={steps} height={expanded ? 300 : 230} ariaLabel={card.title} />;
    }

    case "viz-combo": {
      const data: VizComboDatum[] = numericRows.slice(0, 16).map((item, idx, arr) => {
        const windowSlice = arr.slice(Math.max(0, idx - 2), idx + 1);
        const avg =
          windowSlice.reduce((sum, x) => sum + x.value, 0) / Math.max(1, windowSlice.length);
        return {
          label: item.label,
          bar: item.value,
          line: Number(avg.toFixed(1)),
        };
      });
      return (
        <VizCombo
          data={data}
          barLabel="Verdi"
          lineLabel="Glidende snitt"
          height={expanded ? 300 : 230}
          ariaLabel={card.title}
        />
      );
    }

    case "viz-ring": {
      const slices: VizRingSlice[] = numericRows
        .filter((r) => r.value > 0)
        .map((item, idx) => ({
          id: `ring-${idx}-${item.label}`,
          label: item.label,
          value: item.value,
          tone: toneAt(idx),
        }));
      const total = slices.reduce((sum, s) => sum + s.value, 0);
      return (
        <VizRing
          slices={slices}
          centerValue={formatNumber(total)}
          centerLabel="Totalt"
          ariaLabel={card.title}
        />
      );
    }

    case "viz-sparkline": {
      const values = numericRows.map((r) => (Number.isFinite(r.value) ? r.value : null));
      const latest = values.filter((v): v is number => v !== null).at(-1);
      if (values.length === 0) {
        return (
          <EmptyState
            inline
            title="Ingen trenddata"
            hint={`Kilden ${card.source.type} har ingen datapunkter ennå.`}
          />
        );
      }
      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-display text-[26px] font-medium text-ink-1 tabular-nums">
              {latest !== undefined ? formatNumber(latest) : "—"}
            </span>
            <span className="mono text-[12px] text-ink-3">
              {values.length} punkter · {card.source.type}
            </span>
          </div>
          <VizSparkline
            values={values}
            width={expanded ? 640 : 320}
            height={expanded ? 90 : 54}
            tone="1"
            ariaLabel={card.title}
            className="w-full"
          />
        </div>
      );
    }
  }
}

// ── Main DashboardCard Component ─────────────────────────────────────────────

export interface DashboardCardProps {
  dashboardId: string;
  card: DashboardCardSpec;
  result: SourceQueryResult | null;
  loading?: boolean;
  readOnly?: boolean;
  activeCrossFilter?: CrossFilterSelection | null;
  onCrossFilter?: (selection: CrossFilterSelection | null) => void;
  onEdit?: (card: DashboardCardSpec) => void;
  onDelete?: (card: DashboardCardSpec) => void;
  onMove?: (card: DashboardCardSpec, direction: "up" | "down") => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onTelemetry?: (event: CardTelemetryEvent) => void;
  className?: string;
}

export function DashboardCard({
  dashboardId,
  card,
  result,
  loading = false,
  readOnly = false,
  activeCrossFilter = null,
  onCrossFilter,
  onEdit,
  onDelete,
  onMove,
  canMoveUp = false,
  canMoveDown = false,
  onTelemetry,
  className,
}: DashboardCardProps) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const [basisOpen, setBasisOpen] = useState(false);
  const [cardHistory, setCardHistory] = useState<DashboardCardHistoryRecord[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const isSensitive = Boolean(card.sensitive) || PERSONAL_DASHBOARD_SOURCES.has(card.source.type);
  const normalizedRows = useMemo(() => deriveNormalizedRows(result), [result]);
  const filteredRows = useMemo(
    () => applyCrossFilter(normalizedRows, activeCrossFilter, card.id),
    [normalizedRows, activeCrossFilter, card.id],
  );

  // Extract up to 6 distinct categorical values for direct aria-pressed cross-filter chips
  const filterOptions = useMemo(() => {
    if (card.kind === "markdown" || normalizedRows.length < 2) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = 0; i < normalizedRows.length && out.length < 6; i++) {
      const lbl = readLabel(normalizedRows[i]!, i);
      if (!seen.has(lbl)) {
        seen.add(lbl);
        out.push(lbl);
      }
    }
    return out;
  }, [card.kind, normalizedRows]);

  const handleToggleCrossFilter = useCallback(
    (field: string, value: string) => {
      if (!onCrossFilter) return;
      if (
        activeCrossFilter &&
        activeCrossFilter.sourceCardId === card.id &&
        activeCrossFilter.value === value
      ) {
        onCrossFilter(null);
      } else {
        onCrossFilter({ field, value, sourceCardId: card.id });
      }
    },
    [onCrossFilter, activeCrossFilter, card.id],
  );

  // Report render telemetry (`drawn` / `nan` / `empty_chart`) whenever data settles
  useEffect(() => {
    if (loading || !onTelemetry) return;
    if (card.source.type === "markdown.note") {
      onTelemetry({ cardId: card.id, kind: "drawn" });
      return;
    }
    if (!result) return;
    if (!result.ok) {
      onTelemetry({
        cardId: card.id,
        kind: "script_error",
        message: result.error ?? "Datakilde feilet",
      });
      return;
    }
    if (hasAnyNaN(result)) {
      onTelemetry({
        cardId: card.id,
        kind: "nan",
        message: `NaN-verdi oppdaget i ${card.source.type}`,
      });
      return;
    }
    const isChart = card.kind.startsWith("viz-") || card.kind.startsWith("figure-");
    if (isChart && result.empty) {
      onTelemetry({
        cardId: card.id,
        kind: "empty_chart",
        message: `Tomt datagrunnlag for ${card.kind}`,
      });
      return;
    }
    onTelemetry({ cardId: card.id, kind: "drawn" });
  }, [loading, result, card.id, card.kind, card.source.type, onTelemetry]);

  // Fetch per-card edit history when "Datagrunnlag" modal opens (F-116)
  useEffect(() => {
    if (!basisOpen) return;
    let cancelled = false;
    setHistoryLoading(true);
    setHistoryError(null);
    fetch(
      `/api/dashboards/${encodeURIComponent(dashboardId)}/cards/${encodeURIComponent(card.id)}/history`,
      { cache: "no-store" },
    )
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { history: DashboardCardHistoryRecord[] };
      })
      .then((json) => {
        if (!cancelled) setCardHistory(Array.isArray(json.history) ? json.history : []);
      })
      .catch((err) => {
        if (!cancelled) setHistoryError(err instanceof Error ? err.message : "Kunne ikke hente historikk");
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [basisOpen, dashboardId, card.id]);

  const exportColumns = useMemo<ExportColumn<Record<string, unknown>>[]>(() => {
    const cols = buildColumnsForRows(filteredRows);
    return cols.map((c) => ({
      key: c.id,
      label: c.label,
      get: (row) => row[c.id],
    }));
  }, [filteredRows]);

  const basisTabs = useMemo<TechDetailTab[]>(() => {
    const rawCols = buildColumnsForRows(normalizedRows);
    return [
      {
        id: "data",
        label: `Rådata (${normalizedRows.length})`,
        content: (
          <div className="flex flex-col gap-3">
            {card.source.type === "markdown.note" ? (
              <pre className="p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 whitespace-pre-wrap break-words">
                {result?.content ?? card.source.content ?? ""}
              </pre>
            ) : (
              <DataTable
                columns={rawCols}
                rows={normalizedRows}
                emptyLabel="Ingen rådata returnert fra kilden."
                exportFilename={readOnly ? undefined : `${card.id}-datagrunnlag`}
                ariaLabel={`Rådata for ${card.title}`}
              />
            )}
          </div>
        ),
      },
      {
        id: "source",
        label: "Kilde & ferskhet",
        content: (
          <div className="flex flex-col gap-4">
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[13px]">
              <div className="p-3 rounded-[10px] border border-[color:var(--border)]">
                <dt className="mono text-[12px] text-ink-3">Datakilde</dt>
                <dd className="text-ink-1 font-medium mt-0.5">{card.source.type}</dd>
              </div>
              <div className="p-3 rounded-[10px] border border-[color:var(--border)]">
                <dt className="mono text-[12px] text-ink-3">Korttype</dt>
                <dd className="text-ink-1 font-medium mt-0.5">
                  {CARD_KIND_META[card.kind]?.label ?? card.kind} ({card.kind})
                </dd>
              </div>
              <div className="p-3 rounded-[10px] border border-[color:var(--border)]">
                <dt className="mono text-[12px] text-ink-3">Hentet</dt>
                <dd className="text-ink-1 mono text-[12px] mt-0.5">
                  {formatDateTimeShort(result?.fetchedAt)}
                </dd>
              </div>
              <div className="p-3 rounded-[10px] border border-[color:var(--border)]">
                <dt className="mono text-[12px] text-ink-3">Svartid & tilgjengelighet</dt>
                <dd className="text-ink-1 mono text-[12px] mt-0.5">
                  {result?.durationMs ?? 0} ms · {result?.available ? "Tilgjengelig" : "Mangler fil/data"}
                </dd>
              </div>
            </dl>

            {card.source.query && Object.keys(card.source.query).length > 0 && (
              <div>
                <div className="label-caps text-ink-3 mb-1.5">Spørring</div>
                <pre className="p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 whitespace-pre-wrap break-words">
                  {JSON.stringify(card.source.query, null, 2)}
                </pre>
              </div>
            )}

            {result?.warnings && result.warnings.length > 0 && (
              <div
                className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-2"
                style={{ borderLeft: "3px solid var(--warn)" }}
              >
                <div className="font-medium text-ink-1 mb-1">Advarsler</div>
                <ul className="list-disc pl-5 space-y-1">
                  {result.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ),
      },
      {
        id: "history",
        label: "Endringshistorikk",
        content: (
          <div className="flex flex-col gap-3">
            {historyLoading && (
              <div className="mono text-[12px] text-ink-3">Laster kort-historikk…</div>
            )}
            {historyError && (
              <div className="text-[13px] text-ink-2">Kunne ikke laste historikk: {historyError}</div>
            )}
            {!historyLoading && !historyError && (!cardHistory || cardHistory.length === 0) && (
              <EmptyState inline title="Ingen endringshistorikk" hint="Kortet har ingen registrerte endringer ennå." />
            )}
            {!historyLoading && cardHistory && cardHistory.length > 0 && (
              <ul className="flex flex-col gap-2.5">
                {cardHistory.map((entry) => (
                  <li
                    key={entry.id}
                    className="p-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Pill dim="blue">v{entry.version}</Pill>
                        <span className="mono text-[12px] text-ink-1">{entry.opType}</span>
                        <span className="mono text-[12px] text-ink-3">av {entry.author}</span>
                      </div>
                      <span className="mono text-[12px] text-ink-3">
                        {formatDateTimeShort(entry.createdAt)}
                      </span>
                    </div>
                    {entry.after && (
                      <div className="mono text-[12px] text-ink-2 break-words">
                        {entry.after.title} · {entry.after.kind} · {entry.after.source.type} (span {entry.after.span ?? 6})
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ),
      },
    ];
  }, [
    card.id,
    card.kind,
    card.source.content,
    card.source.query,
    card.source.type,
    card.title,
    cardHistory,
    historyError,
    historyLoading,
    normalizedRows,
    readOnly,
    result?.available,
    result?.content,
    result?.durationMs,
    result?.fetchedAt,
    result?.warnings,
  ]);

  const isFilteredByOther =
    Boolean(activeCrossFilter) && activeCrossFilter!.sourceCardId !== card.id;

  return (
    <>
      <article
        className={cn(
          "bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-4 flex flex-col gap-3 min-w-0",
          className,
        )}
        style={{ boxShadow: "none" }}
        data-dashboard-card-id={card.id}
        data-dashboard-card-kind={card.kind}
      >
        {/* Card header */}
        <header className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-[color:var(--border)]">
          <div className="flex items-start gap-2 min-w-0">
            <ChartGlyph kind={glyphKindForCard(card.kind)} size="sm" className="mt-1" />
            <div className="min-w-0">
              <h3 className="panel-title text-ink-1 break-words">{card.title}</h3>
              <div className="flex flex-wrap items-center gap-2 mt-0.5 mono text-[12px] text-ink-3">
                <span>{DASHBOARD_SOURCE_LABELS[card.source.type]}</span>
                {isFilteredByOther && (
                  <span className="text-ink-2">
                    · Filtrert: {activeCrossFilter!.value}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 print-hidden">
            <button
              type="button"
              onClick={() => setBasisOpen(true)}
              aria-label={`Datagrunnlag for ${card.title}`}
              title="Datagrunnlag og historikk"
              className="inline-flex items-center gap-1 px-2 py-1 min-h-[30px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              <Database className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>Datagrunnlag</span>
            </button>

            <button
              type="button"
              onClick={() => setZoomOpen(true)}
              aria-label={`Fullskjerm for ${card.title}`}
              title="Fullskjerm-zoom"
              className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>

            {!readOnly && normalizedRows.length > 0 && (
              <ExportMenu
                filename={`${card.title}-${card.id}`}
                title={card.title}
                columns={exportColumns}
                rows={filteredRows}
                showPrint={false}
                label="Eksporter"
              />
            )}

            {!readOnly && onMove && (
              <>
                <button
                  type="button"
                  disabled={!canMoveUp}
                  onClick={() => onMove(card, "up")}
                  aria-label={`Flytt ${card.title} opp`}
                  title="Flytt opp"
                  className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ArrowUp className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
                <button
                  type="button"
                  disabled={!canMoveDown}
                  onClick={() => onMove(card, "down")}
                  aria-label={`Flytt ${card.title} ned`}
                  title="Flytt ned"
                  className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ArrowDown className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
              </>
            )}

            {!readOnly && onEdit && (
              <button
                type="button"
                onClick={() => onEdit(card)}
                aria-label={`Rediger ${card.title}`}
                title="Rediger kort"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            )}

            {!readOnly && onDelete && (
              <button
                type="button"
                onClick={() => onDelete(card)}
                aria-label={`Slett ${card.title}`}
                title="Fjern kort"
                className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
              </button>
            )}
          </div>
        </header>

        {/* Optional cross-filter strip (`aria-pressed`) */}
        {onCrossFilter && filterOptions.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-1.5 print-hidden"
            role="group"
            aria-label={`Kryssfilter fra ${card.title}`}
          >
            <Filter className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} aria-hidden />
            {filterOptions.map((opt) => {
              const pressed =
                activeCrossFilter?.sourceCardId === card.id && activeCrossFilter.value === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => handleToggleCrossFilter("label", opt)}
                  className={cn(
                    "px-2 py-0.5 rounded-[10px] border mono text-[12px] cursor-pointer break-words",
                    pressed
                      ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                      : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
                  )}
                >
                  {opt}
                </button>
              );
            })}
          </div>
        )}

        {/* Main widget content with Observer `data-sensitive` isolation */}
        <div
          className="min-w-0 flex-1"
          data-sensitive={isSensitive ? "true" : undefined}
        >
          <CardErrorBoundary
            cardId={card.id}
            onError={(err) =>
              onTelemetry?.({
                cardId: card.id,
                kind: "script_error",
                message: err.message,
              })
            }
          >
            <WidgetBody
              card={card}
              result={result}
              loading={loading}
              filteredRows={filteredRows}
              activeCrossFilter={activeCrossFilter}
              onToggleCrossFilter={onCrossFilter ? handleToggleCrossFilter : undefined}
            />
          </CardErrorBoundary>
        </div>
      </article>

      {/* Fullscreen zoom modal */}
      <TechDetailsModal
        open={zoomOpen}
        onClose={() => setZoomOpen(false)}
        wide
        eyebrow={`${CARD_KIND_META[card.kind]?.label ?? card.kind} · ${DASHBOARD_SOURCE_LABELS[card.source.type]}`}
        title={card.title}
      >
        <div data-sensitive={isSensitive ? "true" : undefined}>
          <CardErrorBoundary cardId={`${card.id}-zoom`}>
            <WidgetBody
              card={card}
              result={result}
              loading={loading}
              filteredRows={filteredRows}
              activeCrossFilter={activeCrossFilter}
              onToggleCrossFilter={onCrossFilter ? handleToggleCrossFilter : undefined}
              expanded
            />
          </CardErrorBoundary>
        </div>
      </TechDetailsModal>

      {/* "Datagrunnlag" modal (raw table + source & freshness + per-card edit history) */}
      <TechDetailsModal
        open={basisOpen}
        onClose={() => setBasisOpen(false)}
        wide
        eyebrow="Datagrunnlag"
        title={card.title}
        tabs={basisTabs}
      />
    </>
  );
}

export default DashboardCard;
