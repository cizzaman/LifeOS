"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { RefreshCw, Shield } from "lucide-react";
import { FigureBars, type FigureBarItem } from "@/components/figures";
import { VizCombo, VizRanking, type VizComboDatum, type VizRankingItem } from "@/components/viz";
import {
  DataTable,
  DatePicker,
  PeriodStep,
  ReportIssueLink,
  formatIsoDate,
  parseIsoDate,
  type DataTableColumn,
} from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import type { FigureTone } from "@/lib/viz-types";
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
  type StatTileDelta,
  type TechDetailSection,
} from "@/components/ui/chrome";

type TrafficChannel = "web" | "api" | "widget" | "mcp";

interface TrafficChannelStats {
  requests: number;
  errors4xx: number;
  errors5xx: number;
  p50Ms: number;
  p95Ms: number;
}

interface TrafficDailyRow {
  day: string;
  requests: number;
  uniqueVisitors: number;
  errors4xx: number;
  errors5xx: number;
}

interface TrafficErrorRoute {
  routePattern: string;
  method: string;
  status: number;
  count: number;
  lastTs: string;
}

interface TrafficMcpTool {
  toolName: string;
  calls: number;
  errors: number;
  avgMs: number;
}

interface TrafficSummaryPayload {
  days: number;
  from: string;
  to: string;
  totals: {
    requests: number;
    uniqueVisitors: number;
    errors4xx: number;
    errors5xx: number;
    bytesOut: number;
    p50Ms: number;
    p95Ms: number;
  };
  comparison: {
    previousRequests: number;
    deltaRequests: number;
    deltaPct: number | null;
    previousErrors5xx: number;
  };
  byChannel: Record<TrafficChannel, TrafficChannelStats>;
  daily: TrafficDailyRow[];
  errorRoutes: TrafficErrorRoute[];
  mcpTools: TrafficMcpTool[];
}

const PERIOD_STEPS = [7, 14, 30] as const;
const MAX_TRAFFIC_RETENTION_DAYS = 90;

function subtractIsoDays(baseIso: string, deltaDays: number): string {
  const dt = parseIsoDate(baseIso) ?? new Date();
  dt.setDate(dt.getDate() - deltaDays);
  return formatIsoDate(dt);
}

function daysInclusiveBetween(fromIso: string, toIso: string): number {
  const a = parseIsoDate(fromIso);
  const b = parseIsoDate(toIso);
  if (!a || !b) return 7;
  const diff = Math.round((b.getTime() - a.getTime()) / 86_400_000) + 1;
  return Math.max(1, diff);
}

