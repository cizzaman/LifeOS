"use client";
import { useEffect, useState } from "react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Marker,
  ColumnTip,
  InfoTip,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface BusinessData {
  latestRevenueReport?: string;
  revenueSummary?: string;
  revenueByProduct?: string;
  revenueAllSections?: Array<{ heading: string; body: string }>;
  businessOverview?: Array<{ heading: string; body: string }>;
  ulOverview?: Array<{ heading: string; body: string }>;
}

interface RevenueMetrics {
  total?: string;
  deals?: string;
  accounts?: string;
  avgDeal?: string;
  largest?: string;
  smallest?: string;
}

interface ProductRow {
  product: string;
  revenue: number;
  pct: string;
  deals: string;
  avgPrice: string;
}

function parseMetrics(md?: string): RevenueMetrics {
  if (!md) return {};
  const out: Record<string, string> = {};
  for (const line of md.split("\n")) {
    const m = line.match(/\*\*([^*]+)\*\*\s*\|\s*([^|]+)\|/);
    if (m) out[m[1].trim().toLowerCase()] = m[2].trim();
  }
  return {
    total: out["total revenue"],
    deals: out["deals closed"],
    accounts: out["unique accounts"],
    avgDeal: out["average deal (by line item)"],
    largest: out["largest single deal"],
    smallest: out["smallest single deal"],
  };
}

function parseProducts(md?: string): ProductRow[] {
  if (!md) return [];
  const out: ProductRow[] = [];
  const lines = md.split("\n").filter((l) => l.trim().startsWith("|") && l.includes("$"));
  for (const line of lines) {
    const cells = line
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length < 4) continue;
    const name = cells[0].replace(/\*\*/g, "");
    const revenue = parseInt(cells[1].replace(/[$,]/g, ""), 10);
    if (isNaN(revenue)) continue;
    out.push({
      product: name,
      revenue,
      pct: cells[2] || "",
      deals: cells[3] || "",
      avgPrice: cells[4] || "",
    });
  }
  return out.sort((a, b) => b.revenue - a.revenue);
}

const AXIS_TICK = { fill: "var(--ink-3)", fontSize: 12, fontFamily: "var(--font-mono)" };

const BUSINESS_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Revenue Parsing",
    body: "Reads your latest revenue report markdown to extract headline deal KPIs and per-product revenue tables automatically.",
    mono: "GET /api/life/business\n~/.claude/LIFEOS/USER/BUSINESS/",
  },
  {
    heading: "Privacy",
    body: "Revenue totals, product breakdowns, and company notes are tagged data-sensitive so Observer Mode blurs them during screen sharing.",
  },
];

