"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import {
  ColumnTip,
  EmptyState,
  InfoTip,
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
  type TabSpec,
} from "@/components/ui/chrome";

type Tab = "cost" | "failures" | "anthropic";

interface AnthropicSnapshot {
  ts: string;
  subscription: { five_hour_pct: number | null; seven_day_pct: number | null };
  api_spend: { month_used_usd: number | null; source: string };
  call_sites: { total: number; bypass: number; legit: number; new_since_baseline: string[] };
  alerts: string[];
}

interface AnthropicCallSite {
  file: string;
  line: number;
  classification: "bypass" | "legit" | "unknown";
  reason: string;
}

interface AnthropicData {
  current: AnthropicSnapshot | null;
  history: AnthropicSnapshot[];
  total_entries: number;
  sites: AnthropicCallSite[];
  baseline_updated: string | null;
}

interface CostData {
  days: number;
  totalSessions: number;
  totalCost: number;
  totalTokens: number;
  avgCostPerSession: number;
  costBreakdown: { input: number; output: number; cacheWrite: number; cacheRead: number };
  byModel: Array<{ model: string; cost: number; sessions: number; tokens: number }>;
  dailyCosts: Array<{ day: string; cost: number }>;
  topSessions: Array<{
    sessionId: string;
    project: string;
    primaryModel: string;
    messageCount: number;
    costTotal: number;
    totalTokens: number;
    firstTimestamp: string;
    lastTimestamp: string;
  }>;
}

interface FailureData {
  totalFailures: number;
  totalCalls: number;
  overallRate: number;
  byTool: Array<{ tool: string; failures: number; calls: number; failureRate: number }>;
  trend: Array<{ day: string; failures: number; total: number; rate: number }>;
}

interface HttpSlowEvent {
  id: number;
  ts: string;
  event_type: string;
  category: string;
  severity: string;
  route: string | null;
  duration_ms: number | null;
  detail: Record<string, unknown> | null;
}

interface TrafficLatencySummary {
  days: number;
  totals: {
    requests: number;
    errors4xx: number;
    errors5xx: number;
    p50Ms: number;
    p95Ms: number;
  };
}