const CHANNEL_META: Record<TrafficChannel, { label: string; tone: FigureTone }> = {
  web: { label: "Web-flate", tone: "1" },
  api: { label: "Pulse API", tone: "2" },
  widget: { label: "Widget / mobil", tone: "3" },
  mcp: { label: "MCP-server", tone: "4" },
};

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Personvernmodell",
    body: "Registrerer aldri rå IP-adresser, cookies, spørrestrenger eller MCP-argumenter. Besøkende hashes med et døgnroterende HMAC-SHA256-salt som slettes automatisk etter 2 dager.",
    mono: "GET /api/traffic/summary?days=7|14|30 · ops.sqlite (traffic_events)",
  },
  {
    heading: "Rutenormalisering og begrensninger",
    body: "UUID-er, heksadesimale nøkler og tall-ID-er normaliseres til :id før lagring. Daglig tak på 20 000 hendelser og 90 dagers automatisk opprydding.",
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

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

function shortDayLabel(isoDay: string): string {
  return isoDay.length >= 10 ? isoDay.slice(5) : isoDay;
}

function resolveInitialStepIndex(rawDays: string | null): number {
  const num = Number(rawDays);
  const idx = PERIOD_STEPS.findIndex((d) => d === num);
  return idx >= 0 ? idx : 0;
}

function TrafficContent() {
  const searchParams = useSearchParams();
  const [periodIdx, setPeriodIdx] = useState<number>(() =>
    resolveInitialStepIndex(searchParams.get("days")),
  );
  const todayIso = useMemo(() => formatIsoDate(new Date()), []);
  const minSelectableDate = useMemo(
    () => subtractIsoDays(todayIso, MAX_TRAFFIC_RETENTION_DAYS - 1),
    [todayIso],
  );
  const [customFrom, setCustomFrom] = useState<string | null>(null);
  const [customTo, setCustomTo] = useState<string | null>(null);
  const [chartMode, setChartMode] = useState<"bars" | "combo">("bars");
  const [data, setData] = useState<TrafficSummaryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const days = PERIOD_STEPS[periodIdx] ?? 7;
  const hasCustomRange = Boolean(customFrom || customTo);

  const fetchDays = useMemo(() => {
    if (!hasCustomRange) return days;
    if (customFrom) {
      return Math.min(
        MAX_TRAFFIC_RETENTION_DAYS,
        Math.max(days, daysInclusiveBetween(customFrom, todayIso)),
      );
    }
    if (customTo) {
      return Math.min(
        MAX_TRAFFIC_RETENTION_DAYS,
        Math.max(days, daysInclusiveBetween(customTo, todayIso) + days - 1),
      );
    }
    return days;
  }, [hasCustomRange, customFrom, customTo, days, todayIso]);

  const handleFromChange = useCallback(
    (nextFrom: string) => {
      setCustomFrom(nextFrom);
      if (customTo && nextFrom > customTo) {
        setCustomTo(nextFrom);
      }
    },
    [customTo],
  );

  const handleToChange = useCallback(
    (nextTo: string) => {
      setCustomTo(nextTo);
      if (customFrom && nextTo < customFrom) {
        setCustomFrom(nextTo);
      }
    },
    [customFrom],
  );

  const handlePeriodStep = useCallback((nextIdx: number) => {
    setPeriodIdx(nextIdx);
    setCustomFrom(null);
    setCustomTo(null);
  }, []);

  const clearCustomRange = useCallback(() => {
    setCustomFrom(null);
    setCustomTo(null);
  }, []);

  const fetchSummary = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(`/api/traffic/summary?days=${fetchDays}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as TrafficSummaryPayload;
      setData(json);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [fetchDays]);

  useEffect(() => {
    void fetchSummary();
    const timer = window.setInterval(() => {
      void fetchSummary();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [fetchSummary]);

  const effectiveFrom = useMemo(() => {
    if (customFrom) return customFrom;
    if (customTo) return subtractIsoDays(customTo, days - 1);
    return data?.from ?? "";
  }, [customFrom, customTo, days, data?.from]);

  const effectiveTo = useMemo(() => {
    if (customTo) return customTo;
    return data?.to ?? todayIso;
  }, [customTo, data?.to, todayIso]);

  const filteredDaily = useMemo<TrafficDailyRow[]>(() => {
    if (!data) return [];
    if (!hasCustomRange) return data.daily;
    return data.daily.filter(
      (row) =>
        (!effectiveFrom || row.day >= effectiveFrom) &&
        (!effectiveTo || row.day <= effectiveTo),
    );
  }, [data, hasCustomRange, effectiveFrom, effectiveTo]);

  const filteredErrorRoutes = useMemo<TrafficErrorRoute[]>(() => {
    if (!data) return [];
    if (!hasCustomRange) return data.errorRoutes;
    return data.errorRoutes.filter((route) => {
      const day = route.lastTs.slice(0, 10);
      return (!effectiveFrom || day >= effectiveFrom) && (!effectiveTo || day <= effectiveTo);
    });
  }, [data, hasCustomRange, effectiveFrom, effectiveTo]);

  const displayTotals = useMemo(() => {
    if (!data) return null;
    if (!hasCustomRange) return data.totals;
    let requests = 0;
    let uniqueVisitors = 0;
    let errors4xx = 0;
    let errors5xx = 0;
    for (const row of filteredDaily) {
      requests += row.requests;
      uniqueVisitors += row.uniqueVisitors;
      errors4xx += row.errors4xx;
      errors5xx += row.errors5xx;
    }
    return {
      ...data.totals,
      requests,
      uniqueVisitors,
      errors4xx,
      errors5xx,
    };
  }, [data, hasCustomRange, filteredDaily]);

  const effectiveDayCount = hasCustomRange ? filteredDaily.length : (data?.days ?? days);

  const requestDelta = useMemo<StatTileDelta | undefined>(() => {
    if (!data || hasCustomRange) return undefined;
    const { deltaRequests, deltaPct, previousRequests } = data.comparison;
    if (previousRequests === 0 && deltaRequests === 0) {
      return { value: "0", direction: "flat", tone: "neutral", label: "mot forrige periode" };
    }
    const direction = deltaRequests > 0 ? "up" : deltaRequests < 0 ? "down" : "flat";
    const value =
      deltaPct !== null
        ? `${deltaPct > 0 ? "+" : ""}${deltaPct.toFixed(1)}%`
        : `${deltaRequests > 0 ? "+" : ""}${deltaRequests.toLocaleString("nb-NO")}`;
    return {
      value,
      direction,
      tone: "neutral",
      label: `forrige: ${previousRequests.toLocaleString("nb-NO")}`,
    };
  }, [data, hasCustomRange]);

  const error5xxDelta = useMemo<StatTileDelta | undefined>(() => {
    if (!data || hasCustomRange) return undefined;
    const diff = data.totals.errors5xx - data.comparison.previousErrors5xx;
    const direction = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
    const tone = diff > 0 ? "bad" : diff < 0 ? "good" : "neutral";
    return {
      value: `${diff > 0 ? "+" : ""}${diff}`,
      direction,
      tone,
      label: `5xx (forrige: ${data.comparison.previousErrors5xx})`,
    };
  }, [data, hasCustomRange]);

  const dailyBars = useMemo<FigureBarItem[]>(() => {
    return filteredDaily.map((row) => ({
      label: shortDayLabel(row.day),
      value: row.requests,
      tone: row.errors5xx > 0 ? "bad" : "1",
      tip: {
        title: row.day,
        rows: [
          { label: "Forespørsler", value: row.requests.toLocaleString("nb-NO"), color: "1" },
          { label: "Unike døgnøkter", value: row.uniqueVisitors.toLocaleString("nb-NO"), color: "3" },
          { label: "4xx-feil", value: String(row.errors4xx), color: row.errors4xx > 0 ? "4" : "muted" },
          { label: "5xx-feil", value: String(row.errors5xx), color: row.errors5xx > 0 ? "bad" : "muted" },
        ],
      },
    }));
  }, [filteredDaily]);

  const comboData = useMemo<VizComboDatum[]>(() => {
    return filteredDaily.map((row) => ({
      label: shortDayLabel(row.day),
      bar: row.requests,
      line: row.uniqueVisitors,
      tip: {
        title: row.day,
        rows: [
          { label: "Forespørsler", value: row.requests.toLocaleString("nb-NO"), color: "1" },
          { label: "Unike økter (HMAC)", value: row.uniqueVisitors.toLocaleString("nb-NO"), color: "3" },
          { label: "Feil (4xx/5xx)", value: `${row.errors4xx} / ${row.errors5xx}`, muted: true },
        ],
      },
    }));
  }, [filteredDaily]);

  const channelRanking = useMemo<VizRankingItem[]>(() => {
    if (!data) return [];
    return (Object.keys(CHANNEL_META) as TrafficChannel[])
      .map((ch) => {
        const stats = data.byChannel[ch];
        const meta = CHANNEL_META[ch];
        return {
          id: ch,
          label: meta.label,
          sublabel: `p50 ${stats.p50Ms} ms · p95 ${stats.p95Ms} ms · ${stats.errors4xx + stats.errors5xx} feil`,
          value: stats.requests,
          tone: meta.tone,
          tip: {
            title: meta.label,
            rows: [
              { label: "Forespørsler", value: stats.requests.toLocaleString("nb-NO"), color: meta.tone },
              { label: "Latens p50 / p95", value: `${stats.p50Ms} / ${stats.p95Ms} ms` },
              { label: "4xx / 5xx", value: `${stats.errors4xx} / ${stats.errors5xx}` },
            ],
          },
        };
      })
      .sort((a, b) => b.value - a.value);
  }, [data]);

  const mcpRanking = useMemo<VizRankingItem[]>(() => {
    if (!data) return [];
    return data.mcpTools.map((tool) => ({
      id: tool.toolName,
      label: tool.toolName,
      sublabel: `snitt ${tool.avgMs} ms${tool.errors > 0 ? ` · ${tool.errors} feil` : ""}`,
      value: tool.calls,
      tone: tool.errors > 0 ? "bad" : "4",
      tip: {
        title: tool.toolName,
        subtitle: "MCP-verktøy (kun navn, ingen argumenter)",
        rows: [
          { label: "Kall", value: tool.calls.toLocaleString("nb-NO"), color: "4" },
          { label: "Feil", value: String(tool.errors), color: tool.errors > 0 ? "bad" : "good" },
          { label: "Snittlatens", value: `${tool.avgMs} ms` },
        ],
      },
    }));
  }, [data]);

  const errorRouteRanking = useMemo<VizRankingItem[]>(() => {
    return filteredErrorRoutes.slice(0, 12).map((route) => ({
      id: `${route.method}:${route.routePattern}:${route.status}`,
      label: `${route.method} ${route.routePattern}`,
      sublabel: `HTTP ${route.status} · sist ${formatDateTime(route.lastTs)}`,
      value: route.count,
      tone: route.status >= 500 ? "bad" : "5",
    }));
  }, [filteredErrorRoutes]);

  const errorRouteColumns = useMemo<DataTableColumn<TrafficErrorRoute>[]>(
    () => [
      {
        id: "method",
        label: "Metode",
        sortType: "text",
        sortValue: (row) => row.method,
        exportValue: (row) => row.method,
        render: (row) => <Pill>{row.method}</Pill>,
      },
      {
        id: "routePattern",
        label: "Normalisert rute",
        sortType: "text",
        sortValue: (row) => row.routePattern,
        exportValue: (row) => row.routePattern,
        render: (row) => <span className="mono text-[12px] text-ink-1 break-all">{row.routePattern}</span>,
      },
      {
        id: "status",
        label: "Status",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.status,
        exportValue: (row) => row.status,
        render: (row) => (
          <Pill dim={row.status >= 500 ? "err" : "warn"}>{row.status}</Pill>
        ),
      },
      {
        id: "count",
        label: "Antall",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.count,
        exportValue: (row) => row.count,
        bar: { value: (row) => row.count, tone: "bad" },
        render: (row) => <span className="mono text-[12px] text-ink-1 tabular-nums">{row.count.toLocaleString("nb-NO")}</span>,
      },
      {
        id: "lastTs",
        label: "Sist observert",
        align: "right",
        sortType: "date",
        sortValue: (row) => row.lastTs,
        exportValue: (row) => row.lastTs,
        render: (row) => <span className="mono text-[12px] text-ink-3">{formatDateTime(row.lastTs)}</span>,
      },
    ],
    [],
  );

  const mcpColumns = useMemo<DataTableColumn<TrafficMcpTool>[]>(
    () => [
      {
        id: "toolName",
        label: "MCP-verktøy",
        sortType: "text",
        sortValue: (row) => row.toolName,
        exportValue: (row) => row.toolName,
        render: (row) => <span className="mono text-[12px] text-ink-1 break-all">{row.toolName}</span>,
      },
      {
        id: "calls",
        label: "Kall",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.calls,
        exportValue: (row) => row.calls,
        bar: { value: (row) => row.calls, tone: "4" },
        render: (row) => <span className="mono text-[12px] text-ink-1 tabular-nums">{row.calls.toLocaleString("nb-NO")}</span>,
      },
      {
        id: "errors",
        label: "Feil",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.errors,
        exportValue: (row) => row.errors,
        render: (row) => (
          <Pill dim={row.errors > 0 ? "err" : "ok"}>{row.errors}</Pill>
        ),
      },
      {
        id: "avgMs",
        label: "Snittlatens",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.avgMs,
        exportValue: (row) => row.avgMs,
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{row.avgMs} ms</span>,
      },
    ],
    [],
  );

  const exportDailyColumns = useMemo<ExportColumn<TrafficDailyRow>[]>(
    () => [
      { key: "day", label: "Dato" },
      { key: "requests", label: "Forespørsler" },
      { key: "uniqueVisitors", label: "Unike døgnøkter (HMAC)" },
      { key: "errors4xx", label: "4xx-feil" },
      { key: "errors5xx", label: "5xx-feil" },
    ],
    [],
  );

  const totalErrors = (displayTotals?.errors4xx ?? 0) + (displayTotals?.errors5xx ?? 0);
  const errorRatePct =
    displayTotals && displayTotals.requests > 0
      ? ((totalErrors / displayTotals.requests) * 100).toFixed(2)
      : "0.00";

  return (
    <PageShell>
      <PageHeader
        art="conduit"
        title="Trafikk og MCP-telemetri"
        subtitle="Personvernvennlig HTTP-, API-, widget- og MCP-statistikk lagret lokalt uten sporingsdata."
        help="Måler forespørsler, responstid (p50/p95), feilruter og MCP-verktøykall i lokal ops.sqlite med 90 dagers retensjon."
        techTitle="Trafikktelemetri og personverngrenser"
        techEyebrow="Lokal telemetri"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <PeriodStep
              label={hasCustomRange ? `${effectiveDayCount} dager` : `Siste ${days} dager`}
              canPrev={periodIdx > 0}
              canNext={periodIdx < PERIOD_STEPS.length - 1}
              onPrev={() => handlePeriodStep(Math.max(0, periodIdx - 1))}
              onNext={() => handlePeriodStep(Math.min(PERIOD_STEPS.length - 1, periodIdx + 1))}
              prevLabel="Kortere periode"
              nextLabel="Lengre periode"
            />
            <div
              className="flex flex-wrap items-center gap-1.5 print-hidden"
              role="group"
              aria-label="Valgfritt datointervall"
            >
              <DatePicker
                id="traffic-from-date"
                value={customFrom}
                onChange={handleFromChange}
                min={minSelectableDate}
                max={customTo ?? todayIso}
                placeholder="Fra dato"
              />
              <span className="mono text-[12px] text-ink-3" aria-hidden="true">
                –
              </span>
              <DatePicker
                id="traffic-to-date"
                value={customTo}
                onChange={handleToChange}
                min={customFrom ?? minSelectableDate}
                max={todayIso}
                placeholder="Til dato"
              />
              {hasCustomRange && (
                <button
                  type="button"
                  onClick={clearCustomRange}
                  className="px-3 min-h-[38px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                >
                  Nullstill
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => void fetchSummary()}
              className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer print-hidden"
            >
              <RefreshCw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
              <span>Oppdater</span>
            </button>
            <ExportMenu
              filename={
                hasCustomRange && effectiveFrom && effectiveTo
                  ? `lifeos-trafikk-${effectiveFrom}-til-${effectiveTo}`
                  : `lifeos-trafikk-${days}d`
              }
              title={
                hasCustomRange
                  ? `Trafikk ${effectiveFrom} – ${effectiveTo}`
                  : `Trafikk siste ${days} dager`
              }
              filters={{ days: effectiveDayCount, from: effectiveFrom, to: effectiveTo }}
              columns={exportDailyColumns}
              rows={filteredDaily}
            />
          </div>
        }
      />

      {/* Privacy guarantee notice */}
      <Panel dim="ok">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <Shield className="w-4 h-4 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden />
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-ink-1">Personvern først — null personsporing</div>
              <p className="text-[13px] text-ink-2 leading-relaxed mt-0.5">
                Ingen IP-adresser, ingen cookies, ingen spørrestrenger og ingen MCP-argumenter lagres. Døgnøkter hashes med roterende HMAC-SHA256-salt (slettes etter 2 døgn), dynamiske ID-er i stier maskeres til <code className="mono text-ink-1">:id</code>, og historikken ryddes automatisk etter 90 dager.
              </p>
            </div>
          </div>
          {data && (
            <span className="mono text-[12px] text-ink-3 shrink-0">
              {effectiveFrom} → {effectiveTo}
            </span>
          )}
        </div>
      </Panel>

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Kunne ikke hente trafikktelemetri: {error}
            </p>
            <ReportIssueLink fromPath="/traffic" errorTitle={`Trafikksiden feilet: ${error}`} />
          </div>
        </Panel>
      )}

      {loading && !data ? (
        <Panel>
          <div className="py-8 text-center text-[13px] text-ink-3">Laster trafikkdata…</div>
        </Panel>
      ) : data && displayTotals ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            <StatTile
              label={`Forespørsler (${effectiveDayCount}d)`}
              value={displayTotals.requests.toLocaleString("nb-NO")}
              dim="blue"
              delta={requestDelta}
              sparkline={{
                values: filteredDaily.map((d) => d.requests),
                tone: "1",
                ariaLabel: "Daglige forespørsler",
              }}
              sub={hasCustomRange ? `${effectiveFrom} – ${effectiveTo}` : undefined}
            />
            <StatTile
              label="Unike døgnøkter (HMAC)"
              value={displayTotals.uniqueVisitors.toLocaleString("nb-NO")}
              dim="freedom"
              sparkline={{
                values: filteredDaily.map((d) => d.uniqueVisitors),
                tone: "3",
                ariaLabel: "Unike døgnøkter per dag",
              }}
              sub="Daglig roterende salt · kan ikke kobles på tvers av døgn"
            />
            <StatTile
              label="Latens p50 / p95"
              value={`${displayTotals.p50Ms} / ${displayTotals.p95Ms}`}
              unit="ms"
              dim={displayTotals.p95Ms >= 1000 ? "warn" : "ok"}
              sub={
                hasCustomRange
                  ? `Utgående volum (${data.days}d-vindu): ${formatBytes(displayTotals.bytesOut)}`
                  : `Utgående volum: ${formatBytes(displayTotals.bytesOut)}`
              }
            />
            <StatTile
              label="4xx / 5xx feilrate"
              value={`${errorRatePct}%`}
              dim={displayTotals.errors5xx > 0 ? "err" : displayTotals.errors4xx > 0 ? "warn" : "ok"}
              delta={error5xxDelta}
              sub={`${displayTotals.errors4xx} klientfeil (4xx) · ${displayTotals.errors5xx} serverfeil (5xx)`}
            />
          </div>

          {/* Daily volume chart */}
          <Panel>
            <PanelHeader
              title="Daglig trafikkvolum"
              meta={`${effectiveFrom} – ${effectiveTo}`}
              actions={
                <TabBar
                  tabs={[
                    { id: "bars", label: "Stolper" },
                    { id: "combo", label: "Volum + økter" },
                  ]}
                  active={chartMode}
                  onChange={setChartMode}
                />
              }
            />
            {chartMode === "bars" ? (
              <FigureBars
                items={dailyBars}
                unit="kall"
                ariaLabel={`Daglig antall forespørsler ${effectiveFrom} til ${effectiveTo}`}
                caption="Røde stolper indikerer dager med minst én 5xx-serverfeil."
              />
            ) : (
              <VizCombo
                data={comboData}
                barLabel="Forespørsler"
                lineLabel="Unike økter (HMAC)"
                barTone="1"
                lineTone="3"
                dualAxis
                ariaLabel="Daglige forespørsler og unike døgnøkter"
              />
            )}
          </Panel>

          {/* Channel breakdown + Top error routes + MCP tool funnel */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <Panel>
              <PanelHeader
                title="Volum per kanal"
                meta={
                  hasCustomRange
                    ? `Web, Pulse API, Widget og MCP (${data.days}d-vindu)`
                    : "Web, Pulse API, Widget og MCP"
                }
              />
              <VizRanking
                items={channelRanking}
                unit="kall"
                initialLimit={6}
                emptyLabel="Ingen trafikk registrert i perioden."
                ariaLabel="Forespørsler per trafikkanal"
              />
            </Panel>

            <Panel>
              <PanelHeader
                title="MCP-verktøytrakt"
                meta={`${data.mcpTools.length} verktøy (kun navn, ingen argumenter)`}
              />
              <VizRanking
                items={mcpRanking}
                unit="kall"
                tone="4"
                initialLimit={8}
                emptyLabel="Ingen MCP-verktøykall registrert i valgt periode."
                ariaLabel="Rangering av mest brukte MCP-verktøy"
              />
            </Panel>
          </div>

          {errorRouteRanking.length > 0 && (
            <Panel>
              <PanelHeader
                title="Mest frekventerte feilruter (4xx / 5xx)"
                meta={`Topp ${errorRouteRanking.length} normaliserte ruter`}
              />
              <VizRanking
                items={errorRouteRanking}
                unit="feil"
                tone="bad"
                initialLimit={8}
                ariaLabel="Topp ruter med 4xx eller 5xx status"
              />
            </Panel>
          )}

          {/* Detailed sortable tables */}
          <Panel>
            <PanelHeader
              title="4xx / 5xx feilruter"
              meta={`${filteredErrorRoutes.length} rutegrupper`}
              actions={
                displayTotals.errors5xx > 0 ? (
                  <ReportIssueLink
                    fromPath="/traffic"
                    errorTitle={`${displayTotals.errors5xx} 5xx-feil i trafikken (${effectiveFrom} – ${effectiveTo})`}
                    label="Meld feil"
                  />
                ) : undefined
              }
            />
            {filteredErrorRoutes.length === 0 ? (
              <EmptyState
                inline
                title="Ingen 4xx- eller 5xx-feil i perioden"
                hint="Alle registrerte forespørsler i vinduet svarte uten klient- eller serverfeil."
              />
            ) : (
              <DataTable
                columns={errorRouteColumns}
                rows={filteredErrorRoutes}
                rowKey={(row) => `${row.method}|${row.routePattern}|${row.status}`}
                getRowLabel={(row) => `${row.method} ${row.routePattern} (${row.status})`}
                defaultSort={{ columnId: "count", direction: "desc" }}
                exportFilename={`lifeos-feilruter-${effectiveDayCount}d`}
                ariaLabel="Tabell over 4xx og 5xx feilruter"
              />
            )}
          </Panel>

          <Panel>
            <PanelHeader
              title="MCP-verktøytabell"
              meta={`${data.mcpTools.length} verktøy`}
            />
            <DataTable
              columns={mcpColumns}
              rows={data.mcpTools}
              rowKey={(row) => row.toolName}
              getRowLabel={(row) => row.toolName}
              defaultSort={{ columnId: "calls", direction: "desc" }}
              exportFilename={`lifeos-mcp-verktoy-${data.days}d`}
              emptyLabel="Ingen MCP-verktøykall i denne perioden."
              ariaLabel="Tabell over MCP-verktøykall"
            />
          </Panel>
        </>
      ) : null}
    </PageShell>
  );
}

export default function TrafficPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="py-12 text-center text-[13px] text-ink-3">Laster trafikktelemetri…</div>
        </PageShell>
      }
    >
      <TrafficContent />
    </Suspense>
  );
}