function RevenueByProduct({ products }: { products: ProductRow[] }) {
  if (products.length === 0) return null;
  const hasAvgPrice = products.some((p) => Boolean(p.avgPrice));
  return (
    <Panel>
      <PanelHeader
        title="Revenue by Product"
        actions={
          <InfoTip
            size="sm"
            title="Revenue by Product"
            text="Gross revenue ranked by product or service line from your latest revenue report."
          />
        }
      />
      <div data-sensitive style={{ height: 240 }}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={products} layout="vertical" margin={{ left: 20, right: 60 }}>
            <XAxis
              type="number"
              stroke="var(--line-3)"
              tick={AXIS_TICK}
              tickLine={false}
              tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`}
            />
            <YAxis
              type="category"
              dataKey="product"
              stroke="var(--line-3)"
              tick={AXIS_TICK}
              tickLine={false}
              width={200}
            />
            <Tooltip
              cursor={{ fill: "var(--surface-3)" }}
              contentStyle={{
                background: "var(--surface-1)",
                border: "1px solid var(--line-3)",
                borderRadius: 10,
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                color: "var(--ink-1)",
              }}
              formatter={(v: number) => [`$${v.toLocaleString()}`, "Revenue"]}
            />
            <Bar
              dataKey="revenue"
              fill="var(--viz-1)"
              fillOpacity={0.14}
              stroke="var(--viz-1)"
              strokeWidth={1.5}
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div
        className="mt-4 pt-4 border-t border-line-2 overflow-x-auto"
        data-sensitive
      >
        <table className="w-full" style={{ borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th className="text-left px-2 py-2 border-b border-line-2">
                <ColumnTip label="Product" tip="Product or service line from the latest revenue breakdown." />
              </th>
              <th className="text-right px-2 py-2 border-b border-line-2">
                <ColumnTip label="Revenue" align="right" tip="Gross revenue attributed to this product line." />
              </th>
              <th className="text-right px-2 py-2 border-b border-line-2">
                <ColumnTip label="Share" align="right" tip="Percentage of total period revenue contributed by this product." />
              </th>
              <th className="text-right px-2 py-2 border-b border-line-2">
                <ColumnTip label="Deals" align="right" tip="Count of closed deals or units sold for this product." />
              </th>
              {hasAvgPrice && (
                <th className="text-right px-2 py-2 border-b border-line-2">
                  <ColumnTip label="Avg Price" align="right" tip="Average realized price per deal for this product." />
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {products.map((p) => (
              <tr key={p.product}>
                <td className="px-2 py-2 border-b border-line-1 text-ink-1">{p.product}</td>
                <td className="px-2 py-2 border-b border-line-1 text-right mono text-ink-1">
                  ${p.revenue.toLocaleString()}
                </td>
                <td className="px-2 py-2 border-b border-line-1 text-right mono text-ink-2">{p.pct || "—"}</td>
                <td className="px-2 py-2 border-b border-line-1 text-right mono text-ink-2">{p.deals || "—"}</td>
                {hasAvgPrice && (
                  <td className="px-2 py-2 border-b border-line-1 text-right mono text-ink-2">{p.avgPrice || "—"}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function SectionGrid({ sections }: { sections?: Array<{ heading: string; body: string }> }) {
  if (!sections || sections.length === 0) return null;
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      {sections.map((s, i) => (
        <Panel key={i}>
          <PanelHeader title={s.heading} className="mb-2" />
          <div className="text-xs whitespace-pre-wrap text-ink-2" data-sensitive>
            {s.body}
          </div>
        </Panel>
      ))}
    </div>
  );
}

export default function BusinessPage() {
  const [data, setData] = useState<BusinessData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/life/business")
      .then((r) => (r.ok ? r.json() : null))
      .then(setData)
      .catch((e) => setError(String(e)));
  }, []);
  if (error) {
    return (
      <PageShell>
        <PageHeader
          title="Business"
          art="business"
          subtitle="Revenue performance, product mix, and company context."
          help="Summarizes your latest revenue report, product-level breakdown, and strategic business notes."
          techEyebrow="Business Context"
          techSections={BUSINESS_TECH_SECTIONS}
        />
        <Panel>
          <h2 className="flex items-center gap-2 text-[15px] text-ink-1">
            <Marker dim="err" /> Failed to load business
          </h2>
          <p className="text-sm text-ink-2">{error}</p>
        </Panel>
      </PageShell>
    );
  }
  if (!data) {
    return (
      <PageShell>
        <PageHeader
          title="Business"
          art="business"
          subtitle="Revenue performance, product mix, and company context."
          help="Summarizes your latest revenue report, product-level breakdown, and strategic business notes."
          techEyebrow="Business Context"
          techSections={BUSINESS_TECH_SECTIONS}
        />
        <div className="text-sm text-ink-2">Loading Business…</div>
      </PageShell>
    );
  }

  const metrics = parseMetrics(data.revenueSummary);
  const products = parseProducts(data.revenueByProduct);
  const isFreshInstall =
    !data.revenueSummary &&
    !data.revenueByProduct &&
    (!data.businessOverview || data.businessOverview.length === 0) &&
    (!data.ulOverview || data.ulOverview.length === 0) &&
    (!data.revenueAllSections || data.revenueAllSections.length === 0);

  return (
    <PageShell>
      <PageHeader
        title="Business"
        art="business"
        subtitle="Revenue performance, product mix, and company context."
        help="Summarizes your latest revenue report, product-level breakdown, and strategic business notes."
        techEyebrow="Business Context"
        techSections={BUSINESS_TECH_SECTIONS}
        actions={
          data.latestRevenueReport ? (
            <span className="text-[12px] text-ink-3 mono">Report: {data.latestRevenueReport}</span>
          ) : undefined
        }
      />

      {isFreshInstall && (
        <EmptyStateGuide
          section="Business Context"
          description="Your business operations data — revenue streams, customers, deals, pipeline."
          userDir="BUSINESS"
          daPromptExample="walk me through my business context"
        />
      )}

      {(metrics.total || metrics.deals) && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4" data-sensitive>
          {metrics.total && (
            <StatTile
              dim="money"
              label="Latest Revenue"
              value={metrics.total}
              tip="Total gross revenue recorded in the most recent revenue report."
            />
          )}
          {metrics.deals && (
            <StatTile
              dim="money"
              label="Deals Closed"
              value={metrics.deals}
              tip="Count of closed deals or orders included in the latest reporting period."
            />
          )}
          {metrics.accounts && (
            <StatTile
              dim="money"
              label="Accounts"
              value={metrics.accounts}
              tip="Number of unique customer accounts represented across closed deals."
            />
          )}
          {metrics.avgDeal && (
            <StatTile
              dim="money"
              label="Avg Deal"
              value={metrics.avgDeal}
              tip="Mean revenue per closed deal line item."
            />
          )}
          {metrics.largest && (
            <StatTile
              dim="money"
              label="Largest"
              value={metrics.largest}
              tip="Highest single-deal value closed in the current reporting period."
            />
          )}
        </div>
      )}

      <RevenueByProduct products={products} />

      {data.businessOverview && data.businessOverview.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2 className="label-caps">Business Overview</h2>
          <SectionGrid sections={data.businessOverview} />
        </section>
      )}
      {data.ulOverview && data.ulOverview.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2 className="label-caps">Company Overview</h2>
          <SectionGrid sections={data.ulOverview} />
        </section>
      )}
      {data.revenueAllSections && data.revenueAllSections.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2 className="label-caps">Revenue Details</h2>
          <SectionGrid sections={data.revenueAllSections} />
        </section>
      )}
    </PageShell>
  );
}