function formatCost(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}K`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4)}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function shortModel(m: string): string {
  if (m.includes("fable")) {
    const ver = m.match(/fable-(\d+)/)?.[1];
    return ver ? `Fable ${ver}` : "Fable";
  }
  if (m.includes("opus")) return "Opus";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("sonnet")) return "Sonnet";
  return m.slice(0, 20);
}

/** Outlined bar mark: 1px stroke in the series colour over a faint fill of the same colour. */
const barMark = (color = "var(--primary)", hovered = false): React.CSSProperties => ({
  border: `1px solid ${color}`,
  background: hovered ? color : `color-mix(in srgb, ${color} 14%, transparent)`,
});

function CostTab({ data }: { data: CostData | null }) {
  const [hoveredDay, setHoveredDay] = useState<{ day: string; cost: number } | null>(null);

  if (!data) return <div className="p-8 text-[13px] text-ink-3">Loading cost data…</div>;

  const maxDaily = Math.max(...data.dailyCosts.map((d) => d.cost), 1);
  const isEmpty = data.totalSessions === 0 && data.totalCost === 0 && data.totalTokens === 0;
  const recentDaily = data.dailyCosts.slice(-30);

  return (
    <div className="space-y-6">
      {isEmpty && (
        <EmptyStateGuide
          section="Performance"
          description="Runtime telemetry — tool latency, model timing, agent durations. Populates as you use LifeOS."
          hideInterview
          daPromptExample="show me where my sessions are spending time"
        />
      )}

      {/* Summary cards */}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          label={`Total (${data.days}d)`}
          value={formatCost(data.totalCost)}
          sub={`${data.totalSessions.toLocaleString()} sessions`}
          dim="blue"
          tip="Cumulative list-price equivalent token cost across all sessions in the selected window."
        />
        <StatTile
          label="Avg / Session"
          value={formatCost(data.avgCostPerSession)}
          tip="Mean equivalent token cost per session (burn rate per conversation)."
        />
        <StatTile
          label="Total Tokens"
          value={formatTokens(data.totalTokens)}
          tip="Total input, output, cache write, and cache read tokens processed in this window."
        />
        <StatTile
          label="Cache Read $"
          value={formatCost(data.costBreakdown.cacheRead)}
          sub={`${Math.round((data.costBreakdown.cacheRead / Math.max(data.totalCost, 0.01)) * 100)}% of total`}
          dim="ok"
          tip="Cost attributed to prompt cache reads — high cache read share indicates effective context reuse."
        />
      </div>

      {/* Cost breakdown */}
      <Panel>
        <PanelHeader title="Cost Breakdown" />
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[
            {
              label: "Input",
              val: data.costBreakdown.input,
              tip: "Fresh uncached prompt tokens sent into the model.",
            },
            {
              label: "Output",
              val: data.costBreakdown.output,
              tip: "Tokens generated by the model in responses and tool calls.",
            },
            {
              label: "Cache Write",
              val: data.costBreakdown.cacheWrite,
              tip: "Tokens written into prompt cache for reuse across subsequent turns.",
            },
            {
              label: "Cache Read",
              val: data.costBreakdown.cacheRead,
              tip: "Cached prefix tokens re-read at a steep discount relative to fresh input.",
            },
          ].map((item) => (
            <div key={item.label}>
              <div className="flex items-center gap-1.5 mb-1">
                <Marker />
                <span className="label-caps">{item.label}</span>
                <InfoTip size="sm" title={`${item.label} Tokens`} text={item.tip} label={`About ${item.label}`} />
              </div>
              <div className="mono text-lg text-ink-1">{formatCost(item.val)}</div>
              <div className="mono text-[12px] text-ink-3">
                {Math.round((item.val / Math.max(data.totalCost, 0.01)) * 100)}%
              </div>
            </div>
          ))}
        </div>
      </Panel>

      {/* Model breakdown */}
      <Panel>
        <PanelHeader title="Cost by Model" />
        <div className="space-y-2.5">
          {data.byModel.map((m) => (
            <div key={m.model} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-[13px] w-24 shrink-0 text-ink-1">{shortModel(m.model)}</span>
              <div className="progress-bar flex-1 min-w-[120px]">
                <div
                  className="progress-bar-fill"
                  style={{ width: `${Math.max((m.cost / Math.max(data.totalCost, 1)) * 100, 1)}%` }}
                />
              </div>
              <span className="mono text-[12px] text-ink-2">
                {formatCost(m.cost)} · {m.sessions} sessions
              </span>
            </div>
          ))}
        </div>
      </Panel>

      {/* Daily trend */}
      {recentDaily.length > 1 && (
        <Panel>
          <PanelHeader
            title="Daily Cost Trend"
            meta={hoveredDay ? `${hoveredDay.day} · ${formatCost(hoveredDay.cost)}` : "Hover a bar for daily total"}
          />
          <div className="flex items-end gap-1 h-32">
            {recentDaily.map((d) => {
              const isHovered = hoveredDay?.day === d.day;
              return (
                <div
                  key={d.day}
                  className="flex-1 h-full flex flex-col items-center justify-end cursor-pointer"
                  onMouseEnter={() => setHoveredDay(d)}
                  onMouseLeave={() => setHoveredDay(null)}
                  aria-label={`${d.day}: ${formatCost(d.cost)}`}
                >
                  <div
                    className="w-full min-h-[2px] transition-colors"
                    style={{ height: `${(d.cost / maxDaily) * 100}%`, ...barMark("var(--primary)", isHovered) }}
                  />
                </div>
              );
            })}
          </div>
          <div className="flex justify-between mt-2">
            <span className="mono text-[12px] text-ink-3">{recentDaily[0]?.day?.slice(5)}</span>
            <span className="mono text-[12px] text-ink-3">
              {recentDaily[recentDaily.length - 1]?.day?.slice(5)}
            </span>
          </div>
        </Panel>
      )}

      {/* Top sessions */}
      <Panel className="p-0 overflow-hidden">
        <div className="px-5 pt-4 pb-2">
          <PanelHeader title="Most Expensive Sessions" className="mb-1" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-line-2">
                <th className="py-2.5 px-5">
                  <ColumnTip label="Cost" tip="Total list-price equivalent token cost for this session." />
                </th>
                <th className="py-2.5 px-4">
                  <ColumnTip label="Model" tip="Primary model used during the session." />
                </th>
                <th className="py-2.5 px-4 text-right">
                  <ColumnTip label="Msgs" tip="Total message turns recorded in this session." align="right" />
                </th>
                <th className="py-2.5 px-4 text-right">
                  <ColumnTip label="Tokens" tip="Combined input, output, and cache tokens consumed." align="right" />
                </th>
                <th className="py-2.5 px-5">
                  <ColumnTip label="Date" tip="Date of the most recent message in this session." />
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-1">
              {data.topSessions.slice(0, 15).map((s) => (
                <tr key={s.sessionId} className="hover:bg-[color:var(--surface-3)] transition-colors">
                  <td className="py-2.5 px-5 mono text-[12px] text-ink-1">{formatCost(s.costTotal)}</td>
                  <td className="py-2.5 px-4 text-[13px] text-ink-1">{shortModel(s.primaryModel)}</td>
                  <td className="py-2.5 px-4 text-right mono text-[12px] text-ink-2">{s.messageCount}</td>
                  <td className="py-2.5 px-4 text-right mono text-[12px] text-ink-2">{formatTokens(s.totalTokens)}</td>
                  <td className="py-2.5 px-5 mono text-[12px] text-ink-3">{(s.lastTimestamp || "").slice(0, 10)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

function FailuresTab({ data }: { data: FailureData | null }) {
  if (!data) return <div className="p-8 text-[13px] text-ink-3">Loading failure data…</div>;

  return (
    <div className="space-y-6">
      {/* Summary cards */}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <StatTile
          label="Overall Failure Rate"
          value={`${data.overallRate}%`}
          dim={data.overallRate >= 10 ? "warn" : "ok"}
          sub={`${data.totalFailures.toLocaleString()} failures / ${data.totalCalls.toLocaleString()} calls`}
          tip="Percentage of all recorded tool invocations that exited with an error."
        />
        <StatTile
          label="Top Offender"
          value={data.byTool[0]?.tool || "—"}
          sub={`${data.byTool[0]?.failures ?? 0} failures (${data.byTool[0]?.failureRate ?? 0}%)`}
          tip="Tool responsible for the highest number of failed calls."
        />
        <StatTile
          label="Latest Daily Rate"
          value={data.trend.length >= 2 ? `${data.trend[data.trend.length - 1]?.rate ?? 0}%` : "—"}
          sub="Most recent day"
          tip="Tool failure percentage observed on the most recent tracked day."
        />
      </div>

      {/* Daily trend */}
      {data.trend.length > 1 && (
        <Panel>
          <PanelHeader title="7-Day Failure Rate" />
          <div className="flex items-end gap-2 h-28">
            {data.trend.map((d) => (
              <div key={d.day} className="flex-1 flex flex-col items-center justify-end gap-1">
                <span className="mono text-[12px] text-ink-3">{d.rate}%</span>
                <div
                  className="w-full min-h-[2px]"
                  style={{ height: `${Math.min(d.rate * 5, 100)}%`, ...barMark() }}
                />
                <span className="mono text-[12px] text-ink-3">{d.day.slice(5)}</span>
              </div>
            ))}
          </div>
        </Panel>
      )}

      {/* Per-tool table */}
      <Panel className="p-0 overflow-hidden">
        <div className="px-5 pt-4 pb-2">
          <PanelHeader title="Failure Rate by Tool" className="mb-1" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-line-2">
                <th className="py-2.5 px-5">
                  <ColumnTip label="Tool" tip="Name of the tool whose invocations were measured." />
                </th>
                <th className="py-2.5 px-4 text-right">
                  <ColumnTip label="Failures" tip="Number of calls to this tool that returned an error." align="right" />
                </th>
                <th className="py-2.5 px-4 text-right">
                  <ColumnTip label="Total Calls" tip="Total recorded invocations of this tool." align="right" />
                </th>
                <th className="py-2.5 px-4 text-right">
                  <ColumnTip label="Rate" tip="Percentage of calls that failed (Failures ÷ Total Calls)." align="right" />
                </th>
                <th className="py-2.5 px-5" style={{ width: "30%" }}>
                  <ColumnTip label="Distribution" tip="Visual comparison of per-tool error rates." />
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-1">
              {data.byTool
                .filter((t) => t.failures > 0)
                .map((t) => (
                  <tr key={t.tool} className="hover:bg-[color:var(--surface-3)] transition-colors">
                    <td className="py-2.5 px-5 font-medium text-[13px] text-ink-1">{t.tool}</td>
                    <td className="py-2.5 px-4 text-right mono text-[12px] text-ink-1">{t.failures}</td>
                    <td className="py-2.5 px-4 text-right mono text-[12px] text-ink-2">{t.calls.toLocaleString()}</td>
                    <td className="py-2.5 px-4 text-right mono text-[12px] text-ink-1">{t.failureRate}%</td>
                    <td className="py-2.5 px-5">
                      <div className="progress-bar">
                        <div
                          className="progress-bar-fill"
                          style={{ width: `${Math.min(t.failureRate * 2, 100)}%` }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}

function AnthropicTab({ data }: { data: AnthropicData | null }) {
  const [hoveredSnap, setHoveredSnap] = useState<AnthropicSnapshot | null>(null);

  if (!data) return <div className="p-8 text-[13px] text-ink-3">Loading Anthropic cost data…</div>;
  if (!data.current)
    return (
      <Panel>
        <p className="text-[13px] text-ink-3">
          No ledger entries yet. The CostTracker cron logs hourly at :00 (see Details for manual CLI commands).
        </p>
      </Panel>
    );

  const snap = data.current;
  const fiveH = snap.subscription.five_hour_pct ?? 0;
  const sevenD = snap.subscription.seven_day_pct ?? 0;
  const apiSpend = snap.api_spend.month_used_usd;
  const bypassSites = data.sites.filter((s) => s.classification === "bypass");
  const legitSites = data.sites.filter((s) => s.classification === "legit");
  const unknownSites = data.sites.filter((s) => s.classification === "unknown");

  const orderedSites: Array<{ site: AnthropicCallSite; dim: Dim; label: string; key: string }> = [
    ...bypassSites.map((site) => ({ site, dim: "err" as Dim, label: "bypass", key: "b" })),
    ...unknownSites.map((site) => ({ site, dim: "warn" as Dim, label: "unknown", key: "u" })),
    ...legitSites.map((site) => ({ site, dim: "ok" as Dim, label: "legit", key: "l" })),
  ];

  return (
    <div className="space-y-6">
      {/* Alerts */}
      {snap.alerts.length > 0 && (
        <Panel>
          <div className="flex items-center gap-2 mb-3">
            <Marker dim="err" />
            <span className="label-caps text-ink-1">Active Alerts</span>
          </div>
          <ul className="text-[13px] space-y-1 text-ink-1">
            {snap.alerts.map((a, i) => (
              <li key={i}>• {a}</li>
            ))}
          </ul>
        </Panel>
      )}

      {/* Summary cards */}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile
          dim={fiveH > 80 ? "warn" : "ok"}
          label="Subscription 5h"
          value={`${fiveH}%`}
          sub={fiveH > 80 ? "approaching cap" : "healthy"}
          tip="Current utilization of the rolling 5-hour Anthropic subscription window."
        />
        <StatTile
          dim={sevenD > 80 ? "warn" : "ok"}
          label="Subscription 7d"
          value={`${sevenD}%`}
          sub={sevenD > 80 ? "approaching cap" : "healthy"}
          tip="Current utilization of the rolling 7-day Anthropic subscription window."
        />
        <StatTile
          label="API Spend MTD"
          value={apiSpend !== null ? `$${apiSpend.toFixed(2)}` : "—"}
          sub={apiSpend !== null ? snap.api_spend.source : "set ANTHROPIC_ADMIN_API_KEY"}
          tip="Month-to-date billed API spend reported outside your subscription."
        />
        <StatTile
          dim={bypassSites.length > 0 ? "err" : "ok"}
          label="Bypass Call Sites"
          value={String(bypassSites.length)}
          sub={bypassSites.length === 0 ? "all guarded" : "review and patch"}
          tip="Detected code locations calling the Anthropic API directly in a way that could bypass subscription guardrails."
        />
      </div>

      {/* Call sites inventory */}
      <Panel className="p-0 overflow-hidden">
        <div className="px-5 pt-4 pb-2">
          <PanelHeader
            title={`Call Sites (${data.sites.length})`}
            meta={
              data.baseline_updated
                ? `baseline ${new Date(data.baseline_updated).toLocaleString()}`
                : "no baseline"
            }
            className="mb-1"
          />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-line-2">
                <th className="py-2.5 px-5 w-32">
                  <ColumnTip label="Status" tip="Classification: legit (guarded), unknown (review), or bypass (direct unguarded API call)." />
                </th>
                <th className="py-2.5 px-4">
                  <ColumnTip label="Call Site" tip="Source file path and line number detected by the static scanner." />
                </th>
                <th className="py-2.5 px-5">
                  <ColumnTip label="Reason" tip="Explanation of why the scanner classified this call site as legit, unknown, or bypass." />
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-1">
              {orderedSites.map(({ site, dim, label, key }, i) => (
                <tr key={`${key}-${i}`} className="hover:bg-[color:var(--surface-3)] transition-colors align-top">
                  <td className="py-2.5 px-5 whitespace-nowrap">
                    <Pill dim={dim}>{label}</Pill>
                  </td>
                  <td className="py-2.5 px-4 mono text-[12px] text-ink-1 break-all">
                    {site.file}:{site.line}
                  </td>
                  <td className="py-2.5 px-5 text-[13px] text-ink-2 break-words">
                    {site.reason}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      {/* 24h trend */}
      <Panel>
        <PanelHeader
          title="Last 24h — subscription usage"
          meta={
            hoveredSnap
              ? `${new Date(hoveredSnap.ts).toLocaleTimeString()} · 5h=${hoveredSnap.subscription.five_hour_pct ?? 0}% · sites=${hoveredSnap.call_sites.total} (bypass=${hoveredSnap.call_sites.bypass})`
              : "Hover any bar to inspect hourly sample"
          }
        />
        <div className="flex items-end gap-1" style={{ height: 88 }}>
          {data.history.length === 0 ? (
            <span className="text-ink-3 text-[13px]">Waiting for hourly samples…</span>
          ) : (
            data.history.map((h, i) => {
              const pct = h.subscription.five_hour_pct ?? 0;
              const alert = h.alerts.length > 0;
              const isHovered = hoveredSnap?.ts === h.ts;
              return (
                <div
                  key={i}
                  className="flex-1 cursor-pointer transition-colors"
                  onMouseEnter={() => setHoveredSnap(h)}
                  onMouseLeave={() => setHoveredSnap(null)}
                  aria-label={`${new Date(h.ts).toLocaleTimeString()}: 5h ${pct}%, ${h.call_sites.total} sites, ${h.call_sites.bypass} bypass`}
                  style={{
                    height: `${Math.max(pct, 4)}%`,
                    ...barMark(alert ? "var(--err)" : "var(--primary)", isHovered),
                    minWidth: 8,
                  }}
                />
              );
            })
          )}
        </div>
        <div className="flex items-center justify-between mt-2">
          <span className="mono text-[12px] text-ink-3">{data.total_entries} total ledger entries</span>
          <span className="mono text-[12px] text-ink-3">
            last sample: {new Date(snap.ts).toLocaleTimeString()}
          </span>
        </div>
      </Panel>
    </div>
  );
}

function formatShortTs(iso: string): string {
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

function HttpLatencyPanel({
  slowEvents,
  latency,
  days,
}: {
  slowEvents: HttpSlowEvent[];
  latency: TrafficLatencySummary | null;
  days: number;
}) {
  const slowColumns = useMemo<DataTableColumn<HttpSlowEvent>[]>(
    () => [
      {
        id: "ts",
        label: "Timestamp",
        sortType: "date",
        sortValue: (row) => row.ts,
        exportValue: (row) => row.ts,
        render: (row) => <span className="mono text-[12px] text-ink-3">{formatShortTs(row.ts)}</span>,
      },
      {
        id: "method",
        label: "Method",
        sortType: "text",
        sortValue: (row) => String(row.detail?.method ?? "GET"),
        exportValue: (row) => String(row.detail?.method ?? "GET"),
        render: (row) => <Pill>{String(row.detail?.method ?? "GET")}</Pill>,
      },
      {
        id: "route",
        label: "Normalized Route",
        sortType: "text",
        sortValue: (row) => row.route ?? "",
        exportValue: (row) => row.route ?? "",
        render: (row) => (
          <span className="mono text-[12px] text-ink-1 break-all">{row.route || "—"}</span>
        ),
      },
      {
        id: "status",
        label: "Status",
        align: "right",
        sortType: "number",
        sortValue: (row) => (typeof row.detail?.status === "number" ? row.detail.status : 0),
        exportValue: (row) => (typeof row.detail?.status === "number" ? row.detail.status : ""),
        render: (row) => {
          const st = typeof row.detail?.status === "number" ? row.detail.status : null;
          if (st === null) return <span className="mono text-[12px] text-ink-3">—</span>;
          return <Pill dim={st >= 500 ? "err" : st >= 400 ? "warn" : "ok"}>{st}</Pill>;
        },
      },
      {
        id: "duration_ms",
        label: "Duration",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.duration_ms ?? 0,
        exportValue: (row) => row.duration_ms ?? "",
        bar: { value: (row) => row.duration_ms ?? 0, tone: "bad" },
        render: (row) => (
          <span className="mono text-[12px] text-ink-1 tabular-nums">
            {row.duration_ms !== null ? `${row.duration_ms.toLocaleString()} ms` : "—"}
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <Panel>
      <PanelHeader
        title="HTTP Latency & Slow Calls (http.slow)"
        meta={`p50 / p95 over ${latency?.days ?? days}d · query strings stripped`}
        actions={
          <Link
            href="/traffic"
            className="mono text-[12px] px-3 min-h-[40px] inline-flex items-center rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] print-hidden"
          >
            Open Traffic →
          </Link>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <StatTile
          label="HTTP p50"
          value={latency ? latency.totals.p50Ms : "—"}
          unit={latency ? "ms" : undefined}
          dim="ok"
          tip="Median HTTP response time across all Pulse requests in the selected window."
        />
        <StatTile
          label="HTTP p95"
          value={latency ? latency.totals.p95Ms : "—"}
          unit={latency ? "ms" : undefined}
          dim={latency && latency.totals.p95Ms >= 1000 ? "warn" : "ok"}
          tip="95th percentile HTTP latency across all Pulse routes."
        />
        <StatTile
          label="Slow Calls"
          value={slowEvents.length}
          dim={slowEvents.length > 0 ? "warn" : "ok"}
          sub="Threshold > 1000 ms"
          tip="Recorded http.slow events from ops.sqlite without query strings."
        />
        <StatTile
          label={`HTTP Requests (${latency?.days ?? days}d)`}
          value={latency ? latency.totals.requests.toLocaleString() : "—"}
          sub={
            latency
              ? `${latency.totals.errors4xx} 4xx · ${latency.totals.errors5xx} 5xx`
              : "Traffic module inactive"
          }
        />
      </div>

      {slowEvents.length === 0 ? (
        <EmptyState
          inline
          title="No slow HTTP calls recorded"
          hint="Pulse logs an http.slow event whenever a request exceeds the configured latency threshold (default 1000 ms)."
        />
      ) : (
        <DataTable
          columns={slowColumns}
          rows={slowEvents}
          rowKey={(row) => String(row.id)}
          getRowLabel={(row) => `${row.route ?? "/"} (${row.duration_ms ?? 0} ms)`}
          defaultSort={{ columnId: "duration_ms", direction: "desc" }}
          exportFilename="lifeos-http-slow"
          ariaLabel="Slow HTTP calls table"
        />
      )}
    </Panel>
  );
}

const TABS: TabSpec<Tab>[] = [
  { id: "cost", label: "Cost" },
  { id: "failures", label: "Failures" },
  { id: "anthropic", label: "Anthropic" },
];

export default function PerformancePage() {
  const [tab, setTab] = useState<Tab>("cost");
  const [costData, setCostData] = useState<CostData | null>(null);
  const [failureData, setFailureData] = useState<FailureData | null>(null);
  const [anthropicData, setAnthropicData] = useState<AnthropicData | null>(null);
  const [slowEvents, setSlowEvents] = useState<HttpSlowEvent[]>([]);
  const [trafficLatency, setTrafficLatency] = useState<TrafficLatencySummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [days, setDays] = useState(30);

  const fetchCost = useCallback(async () => {
    try {
      const res = await fetch(`/api/performance/cost?days=${days}`);
      if (res.ok) {
        setCostData(await res.json());
        setLoadError(null);
      } else {
        setLoadError(`Cost API returned HTTP ${res.status}`);
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [days]);

  const fetchFailures = useCallback(async () => {
    try {
      const res = await fetch("/api/performance/failures");
      if (res.ok) setFailureData(await res.json());
    } catch { /* silent */ }
  }, []);

  const fetchAnthropic = useCallback(async () => {
    try {
      const res = await fetch("/api/performance/anthropic-cost");
      if (res.ok) setAnthropicData(await res.json());
    } catch { /* silent */ }
  }, []);

  const fetchHttpLatency = useCallback(async () => {
    try {
      const [eventsRes, summaryRes] = await Promise.all([
        fetch("/api/ops/events?category=http&limit=50", { cache: "no-store" }),
        fetch(`/api/traffic/summary?days=${days}`, { cache: "no-store" }),
      ]);
      if (eventsRes.ok) {
        const json = (await eventsRes.json()) as { events?: HttpSlowEvent[] };
        const items = Array.isArray(json.events)
          ? json.events.filter((e) => e.event_type === "http.slow")
          : [];
        setSlowEvents(items);
      }
      if (summaryRes.ok) {
        const summary = (await summaryRes.json()) as TrafficLatencySummary;
        setTrafficLatency(summary);
      }
    } catch {
      /* fail soft when ops/traffic modules are disabled */
    }
  }, [days]);

  useEffect(() => {
    void fetchCost();
    void fetchFailures();
    void fetchAnthropic();
    void fetchHttpLatency();
    const interval = setInterval(() => {
      void fetchCost();
      void fetchFailures();
      void fetchAnthropic();
      void fetchHttpLatency();
    }, 30_000);
    return () => clearInterval(interval);
  }, [fetchCost, fetchFailures, fetchAnthropic, fetchHttpLatency]);

  const exportSlowColumns = useMemo<ExportColumn<HttpSlowEvent>[]>(
    () => [
      { key: "ts", label: "Timestamp" },
      { key: "method", label: "Method", get: (r) => String(r.detail?.method ?? "GET") },
      { key: "route", label: "Route", get: (r) => r.route ?? "" },
      { key: "status", label: "Status", get: (r) => r.detail?.status ?? "" },
      { key: "duration_ms", label: "Duration (ms)", get: (r) => r.duration_ms ?? "" },
    ],
    [],
  );

  const daysSwitcher = (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-1.5 print-hidden">
        {[7, 30, 90].map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => setDays(d)}
            className="px-3 min-h-[40px] rounded-[10px] mono text-[12px] cursor-pointer transition-colors"
            style={dimStyle("neutral", days === d)}
          >
            {d}d
          </button>
        ))}
      </div>
      <ExportMenu
        filename={`lifeos-performance-${days}d`}
        title={`Performance & Slow HTTP Calls (${days}d)`}
        filters={{ days, tab }}
        columns={exportSlowColumns}
        rows={slowEvents}
        label="Export"
      />
    </div>
  );

  return (
    <PageShell>
      <PageHeader
        art="performance"
        title="Performance"
        subtitle="Monitor session costs, tool reliability, subscription guardrails, and HTTP latency."
        help="Review token spend breakdowns, spot tools with high error rates, inspect p50/p95 HTTP latency and slow calls, and verify subscription guardrails."
        techTitle="Performance & Guardrail Telemetry"
        techEyebrow="Runtime Telemetry"
        techSections={[
          {
            heading: "Cost, Failure & HTTP Latency Endpoints",
            body: "Refreshes every 30 seconds from session telemetry logs, ops.sqlite http.slow events, and traffic latency percentiles.",
            mono: "GET /api/performance/cost?days=30\nGET /api/performance/failures\nGET /api/performance/anthropic-cost\nGET /api/ops/events?category=http\nGET /api/traffic/summary?days=30",
          },
          {
            heading: "CostTracker CLI Commands",
            body: "Inspect hourly snapshots, re-run static call-site scans, or lock a new baseline locally.",
            mono: "bun ~/.claude/LIFEOS/TOOLS/CostTracker.ts status\nbun ~/.claude/LIFEOS/TOOLS/CostTracker.ts scan\nbun ~/.claude/LIFEOS/TOOLS/CostTracker.ts baseline",
          },
        ]}
        actions={daysSwitcher}
      />
      {loadError && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[13px] text-ink-1">
              <Marker dim="err" filled /> {loadError}
            </p>
            <ReportIssueLink fromPath="/performance" errorTitle={loadError} />
          </div>
        </Panel>
      )}
      <TabBar tabs={TABS} active={tab} onChange={setTab} />
      {tab === "cost" && <CostTab data={costData} />}
      {tab === "failures" && <FailuresTab data={failureData} />}
      {tab === "anthropic" && <AnthropicTab data={anthropicData} />}
      <HttpLatencyPanel slowEvents={slowEvents} latency={trafficLatency} days={days} />
    </PageShell>
  );
}
