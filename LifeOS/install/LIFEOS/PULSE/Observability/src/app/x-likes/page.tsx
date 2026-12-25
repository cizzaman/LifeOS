"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import type { ExportColumn } from "@/lib/export";
import { useTheme, cssVar } from "@/lib/theme";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  TabBar,
  Pill,
  Marker,
  EmptyState,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface ThemeSummary {
  key: string;
  label: string;
  label_en: string;
  color: string;
  posts: number;
}

interface XMedia {
  kind: string;
  url: string;
  poster: string;
  alt: string;
}

interface XLink {
  url: string;
  label: string;
}

interface XPost {
  id: string;
  liked_order: number;
  url: string;
  author_handle: string;
  author_name: string;
  created_at: string | null;
  text: string;
  kind: string;
  theme: string;
  tags: string[];
  article_title: string;
  quoted_url: string;
  likes: number;
  reposts: number;
  replies: number;
  bookmarks: number;
  views: number;
  in_latest: boolean;
  media: XMedia[];
  links: XLink[];
}

interface XLikesPayload {
  available: boolean;
  summary: {
    posts: number;
    authors: number;
    media_posts: number;
    not_in_archive: number;
    last_import: { collected_at?: string; imported_at?: string } | null;
    themes: ThemeSummary[];
    months: Array<{ month: string; posts: number }>;
    theme_months: Array<{ month: string; theme: string; posts: number }>;
    authors_list: Array<{ handle: string; name: string; posts: number }>;
  };
  total: number;
  limit: number;
  offset: number;
  posts: XPost[];
}

const KINDS = [
  { value: "", label: "All types" },
  { value: "text", label: "Text" },
  { value: "media", label: "Image / video" },
  { value: "quote", label: "Quote" },
  { value: "article", label: "Article" },
];

const SORTS = [
  { value: "liked", label: "Latest liked" },
  { value: "newest", label: "Newest post" },
  { value: "oldest", label: "Oldest post" },
  { value: "likes", label: "Most likes" },
  { value: "bookmarks", label: "Most bookmarks" },
  { value: "views", label: "Most views" },
];

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Archive database",
    body: "Reads liked X posts from ~/.claude/LIFEOS/MEMORY/DATA/x-likes.sqlite via bun:sqlite (read-only). Update with PULSE/scripts/import-x-likes.ts.",
    mono: "GET /api/x-likes?q=&theme=&author=&kind=&sort=&limit=50&offset=0",
  },
  {
    heading: "Safety",
    body: "All post text is treated strictly as untrusted data and rendered escaped in full. Media URLs are restricted to pbs.twimg.com and video.twimg.com.",
  },
];

function compact(n: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n || 0);
}

function shortDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" });
}

