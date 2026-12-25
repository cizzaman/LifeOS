"use client";

import { useEffect, useMemo, useState } from "react";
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
  type Dim,
} from "@/components/ui/chrome";

/**
 * Usage tab — Anthropic subscription utilization + durable token/cost/model usage.
 * Fetches /api/usage/{summary,trend,models}. Durable per-day rollups are written
 * nightly by LIFEOS/TOOLS/UsageAggregator.ts.
 */

interface Totals {
  totalTokens: number;
  costUsd: number;
  messages: number;
}
interface Summary {
  ts: string | null;
  subscription: { fiveHourPct: number | null; sevenDayPct: number | null };
  monthUsedUsd: number | null;
  monthUsedSource: string | null;
  today: Totals;
  week: Totals;
  month: Totals;
  hasDaily: boolean;
  daysTracked: number;
}
interface TrendPoint {
  label: string;
  totalTokens: number;
  costUsd: number;
  messages: number;
}
interface ModelRow {
  model: string;
  messages: number;
  totalTokens: number;
  costUsd: number;
  pct: number;
}

type Range = "daily" | "weekly" | "monthly";

const fmtTokens = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}K`
        : String(n);
const fmtUsd = (n: number | null | undefined) =>
  n == null ? "—" : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

const RANGE_TABS: { id: Range; label: string }[] = [
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" },
];

export default function UsagePage() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [models, setModels] = useState<ModelRow[]>([]);
  const [trend, setTrend] = useState<TrendPoint[]>([]);
  const [range, setRange] = useState<Range>("daily");
  const [hoveredPoint, setHoveredPoint] = useState<TrendPoint | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/usage/summary", { cache: "no-store" })
      .then((r) => r.json())
      .then(setSummary)
      .catch((e) => setError(String(e)));
    fetch("/api/usage/models?window=all", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setModels(d.models ?? []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch(`/api/usage/trend?range=${range}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        setTrend(d.points ?? []);
        setHoveredPoint(null);
      })
      .catch(() => {});
  }, [range]);

  const maxCost = useMemo(() => Math.max(1e-6, ...trend.map((p) => p.costUsd)), [trend]);

  return (
    <PageShell className="max-w-[1400px]">
      <PageHeader
        art="usage"
        title="Usage"
        subtitle="Track subscription limits, token volume, and model usage over time."
        help="Dollar figures show equivalent API list prices for comparison, while API spend tracks usage billed outside your subscription."
        techTitle="Usage Accounting & Rollups"
        techEyebrow="Subscription & Tokens"
        techSections={[
          {
            heading: "List-Price Equivalent Cost",
            body: "Cost figures reflect what your token volume would cost at list API prices if it were not covered by a subscription — useful for sizing off-plan capacity.",
          },
          {
            heading: "API Spend (Billed)",
            body: "The API spend card shows actual billed spend outside your subscription from the Anthropic admin cost report.",
          },
          {
            heading: "Nightly Aggregation",
            body: "Durable per-day history is written nightly and served via read-only endpoints.",
            mono: "bun ~/.claude/LIFEOS/TOOLS/UsageAggregator.ts\nGET /api/usage/{summary,trend,models}",
          },
        ]}
        actions={summary?.daysTracked ? <Pill>{summary.daysTracked} days tracked</Pill> : undefined}
      />

      {error && (
        <div className="flex items-center gap-2 text-[13px] text-ink-2">
          <Marker dim="warn" />
          Couldn&apos;t reach Usage API: {error}
        </div>
      )}
      {!summary && !error && <div className="text-ink-3 text-[13px]">Loading…</div>}

      {summary && (
        <>
          {/* Subscription gauges */}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <GaugeCard
              label="5-hour window"
              pct={summary.subscription.fiveHourPct}
              tip="Share of your rolling 5-hour subscription burst allowance currently used."
            />
            <GaugeCard
              label="7-day window"
              pct={summary.subscription.sevenDayPct}
              tip="Share of your rolling 7-day subscription capacity currently used."
            />
            <StatTile
              label="API spend (month)"
              value={fmtUsd(summary.monthUsedUsd)}
              sub={summary.monthUsedSource ?? ""}
              tip="Actual billed API spend outside your subscription this calendar month."
            />
            <StatTile
              label="Messages (30d)"
              value={summary.month.messages.toLocaleString()}
              sub={`${fmtTokens(summary.month.totalTokens)} tokens`}
              tip="Total assistant messages and combined input/output/cache tokens processed over the last 30 days."
            />
          </div>

          {/* Today / week / month token+cost */}
          <div className="grid gap-3 sm:grid-cols-3">
            <PeriodCard
              label="Today"
              t={summary.today}
              tip="List-price equivalent cost, token volume, and message count recorded today."
            />
            <PeriodCard
              label="This week"
              t={summary.week}
              tip="List-price equivalent cost, token volume, and message count over the past 7 days."
            />
            <PeriodCard
              label="This month"
              t={summary.month}
              tip="List-price equivalent cost, token volume, and message count over the past 30 days."
            />
          </div>

          {!summary.hasDaily && (
            <div className="flex items-start gap-2 text-[13px] leading-relaxed text-ink-2 rounded-[10px] border border-line-2 px-3 py-2">
              <span className="pt-[7px]">
                <Marker dim="warn" />
              </span>
              <span>
                No per-day rollup yet. Run the nightly usage aggregator (see Details) to populate token and cost history.
              </span>
            </div>
          )}

          {/* Trend */}
          <Panel>
            <PanelHeader
              title={
                <span className="inline-flex items-center gap-1.5">
                  <span>Cost trend</span>
                  <InfoTip
                    size="sm"
                    title="Cost Trend"
                    text="Hover any bar to inspect list-price equivalent cost, total tokens, and message count for that period."
                    label="About Cost trend"
                  />
                </span>
              }
              meta={
                hoveredPoint
                  ? `${hoveredPoint.label} · ${fmtUsd(hoveredPoint.costUsd)} · ${fmtTokens(hoveredPoint.totalTokens)} tok · ${hoveredPoint.messages} msgs`
                  : undefined
              }
              actions={<TabBar tabs={RANGE_TABS} active={range} onChange={setRange} />}
            />
            {trend.length === 0 ? (
              <EmptyState title="No data for this range yet." />
            ) : (
              <div className="flex items-end gap-1.5 h-48">
                {trend.map((p) => {
                  const isHovered = hoveredPoint?.label === p.label;
                  return (
                    <div
                      key={p.label}
                      className="flex-1 h-full flex flex-col items-center justify-end min-w-0 cursor-pointer"
                      onMouseEnter={() => setHoveredPoint(p)}
                      onMouseLeave={() => setHoveredPoint(null)}
                      aria-label={`${p.label}: ${fmtUsd(p.costUsd)}, ${fmtTokens(p.totalTokens)} tokens, ${p.messages} messages`}
                    >
                      <div
                        className="w-full transition-colors"
                        style={{
                          height: `${Math.max(2, (p.costUsd / maxCost) * 100)}%`,
                          border: "1px solid var(--primary)",
                          background: isHovered ? "var(--primary)" : "var(--primary-soft)",
                        }}
                      />
                      <div className="mono text-[12px] leading-tight text-ink-3 mt-1.5 w-full text-center">
                        {p.label.slice(5)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* Model mix */}
          <Panel className="p-0 overflow-hidden">
            <div className="px-5 pt-4 pb-2">
              <PanelHeader title="Model mix (all time)" className="mb-1" />
            </div>
            {models.length === 0 ? (
              <EmptyState title="No model data yet." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-line-2">
                      <th className="py-2.5 px-5">
                        <ColumnTip label="Model" tip="Model identifier used across sessions." />
                      </th>
                      <th className="py-2.5 px-4 w-48">
                        <ColumnTip label="Share" tip="Percentage of total usage attributed to this model." />
                      </th>
                      <th className="py-2.5 px-4 text-right">
                        <ColumnTip label="Messages" tip="Total assistant turns served by this model." align="right" />
                      </th>
                      <th className="py-2.5 px-4 text-right">
                        <ColumnTip label="Tokens" tip="Combined input, output, and cache tokens processed." align="right" />
                      </th>
                      <th className="py-2.5 px-5 text-right">
                        <ColumnTip label="List-Price Cost" tip="Equivalent API cost at published token list prices." align="right" />
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line-1">
                    {models.map((m) => (
                      <tr key={m.model} className="hover:bg-[color:var(--surface-3)] transition-colors">
                        <td className="py-3 px-5 text-[13px] text-ink-1 break-words">{m.model}</td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2.5">
                            <div className="progress-bar flex-1 min-w-[80px]">
                              <div
                                className="progress-bar-fill"
                                style={{ width: `${Math.max(1, m.pct)}%` }}
                              />
                            </div>
                            <span className="mono text-[12px] text-ink-2 w-10 text-right shrink-0">
                              {m.pct}%
                            </span>
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right mono text-[12px] text-ink-2">
                          {m.messages.toLocaleString()}
                        </td>
                        <td className="py-3 px-4 text-right mono text-[12px] text-ink-2">
                          {fmtTokens(m.totalTokens)}
                        </td>
                        <td className="py-3 px-5 text-right mono text-[12px] text-ink-1">
                          {fmtUsd(m.costUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}
    </PageShell>
  );
}

function GaugeCard({ label, pct, tip }: { label: string; pct: number | null; tip: string }) {
  const v = pct ?? 0;
  const dim: Dim = pct == null ? "neutral" : v >= 85 ? "err" : v >= 60 ? "warn" : "ok";
  return (
    <StatTile
      label={label}
      value={pct == null ? "—" : `${pct}%`}
      dim={dim}
      tip={tip}
      sub={
        <div className="progress-bar mt-1">
          <div className="progress-bar-fill" style={{ width: `${Math.min(100, v)}%` }} />
        </div>
      }
    />
  );
}

function PeriodCard({ label, t, tip }: { label: string; t: Totals; tip: string }) {
  return (
    <Panel className="p-4 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="label-caps">{label}</span>
        <InfoTip size="sm" title={label} text={tip} label={`About ${label} usage`} />
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="stat-value text-ink-1">{fmtUsd(t.costUsd)}</span>
        <span className="mono text-[12px] text-ink-3">
          {fmtTokens(t.totalTokens)} tok · {t.messages} msgs
        </span>
      </div>
    </Panel>
  );
}
