"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import WikiMeta from "@/components/wiki/WikiMeta";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { Search, X } from "lucide-react";
import Link from "next/link";
import { wikiPageUrl } from "@/lib/wiki-links";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import {
  normalizeRemoteSearchResponse,
  safeLocalUrl,
} from "@/lib/palette/search-kit";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Pill,
  ColumnTip,
  type TechDetailSection,
} from "@/components/ui/chrome";

const KNOWLEDGE_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Memory archive layout",
    body: "All personal knowledge notes, work ISAs, lessons, and wisdom entries live as markdown files with YAML frontmatter under ~/.claude/LIFEOS/MEMORY/ and are indexed via /api/wiki.",
    mono: "~/.claude/LIFEOS/MEMORY/",
  },
  {
    heading: "Search & ranking",
    body: "Instant full-text search uses POST /api/search (scope: wiki) so search terms never appear in URLs or access logs, grouping matches by category.",
  },
  {
    heading: "Connected graph",
    body: "Notes link together through [[wikilinks]], frontmatter related fields, and shared tags. Open /memory/graph to explore the entire corpus visually.",
  },
];

interface WikiPage {
  slug: string;
  title: string;
  category: string;
  tags?: string[];
  quality?: number;
  lastModified: string;
  wordCount: number;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
}

interface WikiIndex {
  tree: unknown[];
  recentChanges: WikiPage[];
  stats: {
    totalPages: number;
    totalPeople: number;
    totalCompanies: number;
    totalIdeas: number;
    totalBlogs: number;
    totalBooks: number;
    totalResearch?: number;
    totalIsas?: number;
    totalLessons?: number;
    totalWisdom?: number;
  };
}

interface PageDetail {
  slug: string;
  title: string;
  category: string;
  content: string;
  wordCount: number;
  lastModified: string;
  backlinks: Array<{ slug: string; title: string; category: string }>;
  related?: Array<{ slug: string; title: string; category: string }>;
  wikilinks: string[];
  tags?: string[];
  quality?: number;
  filePath?: string;
  author?: string;
  source?: string;
  sourceUrl?: string;
  postDate?: string;
}

interface SearchHit {
  id: string;
  title: string;
  category: string;
  href: string;
  subtitle?: string;
  excerpt?: string;
  score: number;
}

const SEARCH_CATEGORY_LABELS: Record<string, string> = {
  "system-doc": "System",
  doc: "System",
  "portal-chapter": "Docs Portal",
  "portal-glossary": "Glossary",
  wiki: "Wiki",
  person: "People",
  company: "Companies",
  idea: "Ideas",
  blog: "Blogs",
  book: "Books",
  research: "Research",
  isa: "ISAs",
  lesson: "Lessons",
  wisdom: "Wisdom",
};

