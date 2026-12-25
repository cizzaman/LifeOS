/**
 * X Likes Pulse module — read-only surface over liked X posts archived in SQLite
 * (moved from Data Driven Body /x-likes/).
 *
 * Reads `${LIFEOS_X_LIKES_DB || ~/.claude/LIFEOS/MEMORY/DATA/x-likes.sqlite}` via bun:sqlite.
 * Holds ZERO private data in the repo; gracefully returns an empty state when no DB exists.
 *
 * Routes:
 *   GET /api/x-likes?q=&theme=&author=&kind=&sort=&limit=&offset=
 *   GET /api/x-likes/status
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const MODULE_NAME = "x-likes";
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_QUERY = 120;
const state = { running: false };

export interface XThemeDef {
  key: string;
  label: string;
  labelEn: string;
  color: string;
  terms: string[];
}

export const X_THEMES: XThemeDef[] = [
  {
    key: "ai-agents",
    label: "AI og agenter",
    labelEn: "AI and agents",
    color: "#2563eb",
    terms: [
      "ai", "agent", "agents", "agentic", "llm", "model", "models", "gpt", "openai", "anthropic",
      "claude", "codex", "cursor", "grok", "prompt", "prompts", "vibe coding", "computer use",
      "automation", "automating", "harness",
    ],
  },
  {
    key: "software",
    label: "Programvare",
    labelEn: "Software",
    color: "#0f766e",
    terms: [
      "code", "coding", "software", "engineer", "engineering", "developer", "dev", "github",
      "repo", "source code", "api", "database", "sqlite", "python", "javascript", "typescript",
      "react", "cli", "terminal", "tmux", "server", "refactor", "architecture", "open source",
    ],
  },
  {
    key: "business",
    label: "Gründer og forretning",
    labelEn: "Startups and business",
    color: "#d97706",
    terms: [
      "startup", "founder", "founders", "build", "shipping", "launch", "business", "revenue",
      "mrr", "saas", "customer", "customers", "distribution", "marketing", "sales", "growth",
      "market", "product", "retention", "funnel", "indie",
    ],
  },
  {
    key: "hardware",
    label: "Maskinvare",
    labelEn: "Hardware",
    color: "#7c3aed",
    terms: [
      "nvidia", "gpu", "gpus", "cuda", "dgx", "spark", "arm", "laptop", "laptops", "apple",
      "compute", "hardware", "chip", "chips", "tsmc", "datacenter", "device", "devices",
      "memory", "cores",
    ],
  },
  {
    key: "design",
    label: "Produkt og design",
    labelEn: "Product and design",
    color: "#db2777",
    terms: [
      "design", "designer", "ux", "ui", "interface", "app", "apps", "extension", "chrome",
      "website", "landing page", "onboarding", "user", "users", "workflow", "workflows",
      "experience", "feature", "features",
    ],
  },
  {
    key: "learning",
    label: "Kunnskap og læring",
    labelEn: "Knowledge and learning",
    color: "#0891b2",
    terms: [
      "learn", "learning", "study", "research", "book", "books", "essay", "writing", "notes",
      "obsidian", "docs", "documentation", "advice", "guide", "mental model", "knowledge",
      "read", "long form", "thinking",
    ],
  },
  {
    key: "career",
    label: "Karriere og arbeid",
    labelEn: "Career and work",
    color: "#64748b",
    terms: [
      "hire", "hiring", "interview", "candidate", "job", "career", "team", "manager",
      "leadership", "senior", "employer", "employee", "profession", "craft", "work", "remote",
      "office",
    ],
  },
  {
    key: "security",
    label: "Sikkerhet",
    labelEn: "Security",
    color: "#dc2626",
    terms: [
      "security", "compromised", "credentials", "malware", "attack", "attacks", "vulnerability",
      "pypi", "supply chain", "auth", "password", "token", "tokens", "risk", "safe", "safety",
    ],
  },
  {
    key: "society",
    label: "Samfunn og politikk",
    labelEn: "Society and politics",
    color: "#059669",
    terms: [
      "tax", "taxes", "government", "state", "policy", "politics", "immigration", "election",
      "society", "country", "singapore", "norway", "norwegian", "london", "housing", "benefits",
      "civilization", "public",
    ],
  },
  {
    key: "health",
    label: "Helse og liv",
    labelEn: "Health and life",
    color: "#65a30d",
    terms: [
      "sleep", "workout", "gym", "health", "diet", "caffeine", "coffee", "testosterone",
      "energy", "meal", "meals", "walk", "walking", "habit", "habits", "life", "lifestyle",
      "productivity",
    ],
  },
  {
    key: "finance",
    label: "Økonomi og krypto",
    labelEn: "Finance and crypto",
    color: "#ca8a04",
    terms: [
      "money", "finance", "financial", "market", "markets", "investment", "investing",
      "bitcoin", "crypto", "eth", "ethereum", "solana", "token", "tokens", "price", "cash",
      "wealth",
    ],
  },
  {
    key: "culture",
    label: "Kultur og humor",
    labelEn: "Culture and humour",
    color: "#ea580c",
    terms: [
      "meme", "memes", "funny", "joke", "culture", "internet", "social", "aliens", "future",
      "weird", "remember", "twitter", "x.com",
    ],
  },
  {
    key: "other",
    label: "Annet",
    labelEn: "Other",
    color: "#475569",
    terms: [],
  },
];

const THEME_BY_KEY = new Map(X_THEMES.map((t) => [t.key, t]));
const THEME_PATTERNS = new Map(
  X_THEMES.map((t) => [
    t.key,
    t.terms.map((term) => ({
      weight: term.includes(" ") ? 2 : 1,
      re: new RegExp(`(?<![a-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9_])`),
    })),
  ]),
);

const SORTS: Record<string, string> = {
  liked: "liked_order ASC",
  newest: "created_at DESC, liked_order ASC",
  oldest: "created_at ASC, liked_order ASC",
  likes: "likes DESC, liked_order ASC",
  bookmarks: "bookmarks DESC, liked_order ASC",
  views: "views DESC, liked_order ASC",
};

const VALID_KINDS = new Set(["text", "media", "quote", "article"]);

export function defaultDbPath(): string {
  if (process.env.LIFEOS_X_LIKES_DB) return resolve(process.env.LIFEOS_X_LIKES_DB);
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(claudeDir, "LIFEOS", "MEMORY", "DATA", "x-likes.sqlite");
}

function secondaryTags(text: string, authorName: string, primaryTheme: string): string[] {
  const blob = `${text}\n${authorName}`.toLowerCase();
  const scored: Array<{ key: string; score: number; idx: number }> = [];
  X_THEMES.forEach((t, idx) => {
    const pats = THEME_PATTERNS.get(t.key) ?? [];
    let score = 0;
    for (const p of pats) {
      if (p.re.test(blob)) score += p.weight;
    }
    if (score > 0) scored.push({ key: t.key, score, idx });
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const out = [primaryTheme];
  for (const s of scored) {
    if (!out.includes(s.key)) out.push(s.key);
    if (out.length >= 3) break;
  }
  return out;
}

export function queryXLikes(params: URLSearchParams, dbPath = defaultDbPath()) {
  if (!existsSync(dbPath)) {
    return {
      available: false,
      summary: {
        posts: 0,
        authors: 0,
        media_posts: 0,
        not_in_archive: 0,
        last_import: null,
        themes: X_THEMES.map((t) => ({ key: t.key, label: t.label, label_en: t.labelEn, color: t.color, posts: 0 })),
        months: [],
        theme_months: [],
        authors_list: [],
      },
      total: 0,
      limit: PAGE_SIZE,
      offset: 0,
      posts: [],
    };
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const q = (params.get("q") ?? "").trim().slice(0, MAX_QUERY);
    const theme = (params.get("theme") ?? "").trim();
    const author = (params.get("author") ?? "").trim().replace(/^@/, "");
    const kind = (params.get("kind") ?? "").trim();
    const sortKey = SORTS[params.get("sort") ?? ""] ? (params.get("sort") as string) : "liked";
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(params.get("limit") ?? String(PAGE_SIZE), 10) || PAGE_SIZE));
    const offset = Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0);

    const totals = db
      .query(
        `SELECT COUNT(*) AS posts,
                COUNT(DISTINCT CASE WHEN author_handle <> '' THEN author_handle END) AS authors,
                SUM(CASE WHEN kind = 'media' THEN 1 ELSE 0 END) AS media_posts,
                SUM(CASE WHEN in_latest = 0 THEN 1 ELSE 0 END) AS not_in_archive
         FROM x_like_posts`,
      )
      .get() as { posts: number; authors: number; media_posts: number; not_in_archive: number };

    const lastImport = db
      .query(
        `SELECT collected_at, imported_at, posts_in_archive, posts_added, posts_total
         FROM x_like_imports ORDER BY id DESC LIMIT 1`,
      )
      .get() as Record<string, unknown> | null;

    const themeRows = db
      .query(`SELECT theme, COUNT(*) AS posts FROM x_like_posts GROUP BY theme`)
      .all() as Array<{ theme: string; posts: number }>;
    const themeCount = new Map(themeRows.map((r) => [r.theme, Number(r.posts)]));
    const themes = X_THEMES.map((t) => ({
      key: t.key,
      label: t.label,
      label_en: t.labelEn,
      color: t.color,
      posts: themeCount.get(t.key) ?? 0,
    }));

    const monthRows = db
      .query(
        `SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS posts
         FROM x_like_posts
         WHERE created_at IS NOT NULL AND length(created_at) >= 7
         GROUP BY month ORDER BY month ASC`,
      )
      .all() as Array<{ month: string; posts: number }>;

    const themeMonthRows = db
      .query(
        `SELECT substr(created_at, 1, 7) AS month, theme, COUNT(*) AS posts
         FROM x_like_posts
         WHERE created_at IS NOT NULL AND length(created_at) >= 7
         GROUP BY month, theme ORDER BY month ASC`,
      )
      .all() as Array<{ month: string; theme: string; posts: number }>;

    const topAuthors = db
      .query(
        `SELECT author_handle AS handle, MAX(author_name) AS name, COUNT(*) AS posts
         FROM x_like_posts
         WHERE author_handle <> ''
         GROUP BY author_handle
         ORDER BY posts DESC, author_handle ASC
         LIMIT 120`,
      )
      .all() as Array<{ handle: string; name: string; posts: number }>;

    const where: string[] = [];
    const bind: unknown[] = [];

    if (theme && THEME_BY_KEY.has(theme)) {
      where.push("theme = ?");
      bind.push(theme);
    }
    if (author) {
      where.push("lower(author_handle) = lower(?)");
      bind.push(author);
    }
    if (kind && VALID_KINDS.has(kind)) {
      where.push("kind = ?");
      bind.push(kind);
    }
    if (q) {
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
      for (const term of terms) {
        const escaped = term.replace(/[\\%_]/g, "\\$&");
        where.push(
          "(lower(text) LIKE ? ESCAPE '\\' OR lower(author_handle) LIKE ? ESCAPE '\\' OR lower(author_name) LIKE ? ESCAPE '\\' OR lower(article_title) LIKE ? ESCAPE '\\')",
        );
        const like = `%${escaped}%`;
        bind.push(like, like, like, like);
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const totalRow = db
      .query(`SELECT COUNT(*) AS n FROM x_like_posts ${whereSql}`)
      .get(...(bind as any[])) as { n: number };

    const rows = db
      .query(
        `SELECT id, liked_order, url, author_handle, author_name, created_at, text, kind, theme,
                article_title, quoted_url, likes, reposts, replies, bookmarks, views, in_latest
         FROM x_like_posts ${whereSql}
         ORDER BY in_latest DESC, ${SORTS[sortKey]}
         LIMIT ? OFFSET ?`,
      )
      .all(...(bind as any[]), limit, offset) as Array<Record<string, any>>;

    const ids = rows.map((r) => String(r.id));
    const mediaByPost = new Map<string, Array<Record<string, unknown>>>();
    const linksByPost = new Map<string, Array<Record<string, unknown>>>();
    if (ids.length) {
      const placeholders = ids.map(() => "?").join(",");
      for (const m of db
        .query(
          `SELECT post_id, kind, url, poster, alt FROM x_like_media WHERE post_id IN (${placeholders}) ORDER BY position ASC`,
        )
        .all(...ids) as Array<Record<string, unknown>>) {
        const pid = String(m.post_id);
        if (!mediaByPost.has(pid)) mediaByPost.set(pid, []);
        mediaByPost.get(pid)!.push({ kind: m.kind, url: m.url, poster: m.poster, alt: m.alt });
      }
      for (const l of db
        .query(
          `SELECT post_id, url, label FROM x_like_links WHERE post_id IN (${placeholders}) ORDER BY position ASC`,
        )
        .all(...ids) as Array<Record<string, unknown>>) {
        const pid = String(l.post_id);
        if (!linksByPost.has(pid)) linksByPost.set(pid, []);
        linksByPost.get(pid)!.push({ url: l.url, label: l.label });
      }
    }

    const posts = rows.map((r) => {
      const pid = String(r.id);
      const tKey = THEME_BY_KEY.has(String(r.theme)) ? String(r.theme) : "other";
      return {
        id: pid,
        liked_order: Number(r.liked_order ?? 0),
        url: String(r.url ?? ""),
        author_handle: String(r.author_handle ?? ""),
        author_name: String(r.author_name ?? ""),
        created_at: r.created_at ? String(r.created_at) : null,
        text: String(r.text ?? ""),
        kind: String(r.kind ?? "text"),
        theme: tKey,
        tags: secondaryTags(String(r.text ?? ""), String(r.author_name ?? ""), tKey),
        article_title: String(r.article_title ?? ""),
        quoted_url: String(r.quoted_url ?? ""),
        likes: Number(r.likes ?? 0),
        reposts: Number(r.reposts ?? 0),
        replies: Number(r.replies ?? 0),
        bookmarks: Number(r.bookmarks ?? 0),
        views: Number(r.views ?? 0),
        in_latest: Boolean(r.in_latest),
        media: mediaByPost.get(pid) ?? [],
        links: linksByPost.get(pid) ?? [],
      };
    });

    return {
      available: true,
      summary: {
        posts: Number(totals?.posts ?? 0),
        authors: Number(totals?.authors ?? 0),
        media_posts: Number(totals?.media_posts ?? 0),
        not_in_archive: Number(totals?.not_in_archive ?? 0),
        last_import: lastImport,
        themes,
        months: monthRows.map((m) => ({ month: m.month, posts: Number(m.posts) })),
        theme_months: themeMonthRows.map((m) => ({ month: m.month, theme: m.theme, posts: Number(m.posts) })),
        authors_list: topAuthors.map((a) => ({ handle: a.handle, name: a.name, posts: Number(a.posts) })),
      },
      total: Number(totalRow?.n ?? 0),
      limit,
      offset,
      posts,
    };
  } finally {
    db.close();
  }
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  const path = defaultDbPath();
  if (!existsSync(path)) return { status: state.running ? "healthy" : "stopped", details: { posts: 0 } };
  try {
    const db = new Database(path, { readonly: true });
    try {
      const row = db.query("SELECT COUNT(*) AS n FROM x_like_posts").get() as { n: number };
      return { status: state.running ? "healthy" : "stopped", details: { posts: Number(row?.n ?? 0) } };
    } finally {
      db.close();
    }
  } catch {
    return { status: "degraded", details: { posts: 0 } };
  }
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/x-likes/, "") || "/";
  if (sub === "/" || sub === "/list") {
    const url = new URL(req.url);
    return Response.json(queryXLikes(url.searchParams), { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/status" || sub === "/health") {
    return Response.json(health());
  }
  return null;
}