export default function XLikesPage() {
  const themeMode = useTheme();
  const [view, setView] = useState<"overview" | "original" | "table">("overview");
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [theme, setTheme] = useState("");
  const [author, setAuthor] = useState("");
  const [kind, setKind] = useState("");
  const [sort, setSort] = useState("liked");
  const [data, setData] = useState<XLikesPayload | null>(null);
  const [posts, setPosts] = useState<XPost[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<XPost | null>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("lifeos-xlikes-view");
      if (saved === "original" || saved === "table") setView(saved);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);

  const fetchPage = useCallback(
    async (offset: number, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ limit: "50", offset: String(offset), sort });
        if (debouncedQ) params.set("q", debouncedQ);
        if (theme) params.set("theme", theme);
        if (author) params.set("author", author);
        if (kind) params.set("kind", kind);
        const res = await fetch(`/api/x-likes?${params.toString()}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = (await res.json()) as XLikesPayload;
        setData(json);
        setPosts((prev) => (append ? [...prev, ...json.posts] : json.posts));
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [debouncedQ, theme, author, kind, sort],
  );

  useEffect(() => {
    fetchPage(0, false);
  }, [fetchPage]);

  const activeThemes = useMemo(
    () => (data?.summary.themes ?? []).filter((t) => t.posts > 0),
    [data],
  );
  const themeMap = useMemo(
    () => new Map((data?.summary.themes ?? []).map((t) => [t.key, t])),
    [data],
  );

  const monthChartData = useMemo(() => {
    if (!data) return [];
    const byMonth = new Map<string, Record<string, string | number>>();
    for (const row of data.summary.theme_months) {
      if (!byMonth.has(row.month)) byMonth.set(row.month, { month: row.month });
      byMonth.get(row.month)![row.theme] = row.posts;
    }
    return [...byMonth.values()].slice(-24);
  }, [data]);

  const palette = useMemo(
    () => ({
      ink: cssVar("--ink", "currentColor"),
      muted: cssVar("--muted", "currentColor"),
      border: cssVar("--border", "currentColor"),
      surface: cssVar("--surface", "transparent"),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [themeMode],
  );

  const setViewChoice = (next: "overview" | "original" | "table") => {
    setView(next);
    try {
      localStorage.setItem("lifeos-xlikes-view", next);
    } catch {
      /* ignore */
    }
  };

  const toggleTheme = (key: string) => setTheme((prev) => (prev === key ? "" : key));

  const tableColumns = useMemo<DataTableColumn<XPost>[]>(
    () => [
      {
        id: "author",
        label: "Author",
        sortType: "text",
        sortValue: (row) => row.author_handle || row.author_name,
        exportValue: (row) => `@${row.author_handle}`,
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink-1 break-words">
              {row.author_name || `@${row.author_handle}`}
            </div>
            {row.author_handle && (
              <div className="mono text-[12px] text-ink-3 break-all">@{row.author_handle}</div>
            )}
          </div>
        ),
      },
      {
        id: "theme",
        label: "Theme",
        sortType: "text",
        sortValue: (row) => themeMap.get(row.theme)?.label_en || themeMap.get(row.theme)?.label || row.theme,
        exportValue: (row) => themeMap.get(row.theme)?.label_en || themeMap.get(row.theme)?.label || row.theme,
        render: (row) => {
          const info = themeMap.get(row.theme);
          return <Pill>{info?.label_en || info?.label || row.theme || "—"}</Pill>;
        },
      },
      {
        id: "text",
        label: "Post",
        sortType: "text",
        sortValue: (row) => row.article_title || row.text,
        exportValue: (row) => row.text,
        render: (row) => (
          <div className="min-w-[220px] max-w-xl text-[13px] text-ink-1 leading-relaxed break-words">
            {row.article_title && <div className="font-medium mb-0.5">{row.article_title}</div>}
            <span>{row.text.length > 220 ? `${row.text.slice(0, 220)}…` : row.text}</span>
          </div>
        ),
      },
      {
        id: "likes",
        label: "Likes",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.likes,
        exportValue: (row) => row.likes,
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{compact(row.likes)}</span>,
      },
      {
        id: "bookmarks",
        label: "Bookmarks",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.bookmarks,
        exportValue: (row) => row.bookmarks,
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{compact(row.bookmarks)}</span>,
      },
      {
        id: "created_at",
        label: "Date",
        align: "right",
        sortType: "date",
        sortValue: (row) => row.created_at,
        exportValue: (row) => row.created_at ?? "",
        render: (row) => <span className="mono text-[12px] text-ink-3">{shortDate(row.created_at) || "—"}</span>,
      },
    ],
    [themeMap],
  );

  const exportColumns = useMemo<ExportColumn<XPost>[]>(
    () => [
      { key: "created_at", label: "Date", get: (r) => r.created_at ?? "" },
      { key: "author_handle", label: "Author Handle", get: (r) => `@${r.author_handle}` },
      { key: "author_name", label: "Author Name" },
      { key: "theme", label: "Theme", get: (r) => themeMap.get(r.theme)?.label_en || themeMap.get(r.theme)?.label || r.theme },
      { key: "kind", label: "Type" },
      { key: "likes", label: "Likes" },
      { key: "bookmarks", label: "Bookmarks" },
      { key: "views", label: "Views" },
      { key: "url", label: "URL" },
      { key: "text", label: "Text" },
    ],
    [themeMap],
  );

  return (
    <PageShell>
      <PageHeader
        art="xlikes"
        title="X Likes"
        subtitle={
          data?.summary.posts
            ? `${data.summary.posts.toLocaleString("en")} liked posts across ${data.summary.authors.toLocaleString("en")} accounts.`
            : "Archived liked posts from X, organized by theme and searchable offline."
        }
        help="Browse and filter your archived X likes by topic, author, media type, or keyword. Click any theme bar to filter."
        techTitle="X Likes — Local SQLite Archive"
        techEyebrow="Knowledge Archive"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <TabBar
              tabs={[
                { id: "overview", label: "Overview" },
                { id: "original", label: "Original" },
                { id: "table", label: "Table" },
              ]}
              active={view}
              onChange={setViewChoice}
            />
            <ExportMenu
              filename="lifeos-x-likes"
              title="X Likes Archive"
              filters={{ q: debouncedQ, theme, author, kind, sort }}
              columns={exportColumns}
              rows={posts}
              label="Export"
            />
          </div>
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to load X Likes: {error}
            </p>
            <ReportIssueLink fromPath="/x-likes" errorTitle={`X Likes load failed: ${error}`} />
          </div>
        </Panel>
      )}

      {data && !data.available && (
        <EmptyState
          title="No X Likes archive found"
          hint="Import likes-raw.json with: bun run ~/.claude/LIFEOS/PULSE/scripts/import-x-likes.ts /path/to/likes-raw.json"
        />
      )}

      {data && data.available && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatTile label="Posts" value={data.summary.posts} dim="blue" />
            <StatTile label="Accounts" value={data.summary.authors} />
            <StatTile label="With media" value={data.summary.media_posts} dim="ok" />
            <StatTile
              label="Last collected"
              value={
                data.summary.last_import?.collected_at
                  ? shortDate(String(data.summary.last_import.collected_at))
                  : "—"
              }
            />
          </div>

          {view === "overview" && (
            <div className="flex flex-col gap-5">
              {monthChartData.length > 0 && (
                <Panel>
                  <PanelHeader title="Published per month" meta="Last 24 active months" />
                  <div className="w-full h-[240px]">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={monthChartData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="2 4" stroke={palette.border} vertical={false} />
                        <XAxis
                          dataKey="month"
                          tick={{ fill: palette.muted, fontSize: 12 }}
                          axisLine={{ stroke: palette.border }}
                          tickLine={false}
                        />
                        <YAxis
                          tick={{ fill: palette.muted, fontSize: 12 }}
                          axisLine={false}
                          tickLine={false}
                          width={40}
                        />
                        <Tooltip
                          contentStyle={{
                            background: palette.surface,
                            border: `1px solid ${palette.border}`,
                            borderRadius: 10,
                            fontSize: 12,
                            color: palette.ink,
                            boxShadow: "none",
                          }}
                        />
                        {activeThemes.map((t) => (
                          <Bar
                            key={t.key}
                            dataKey={t.key}
                            name={t.label}
                            stackId="a"
                            fill={t.color}
                            fillOpacity={!theme || theme === t.key ? 0.9 : 0.2}
                          />
                        ))}
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </Panel>
              )}

              {activeThemes.length > 0 && (
                <Panel>
                  <PanelHeader
                    title="Themes"
                    meta={theme ? `Filtered: ${themeMap.get(theme)?.label ?? theme}` : "Click a bar to filter"}
                    actions={
                      theme ? (
                        <button
                          type="button"
                          onClick={() => setTheme("")}
                          className="mono text-[12px] px-2.5 py-1 rounded-[8px] border border-line-2 text-ink-2 hover:text-ink-1 cursor-pointer"
                        >
                          Clear theme
                        </button>
                      ) : undefined
                    }
                  />
                  <div className="w-full" style={{ height: Math.max(220, activeThemes.length * 28 + 24) }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={activeThemes}
                        layout="vertical"
                        margin={{ top: 4, right: 24, left: 16, bottom: 4 }}
                      >
                        <CartesianGrid strokeDasharray="2 4" stroke={palette.border} horizontal={false} />
                        <XAxis
                          type="number"
                          tick={{ fill: palette.muted, fontSize: 12 }}
                          axisLine={{ stroke: palette.border }}
                          tickLine={false}
                        />
                        <YAxis
                          type="category"
                          dataKey="label"
                          width={160}
                          tick={{ fill: palette.ink, fontSize: 12 }}
                          axisLine={false}
                          tickLine={false}
                        />
                        <Tooltip
                          contentStyle={{
                            background: palette.surface,
                            border: `1px solid ${palette.border}`,
                            borderRadius: 10,
                            fontSize: 12,
                            color: palette.ink,
                            boxShadow: "none",
                          }}
                        />
                        <Bar
                          dataKey="posts"
                          name="Posts"
                          radius={[0, 4, 4, 0]}
                          cursor="pointer"
                          onClick={(entry: any) => {
                            if (entry?.key) toggleTheme(String(entry.key));
                          }}
                        >
                          {activeThemes.map((entry) => (
                            <Cell
                              key={entry.key}
                              fill={entry.color}
                              fillOpacity={!theme || theme === entry.key ? 0.9 : 0.25}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </Panel>
              )}
            </div>
          )}

          <div className={view === "original" ? "grid grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)] gap-5 items-start" : ""}>
            {view === "original" && (
              <Panel>
                <PanelHeader title="Topics" meta={`${activeThemes.length}`} />
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={() => setTheme("")}
                    className={`flex items-center justify-between px-2.5 py-1.5 rounded-[8px] text-[13px] cursor-pointer text-left ${
                      !theme
                        ? "border border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border border-transparent text-ink-2 hover:text-ink-1"
                    }`}
                  >
                    <span>All topics</span>
                    <span className="mono text-[12px] text-ink-3">{data.summary.posts}</span>
                  </button>
                  {activeThemes.map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => toggleTheme(t.key)}
                      className={`flex items-center justify-between px-2.5 py-1.5 rounded-[8px] text-[13px] cursor-pointer text-left ${
                        theme === t.key
                          ? "border border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                          : "border border-transparent text-ink-2 hover:text-ink-1"
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className="inline-block w-[7px] h-[7px] shrink-0"
                          style={{ background: t.color }}
                          aria-hidden
                        />
                        <span>{t.label}</span>
                      </span>
                      <span className="mono text-[12px] text-ink-3">{t.posts}</span>
                    </button>
                  ))}
                </div>
              </Panel>
            )}

            <Panel>
              <PanelHeader
                title="Posts"
                meta={`Showing ${posts.length} of ${data.total.toLocaleString("en")}`}
              />

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 mb-4 print-hidden">
                <input
                  type="search"
                  data-page-search=""
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Search posts or authors…"
                  aria-label="Search posts"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                />
                <select
                  value={theme}
                  onChange={(e) => setTheme(e.target.value)}
                  aria-label="Theme"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  <option value="">All themes</option>
                  {activeThemes.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.label_en || t.label} ({t.posts})
                    </option>
                  ))}
                </select>
                <select
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  aria-label="Account"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  <option value="">All accounts</option>
                  {data.summary.authors_list.map((a) => (
                    <option key={a.handle} value={a.handle}>
                      @{a.handle} ({a.posts})
                    </option>
                  ))}
                </select>
                <select
                  value={kind}
                  onChange={(e) => setKind(e.target.value)}
                  aria-label="Type"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  {KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value)}
                  aria-label="Sort"
                  className="px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  {SORTS.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </div>

              {view === "table" ? (
                <DataTable
                  columns={tableColumns}
                  rows={posts}
                  rowKey={(row) => row.id}
                  getRowLabel={(row) => `@${row.author_handle}: ${row.article_title || row.text.slice(0, 60)}`}
                  onRowClick={(row) => setSelected(row)}
                  exportFilename="lifeos-x-likes"
                  emptyLabel="No matching posts."
                  ariaLabel="Archived X Likes table"
                />
              ) : (
                <>
                  {!posts.length && !loading && (
                    <EmptyState title="No matching posts" hint="Try widening the search or clearing filters." />
                  )}

                  <div className="divide-y divide-line-1">
                    {posts.map((post) => {
                      const t = themeMap.get(post.theme);
                      return (
                        <article key={post.id} className="py-3.5 flex flex-col gap-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-[13px]">
                              <span
                                className="inline-block w-[7px] h-[7px] shrink-0"
                                style={{ background: post.in_latest ? t?.color ?? "var(--muted)" : "var(--muted-2)" }}
                                aria-hidden
                              />
                              <span className="font-medium text-ink-1">
                                {post.author_name || `@${post.author_handle}`}
                              </span>
                              {post.author_handle && (
                                <span className="mono text-[12px] text-ink-3">@{post.author_handle}</span>
                              )}
                              {post.created_at && (
                                <span className="mono text-[12px] text-ink-3">{shortDate(post.created_at)}</span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {post.tags.map((tagKey) => {
                                const tagInfo = themeMap.get(tagKey);
                                return (
                                  <span
                                    key={tagKey}
                                    className="mono text-[12px] px-2 py-0.5 rounded-[10px] border border-line-1 text-ink-2 inline-flex items-center gap-1.5"
                                  >
                                    <span
                                      className="inline-block w-[6px] h-[6px]"
                                      style={{ background: tagInfo?.color ?? "var(--muted)" }}
                                      aria-hidden
                                    />
                                    {tagInfo?.label_en || tagInfo?.label || tagKey}
                                  </span>
                                );
                              })}
                            </div>
                          </div>

                          {post.article_title && (
                            <div className="text-[14px] font-medium text-ink-1">{post.article_title}</div>
                          )}

                          <p className="text-[14px] text-ink-1 leading-relaxed whitespace-pre-wrap break-words">
                            {post.text}
                          </p>

                          {view === "original" && post.media.length > 0 && (
                            <div className="flex flex-wrap gap-2 pt-1">
                              {post.media.map((m, idx) => {
                                const imgSrc = m.kind === "video" ? m.poster : m.url;
                                return imgSrc ? (
                                  <img
                                    key={idx}
                                    src={imgSrc}
                                    alt={m.alt || "Post media"}
                                    loading="lazy"
                                    className="max-h-48 rounded-[10px] border border-line-1 object-cover"
                                  />
                                ) : null;
                              })}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <div className="mono text-[12px] text-ink-3 flex flex-wrap gap-3">
                              {post.likes > 0 && <span>{compact(post.likes)} likes</span>}
                              {post.bookmarks > 0 && <span>{compact(post.bookmarks)} bookmarks</span>}
                              {post.views > 0 && <span>{compact(post.views)} views</span>}
                              {post.media.length > 0 && <span>{post.media.length} media</span>}
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setSelected(post)}
                                className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
                              >
                                Details
                              </button>
                              <a
                                href={post.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] inline-flex items-center gap-1"
                              >
                                Open X <ExternalLink className="w-3 h-3" />
                              </a>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </>
              )}

              {posts.length < data.total && (
                <div className="pt-4">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => fetchPage(posts.length, true)}
                    className="mono text-[12px] px-4 py-2 rounded-[8px] border border-line-2 text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                  >
                    {loading ? "Loading..." : `Show more (${posts.length} / ${data.total})`}
                  </button>
                </div>
              )}
            </Panel>
          </div>
        </>
      )}

      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          role="dialog"
          aria-modal="true"
          onClick={() => setSelected(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-[10px] border border-line-2 p-6 flex flex-col gap-4"
            style={{ background: "var(--surface)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 pb-3 border-b border-line-1">
              <div>
                <h2 className="text-[17px] font-medium text-ink-1">
                  {selected.author_name || `@${selected.author_handle}`}
                </h2>
                <div className="mono text-[12px] text-ink-3 mt-0.5">
                  @{selected.author_handle}
                  {selected.created_at ? ` · ${shortDate(selected.created_at)}` : ""}
                </div>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setSelected(null)}
                className="p-1.5 rounded-[8px] border border-line-2 text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {selected.article_title && (
              <div className="text-[15px] font-medium text-ink-1">{selected.article_title}</div>
            )}

            <p className="text-[14px] text-ink-1 leading-relaxed whitespace-pre-wrap break-words">
              {selected.text}
            </p>

            {selected.media.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {selected.media.map((m, idx) => {
                  const src = m.kind === "video" ? m.poster : m.url;
                  return src ? (
                    <img
                      key={idx}
                      src={src}
                      alt={m.alt || "Media"}
                      className="w-full rounded-[8px] border border-line-1 object-cover"
                    />
                  ) : null;
                })}
              </div>
            )}

            {selected.links.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">Links</div>
                {selected.links.map((l, idx) => (
                  <a
                    key={idx}
                    href={l.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[13px] underline text-ink-1 break-all"
                  >
                    {l.label || l.url}
                  </a>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-line-1">
              <div className="flex flex-wrap gap-2">
                <Pill>{compact(selected.likes)} likes</Pill>
                <Pill>{compact(selected.reposts)} reposts</Pill>
                <Pill>{compact(selected.bookmarks)} bookmarks</Pill>
                <Pill>{compact(selected.views)} views</Pill>
              </div>
              <a
                href={selected.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mono text-[12px] px-3 py-1.5 rounded-[8px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1 inline-flex items-center gap-1.5"
              >
                Open on X <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        </div>
      )}
    </PageShell>
  );
}