function KnowledgeHeroSearch({ totalPages }: { totalPages: number }) {
  const { observerMode } = useObserverMode();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch("/api/search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(observerMode ? { "X-LifeOS-Observer": "1" } : {}),
          },
          body: JSON.stringify({
            q: trimmed,
            scope: "wiki",
            limit: 30,
            ...(observerMode ? { observer: true } : {}),
          }),
          signal: controller.signal,
        });
        if (res.ok && !controller.signal.aborted) {
          const data = await res.json();
          const normalized = normalizeRemoteSearchResponse(data);
          const mapped: SearchHit[] = normalized.hits.map((hit) => ({
            id: hit.id,
            title: hit.title,
            category: hit.badge || "wiki",
            href: safeLocalUrl(hit.href, "/memory/knowledge"),
            subtitle: hit.subtitle,
            excerpt: hit.excerpt,
            score: hit.score,
          }));
          setResults(mapped);
        }
      } catch {
        // ignore aborted or transient network errors
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, observerMode]);

  const grouped = results.reduce<Record<string, SearchHit[]>>((acc, r) => {
    const cat = r.category;
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(r);
    return acc;
  }, {});

  return (
    <div className="space-y-3">
      <Panel className="p-0">
        <div className="flex items-center gap-3 px-5 py-4">
          <Search className="w-5 h-5 shrink-0 text-ink-3" strokeWidth={1.5} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                inputRef.current?.blur();
              } else if (e.key === "Enter" && results[0]) {
                e.preventDefault();
                router.push(safeLocalUrl(results[0].href, "/memory/knowledge"));
              }
            }}
            placeholder={`Search ${totalPages.toLocaleString()} entries — people, companies, ideas, blogs, books…`}
            className="flex-1 min-w-0 bg-transparent outline-none text-ink-1 placeholder:text-ink-3"
            style={{ fontSize: 16 }}
            autoFocus
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="text-ink-3 hover:text-ink-1 shrink-0 transition-colors cursor-pointer"
              aria-label="Clear search"
            >
              <X className="w-4 h-4" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </Panel>

      {query.trim() && (
        <Panel className="p-0 overflow-hidden">
          {loading && results.length === 0 && (
            <div className="px-5 py-6 text-sm text-ink-3">Searching…</div>
          )}
          {!loading && results.length === 0 && (
            <div className="px-5 py-6 text-sm text-ink-3">
              No results for &ldquo;{query}&rdquo;
            </div>
          )}
          {results.length > 0 && (
            <div className="max-h-[60vh] overflow-y-auto">
              {Object.entries(grouped).map(([cat, items]) => {
                const label = SEARCH_CATEGORY_LABELS[cat] || cat;
                return (
                  <div key={cat}>
                    <div className="flex items-center gap-2 px-5 py-2 border-b border-line-1">
                      <span className="label-caps">{label}</span>
                      <span className="ml-auto mono text-[12px] text-ink-3">{items.length}</span>
                    </div>
                    {items.map((r) => (
                      <Link
                        key={r.id}
                        href={r.href}
                        className="flex flex-col gap-1.5 px-5 py-2.5 hover:bg-surface-3 transition-colors border-b border-line-1"
                      >
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="flex-1 min-w-0 break-words text-ink-1" style={{ fontSize: 14 }}>
                            {r.title}
                          </span>
                          {r.subtitle && (
                            <span className="text-ink-2 break-words" style={{ fontSize: 13 }}>
                              {r.subtitle}
                            </span>
                          )}
                        </div>
                        {r.excerpt && (
                          <span className="break-words text-ink-3" style={{ fontSize: 13 }}>
                            {r.excerpt}
                          </span>
                        )}
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}

const MEMORY_CATEGORIES = new Set([
  "person", "company", "idea", "blog", "book", "research", "isa", "lesson", "wisdom",
]);

function KnowledgeLanding({ data }: { data: WikiIndex }) {
  const knowledgeEntries = data.recentChanges.filter((p) => MEMORY_CATEGORIES.has(p.category));

  const isFreshInstall = data.stats.totalPages === 0;

  return (
    <div className="h-full overflow-y-auto p-6 max-sm:p-4">
      <PageShell>
        {isFreshInstall && (
          <EmptyStateGuide
            section="Cortex"
            description="Everything the system knows — people, companies, ideas, research, work sessions (ISAs), lessons, and wisdom. Notes live under ~/.claude/LIFEOS/MEMORY/."
            daPromptExample="help me start my memory archive"
          />
        )}

        <PageHeader
          art="knowledge"
          title="Cortex"
          subtitle="Search and browse everything your system remembers."
          help="Your unified memory archive covering people, companies, ideas, blogs, books, research, work sessions, lessons, and wisdom."
          techTitle="Cortex — Memory & Knowledge Archive"
          techEyebrow="Memory Index"
          techSections={KNOWLEDGE_TECH_SECTIONS}
        />

        <KnowledgeHeroSearch totalPages={data.stats.totalPages} />

        {/* Stats */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {[
            { label: "People", count: data.stats.totalPeople, tip: "Profiles and notes on individuals in your network and research." },
            { label: "Companies", count: data.stats.totalCompanies, tip: "Organizations, startups, and institutions tracked in memory." },
            { label: "Ideas", count: data.stats.totalIdeas, tip: "Captured concepts, notes, and sparks promoted into Knowledge." },
            { label: "Blogs", count: data.stats.totalBlogs ?? 0, tip: "Saved essays, articles, and blog posts." },
            { label: "Books", count: data.stats.totalBooks ?? 0, tip: "Book notes, highlights, and reading summaries." },
            { label: "Research", count: data.stats.totalResearch ?? 0, tip: "Deep dives, technical investigations, and reference briefs." },
            { label: "ISAs", count: data.stats.totalIsas ?? 0, tip: "Ideal State Artifacts capturing project specifications and criteria." },
            { label: "Lessons", count: data.stats.totalLessons ?? 0, tip: "Distilled lessons learned from completed work sessions." },
            { label: "Wisdom", count: data.stats.totalWisdom ?? 0, tip: "Durable principles, mental models, and curated insights." },
          ].map(({ label, count, tip }) => (
            <StatTile key={label} label={label} value={count} tip={tip} />
          ))}
        </div>

        {/* Recent changes */}
        <Panel className="p-0 overflow-hidden">
          <PanelHeader title="Recent Changes" className="px-5 pt-5 mb-3" />
          <div className="hidden sm:flex items-center gap-x-3 px-5 py-2 border-y border-line-2 label-caps text-ink-3">
            <span className="w-24 shrink-0">
              <ColumnTip label="Type" tip="Memory object category for this entry." />
            </span>
            <span className="flex-1 min-w-0">
              <ColumnTip label="Title" tip="Note title; click any row to read the full markdown entry." />
            </span>
            <span className="shrink-0">
              <ColumnTip label="Updated" align="right" tip="Date this entry was last modified on disk." />
            </span>
          </div>
          <div className="divide-y divide-line-1">
            {knowledgeEntries.slice(0, 20).map((page) => {
              return (
                <Link
                  key={page.slug + page.category}
                  href={wikiPageUrl(page.category, page.slug)}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 hover:bg-surface-3 transition-colors"
                >
                  <Pill className="w-24 shrink-0">{page.category}</Pill>
                  <span className="min-w-0 flex-1 break-words text-ink-1" style={{ fontSize: 14 }}>
                    {page.title}
                  </span>
                  {page.author && (
                    <span className="text-ink-2" style={{ fontSize: 13 }}>
                      {page.author}
                    </span>
                  )}
                  <span className="shrink-0 mono text-ink-3" style={{ fontSize: 12 }}>
                    {new Date(page.lastModified).toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                    })}
                  </span>
                </Link>
              );
            })}
          </div>
        </Panel>
      </PageShell>
    </div>
  );
}

function KnowledgePageInner() {
  const searchParams = useSearchParams();
  const category = searchParams.get("category");
  const slug = searchParams.get("slug");
  const isViewingKnowledge = !!category && !!slug;
  const isViewing = isViewingKnowledge;

  const { data: indexData } = useQuery<WikiIndex>({
    queryKey: ["wiki-index"],
    queryFn: async () => {
      const res = await fetch("/api/wiki");
      if (!res.ok) throw new Error("Failed to fetch wiki index");
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isViewing,
  });

  const { data: knowledgeDetail } = useQuery<PageDetail>({
    queryKey: ["wiki-knowledge", category, slug],
    queryFn: async () => {
      const res = await fetch(`/api/wiki/knowledge/${category}/${slug}`);
      if (!res.ok) throw new Error("Failed to fetch knowledge note");
      return res.json();
    },
    enabled: isViewingKnowledge,
  });

  if (isViewingKnowledge && knowledgeDetail) {
    return (
      <div className="flex h-full max-md:flex-col max-md:h-auto">
        {/* inline flex: `flex-1` here loses its grow to an unlayered CSS rule and collapses the body to width 0 — inline restores it */}
        <div className="flex-1 overflow-y-auto p-6 max-sm:p-4 max-w-4xl" style={{ flex: "1 1 auto", minWidth: 0 }}>
          <MarkdownRenderer content={knowledgeDetail.content} />
        </div>
        <WikiMeta
          title={knowledgeDetail.title}
          category={knowledgeDetail.category}
          tags={knowledgeDetail.tags}
          quality={knowledgeDetail.quality}
          lastModified={knowledgeDetail.lastModified}
          wordCount={knowledgeDetail.wordCount}
          backlinks={knowledgeDetail.backlinks}
          filePath={knowledgeDetail.filePath}
          author={knowledgeDetail.author}
          source={knowledgeDetail.source}
          sourceUrl={knowledgeDetail.sourceUrl}
          postDate={knowledgeDetail.postDate}
          related={knowledgeDetail.related}
          className="max-md:w-full max-md:h-auto max-md:border-l-0 max-md:border-t"
        />
      </div>
    );
  }

  if (!isViewing && indexData) {
    return <KnowledgeLanding data={indexData} />;
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-sm text-ink-3">Loading...</div>
    </div>
  );
}

export default function KnowledgePage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-sm text-ink-3">Loading...</div>
        </div>
      }
    >
      <KnowledgePageInner />
    </Suspense>
  );
}
