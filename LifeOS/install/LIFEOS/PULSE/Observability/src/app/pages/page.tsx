"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  TabBar,
  type TechDetailSection,
} from "@/components/ui/chrome";

const PAGES_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Registry file",
    body: "Configure custom HTML pages in USER/CONFIG/pages.yaml. Each entry defines a URL slug, display title, and file path served by /api/pages/<slug>.",
    mono: "USER/CONFIG/pages.yaml\npages:\n  - slug: my-page\n    title: My Page\n    path: ~/path/to/page.html",
  },
  {
    heading: "Iframe isolation",
    body: 'Pages render inside a sandboxed iframe (sandbox="allow-scripts", no allow-same-origin, referrerPolicy="no-referrer") so embedded scripts work without accessing Pulse APIs or session state.',
  },
];

interface PageEntry {
  slug: string;
  title: string;
}

function UserPages() {
  const params = useSearchParams();
  const router = useRouter();
  const [pages, setPages] = useState<PageEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"preview" | "registry">("preview");

  useEffect(() => {
    fetch("/api/pages", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((json: { pages: PageEntry[] }) => setPages(json.pages ?? []))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const filteredPages = useMemo(() => {
    const list = pages ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) => p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q),
    );
  }, [pages, query]);

  const tableColumns = useMemo<DataTableColumn<PageEntry>[]>(
    () => [
      {
        id: "title",
        label: "Title",
        sortType: "text",
        sortValue: (row) => row.title,
        exportValue: (row) => row.title,
        render: (row) => <span className="text-[14px] font-medium text-ink-1">{row.title}</span>,
      },
      {
        id: "slug",
        label: "Slug",
        sortType: "text",
        sortValue: (row) => row.slug,
        exportValue: (row) => row.slug,
        render: (row) => <span className="mono text-[12px] text-ink-2 break-all">{row.slug}</span>,
      },
      {
        id: "url",
        label: "Sandbox URL",
        sortType: false,
        exportValue: (row) => `/api/pages/${encodeURIComponent(row.slug)}`,
        render: (row) => (
          <a
            href={`/api/pages/${encodeURIComponent(row.slug)}`}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="mono text-[12px] text-ink-1 underline inline-flex items-center gap-1"
          >
            <span>/api/pages/{row.slug}</span>
            <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.5} aria-hidden />
          </a>
        ),
      },
    ],
    [],
  );

  const exportColumns = useMemo<ExportColumn<PageEntry>[]>(
    () => [
      { key: "title", label: "Title" },
      { key: "slug", label: "Slug" },
      { key: "url", label: "Endpoint", get: (r) => `/api/pages/${encodeURIComponent(r.slug)}` },
    ],
    [],
  );

  const requested = params.get("p");
  const list = pages ?? [];
  const current = list.find((p) => p.slug === requested) ?? filteredPages[0] ?? list[0] ?? null;

  const select = (slug: string) => {
    setMode("preview");
    router.replace(`/pages?p=${encodeURIComponent(slug)}`);
  };

  return (
    <PageShell>
      <PageHeader
        art="pages"
        title="Pages"
        subtitle="Custom standalone HTML pages embedded safely inside a sandboxed frame."
        help="Displays self-contained HTML pages registered in USER/CONFIG/pages.yaml, isolated without same-origin access to Pulse."
        techTitle="Pages — Custom HTML Registry"
        techEyebrow="Configuration & Sandbox"
        techSections={PAGES_TECH_SECTIONS}
        actions={
          list.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <TabBar
                tabs={[
                  { id: "preview", label: "Preview" },
                  { id: "registry", label: "Registry", badge: list.length },
                ]}
                active={mode}
                onChange={setMode}
              />
              <ExportMenu
                filename="lifeos-pages"
                title="Registered User Pages"
                columns={exportColumns}
                rows={filteredPages}
                label="Export"
              />
            </div>
          ) : undefined
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-[15px] font-medium text-ink-1">
                <Marker dim="err" filled /> Failed to load pages
              </h2>
              <p className="text-[13px] text-ink-2 mt-1">{error}</p>
            </div>
            <ReportIssueLink fromPath="/pages" errorTitle={`Pages load failed: ${error}`} />
          </div>
        </Panel>
      )}

      {!error && !pages && <div className="text-[13px] text-ink-2">Loading pages…</div>}

      {!error && pages && pages.length === 0 && (
        <EmptyState
          title="No pages configured"
          hint={
            <>
              List HTML files in <code className="mono text-ink-1">USER/CONFIG/pages.yaml</code> as{" "}
              <code className="mono text-ink-1">pages: [{"{"} slug, title, path {"}"}]</code>.
            </>
          }
        />
      )}

      {!error && pages && pages.length > 0 && (
        <>
          {pages.length > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 print-hidden">
              <input
                type="search"
                data-page-search=""
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter registered pages…"
                aria-label="Filter pages"
                className="w-full sm:max-w-xs px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
              />
              <Pill>sandbox: allow-scripts · no same-origin</Pill>
            </div>
          )}

          {mode === "registry" ? (
            <Panel>
              <PanelHeader title="Registered HTML pages" meta={`${filteredPages.length} of ${pages.length}`} />
              <DataTable
                columns={tableColumns}
                rows={filteredPages}
                rowKey={(row) => row.slug}
                getRowLabel={(row) => row.title}
                onRowClick={(row) => select(row.slug)}
                defaultSort={{ columnId: "title", direction: "asc" }}
                exportFilename="lifeos-pages"
                emptyLabel="No matching pages."
                ariaLabel="Registered user pages table"
              />
            </Panel>
          ) : current ? (
            <>
              {filteredPages.length > 1 && (
                <TabBar
                  tabs={filteredPages.map((p) => ({ id: p.slug, label: p.title }))}
                  active={current.slug}
                  onChange={select}
                />
              )}
              {requested && requested !== current.slug && (
                <p className="text-[13px] text-ink-2">
                  No page named &ldquo;{requested}&rdquo;. Showing {current.title}.
                </p>
              )}
              <iframe
                key={current.slug}
                title={current.title}
                src={`/api/pages/${encodeURIComponent(current.slug)}`}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                className="w-full rounded-[10px] border border-line-1"
                style={{ height: "calc(100vh - 220px)", minHeight: 480 }}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink-3">
                <a
                  className="mono inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]"
                  href={`/api/pages/${encodeURIComponent(current.slug)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>Open standalone</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
                </a>
                <span className="mono text-ink-3">Isolated sandbox · no-referrer</span>
              </div>
            </>
          ) : (
            <Panel>
              <EmptyState inline title="No matching pages" hint="Try clearing your search filter." />
            </Panel>
          )}
        </>
      )}
    </PageShell>
  );
}

export default function PagesPage() {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="py-12 text-center text-[13px] text-ink-3">Loading pages…</div>
        </PageShell>
      }
    >
      <UserPages />
    </Suspense>
  );
}
