"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { wikiPageUrl } from "@/lib/wiki-links";
import KnowledgeGraph from "@/components/wiki/KnowledgeGraph";
import { InfoTip, PageHeader, PageShell, Pill } from "@/components/ui/chrome";

interface GraphData {
  nodes: Array<{
    id: string;
    title: string;
    category: string;
    quality?: number;
    backlinkCount: number;
  }>;
  edges: Array<{
    source: string;
    target: string;
  }>;
}

const LEGEND_ITEMS = [
  { label: "System", color: "var(--data-teal)", tip: "Core LifeOS documentation files." },
  { label: "People", color: "var(--data-teal)", tip: "Knowledge notes about individuals." },
  { label: "Companies", color: "var(--data-amber)", tip: "Organizations and companies in your archive." },
  { label: "Ideas", color: "var(--data-violet)", tip: "Concepts, frameworks, and research notes." },
  { label: "Books / Blogs", color: "var(--data-red)", tip: "Books, essays, and long-form reading notes." },
];

export default function GraphPage() {
  const router = useRouter();

  const { data, isLoading } = useQuery<GraphData>({
    queryKey: ["wiki-graph"],
    queryFn: async () => {
      const res = await fetch("/api/wiki/graph");
      if (!res.ok) throw new Error("Failed to fetch graph data");
      return res.json();
    },
    staleTime: 60_000,
  });

  const handleNodeClick = (slug: string, category: string) => {
    router.push(wikiPageUrl(category, slug));
  };

  if (isLoading || !data) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="label-caps text-ink-3">Loading graph…</div>
      </div>
    );
  }

  return (
    <PageShell fullBleed className="h-full">
      <div className="px-6 pt-5 pb-3 max-sm:px-4 shrink-0 flex flex-col gap-3 border-b border-line-2">
        <PageHeader
          art="system"
          title="Knowledge Graph"
          subtitle="Explore how system docs, people, companies, and ideas connect."
          help="Click any node to open its page. Hover to highlight neighbors and drag or scroll to explore."
          techTitle="Knowledge Graph Index"
          techEyebrow="Link Topology"
          techSections={[
            {
              heading: "Graph Construction",
              body: "Built from wikilinks across system documentation and personal knowledge notes. Node size scales with incoming backlink count.",
            },
            {
              heading: "API Endpoint",
              body: "Nodes and edges are fetched and cached for 60 seconds.",
              mono: "GET /api/wiki/graph",
            },
          ]}
          className="pb-3 border-b-0"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Pill>{data.nodes.length} nodes</Pill>
              <Pill>{data.edges.length} edges</Pill>
              <Link
                href="/system"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>System Index</span>
              </Link>
            </div>
          }
        />

        {/* Forwarding info banner to canonical routes */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[color:var(--border)] px-3.5 py-2.5">
          <p className="text-[13px] text-ink-2 break-words min-w-0 flex-1">
            This graph is also available at the canonical routes for Documentation and Memory Graph.
          </p>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Link
              href="/memory/graph"
              className="inline-flex items-center px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] transition-colors"
            >
              /memory/graph →
            </Link>
            <Link
              href="/docs"
              className="inline-flex items-center px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] transition-colors"
            >
              /docs →
            </Link>
          </div>
        </div>

        {/* Legend — key colours match the canvas node colour scale */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          {LEGEND_ITEMS.map((item) => (
            <span
              key={item.label}
              className="inline-flex items-center gap-1.5 mono text-[12px] uppercase tracking-[0.06em] text-ink-2"
            >
              <span className="fig-key is-round" style={{ color: item.color }} aria-hidden />
              <span>{item.label}</span>
              <InfoTip size="sm" title={item.label} text={item.tip} label={`About ${item.label} nodes`} />
            </span>
          ))}
        </div>
      </div>

      {/* Graph canvas */}
      <div className="flex-1 min-h-0 overflow-hidden">
        <KnowledgeGraph
          nodes={data.nodes}
          edges={data.edges}
          onNodeClick={handleNodeClick}
        />
      </div>
    </PageShell>
  );
}
