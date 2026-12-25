"use client";

import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  EmptyState,
  Marker,
  InfoTip,
  type TechDetailSection,
} from "@/components/ui/chrome";

const BOOKS_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Library Source",
    body: "Books are parsed live from your personal reading list markdown file. Edits appear on reload with no rebuild required.",
    mono: "~/.claude/LIFEOS/USER/BOOKS.md\nGET /api/books",
  },
  {
    heading: "Ratings & Canonical Stars",
    body: "Ratings use a 1–10 personal scale. Starred entries mark canonical books considered foundational or worth frequent re-reading.",
  },
];

/**
 * Books tab — {{PRINCIPAL_NAME}}'s favorite books. Zero data in this component; it fetches
 * /api/books (which reads USER/BOOKS.md) and renders it. Data/code separated.
 */

interface Book {
  title: string;
  author?: string;
  year?: number;
  rating?: number;
  themes?: string[];
  canonical?: boolean;
}
interface Group { category: string; books: Book[] }
interface BooksData { count: number; lastUpdated: string | null; groups: Group[] }

export default function BooksPage() {
  const [data, setData] = useState<BooksData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/books")
      .then((r) => r.json())
      .then(setData)
      .catch((e) => setError(String(e)));
  }, []);

  const canonicalCount = (data?.groups ?? []).reduce(
    (sum, g) => sum + g.books.filter((b) => b.canonical).length,
    0,
  );

  return (
    <PageShell className="max-w-[1100px]">
      <PageHeader
        title="Books"
        art="books"
        subtitle="Curated library of favorite books worth re-reading."
        help="Personal reading canon organized by category, with personal ratings, recurring themes, and starred foundational favorites."
        techEyebrow="Books Library"
        techSections={BOOKS_TECH_SECTIONS}
        actions={
          data?.lastUpdated ? (
            <span className="mono text-[12px] text-ink-3">Updated {data.lastUpdated}</span>
          ) : undefined
        }
      />

      {error && (
        <div className="flex items-center gap-2 text-ink-2 text-sm">
          <Marker dim="warn" />
          Couldn&apos;t reach Books API: {error}
        </div>
      )}
      {!data && !error && <div className="text-ink-3 text-sm">Loading…</div>}
      {data && data.groups.length === 0 && !error && (
        <EmptyState title="No books yet" hint="Add books to USER/BOOKS.md to populate this page." />
      )}

      {data && data.groups.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <StatTile
            dim="creative"
            label="Books Tracked"
            value={data.count}
            tip="Total curated titles recorded in your personal reading list."
          />
          <StatTile
            dim="blue"
            label="Canonical"
            value={canonicalCount}
            tip="Starred foundational books marked as top favorites worth re-reading."
          />
          <StatTile
            dim="neutral"
            label="Categories"
            value={data.groups.length}
            tip="Subject groupings used to organize your library."
          />
        </div>
      )}

      {data?.groups.map((g) => (
        <section key={g.category} className="flex flex-col gap-3">
          <PanelHeader
            title={g.category}
            meta={`${g.books.length} ${g.books.length === 1 ? "book" : "books"}`}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            {g.books.map((b, i) => (
              <Panel key={`${b.title}-${i}`} hover className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-ink-1 font-medium flex items-start gap-1.5">
                      {b.canonical && (
                        <Star className="w-3.5 h-3.5 shrink-0 mt-1 text-[color:var(--primary)]" strokeWidth={1.5} aria-label="Canonical" />
                      )}
                      <span>{b.title}</span>
                    </div>
                    <div className="text-ink-2 text-sm mt-0.5">
                      {b.author}
                      {b.year ? ` · ${b.year}` : ""}
                    </div>
                  </div>
                  {typeof b.rating === "number" && (
                    <span className="shrink-0 inline-flex items-center gap-1 mono text-sm text-ink-1">
                      <span>{b.rating}/10</span>
                      <InfoTip
                        size="sm"
                        title="Personal Rating"
                        text="Your personal 1–10 score for this book's lasting value and re-readability."
                      />
                    </span>
                  )}
                </div>
                {b.themes && b.themes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {b.themes.map((t) => (
                      <Pill key={t}>{t}</Pill>
                    ))}
                  </div>
                )}
              </Panel>
            ))}
          </div>
        </section>
      ))}
    </PageShell>
  );
}
