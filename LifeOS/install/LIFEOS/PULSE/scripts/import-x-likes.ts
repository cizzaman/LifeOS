#!/usr/bin/env bun
/**
 * Import an X likes snapshot (`likes-raw.json` from x-likes-explorer) into
 * `~/.claude/LIFEOS/MEMORY/DATA/x-likes.sqlite`.
 *
 * Usage:
 *   bun run scripts/import-x-likes.ts /path/to/likes-raw.json
 */

import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { defaultDbPath, X_THEMES } from "../modules/x-likes";

const IMAGE_HOSTS = new Set(["pbs.twimg.com"]);
const VIDEO_HOSTS = new Set(["video.twimg.com"]);
const POST_ID_RE = /^[0-9]{1,25}$/;
const HANDLE_RE = /^@?[A-Za-z0-9_]{1,30}$/;

const THEME_PATTERNS = X_THEMES.map((t) => ({
  key: t.key,
  pats: t.terms.map((term) => ({
    weight: term.includes(" ") ? 2 : 1,
    re: new RegExp(`(?<![a-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9_])`),
  })),
}));

function httpsOn(raw: unknown, hosts: Set<string>): string {
  try {
    const u = new URL(String(raw ?? "").trim());
    return u.protocol === "https:" && hosts.has(u.hostname) ? u.toString() : "";
  } catch {
    return "";
  }
}

function webLink(raw: unknown): string {
  try {
    const str = String(raw ?? "").trim();
    if (str.length > 2000) return "";
    const u = new URL(str);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname ? str : "";
  } catch {
    return "";
  }
}

function themeFor(post: Record<string, any>): string {
  const links = Array.isArray(post.external_links)
    ? post.external_links.map((l: any) => String(l?.text ?? "")).join(" ")
    : "";
  const blob = `${post.text ?? ""}\n${post.author_name ?? ""}\n${links}`.toLowerCase();
  let bestKey = "other";
  let bestScore = 0;
  for (const t of THEME_PATTERNS) {
    let score = 0;
    for (const p of t.pats) {
      if (p.re.test(blob)) score += p.weight;
    }
    if (score > bestScore) {
      bestScore = score;
      bestKey = t.key;
    }
  }
  return bestKey;
}

function kindFor(post: Record<string, any>): string {
  if (post.article) return "article";
  if (Array.isArray(post.media) && post.media.length) return "media";
  if (Array.isArray(post.quoted_status_urls) && post.quoted_status_urls.length) return "quote";
  return "text";
}

function ensureSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS x_like_posts (
      id TEXT PRIMARY KEY,
      liked_order INTEGER NOT NULL,
      url TEXT NOT NULL,
      author_handle TEXT NOT NULL DEFAULT '',
      author_name TEXT NOT NULL DEFAULT '',
      created_at TEXT,
      text TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'text',
      theme TEXT NOT NULL DEFAULT 'other',
      article_title TEXT NOT NULL DEFAULT '',
      quoted_url TEXT NOT NULL DEFAULT '',
      likes INTEGER NOT NULL DEFAULT 0,
      reposts INTEGER NOT NULL DEFAULT 0,
      replies INTEGER NOT NULL DEFAULT 0,
      bookmarks INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      in_latest INTEGER NOT NULL DEFAULT 1,
      raw_json TEXT NOT NULL DEFAULT '{}',
      imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS x_like_media (
      post_id TEXT NOT NULL REFERENCES x_like_posts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      kind TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      poster TEXT NOT NULL DEFAULT '',
      alt TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (post_id, position)
    );
    CREATE TABLE IF NOT EXISTS x_like_links (
      post_id TEXT NOT NULL REFERENCES x_like_posts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      url TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (post_id, position)
    );
    CREATE TABLE IF NOT EXISTS x_like_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collected_at TEXT NOT NULL,
      imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      posts_in_archive INTEGER NOT NULL,
      posts_added INTEGER NOT NULL,
      posts_total INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_x_like_posts_theme ON x_like_posts(theme, liked_order);
    CREATE INDEX IF NOT EXISTS idx_x_like_posts_author ON x_like_posts(author_handle, liked_order);
    CREATE INDEX IF NOT EXISTS idx_x_like_media_post ON x_like_media(post_id, position);
    CREATE INDEX IF NOT EXISTS idx_x_like_links_post ON x_like_links(post_id, position);
  `);
}

if (import.meta.main) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error("Usage: bun run scripts/import-x-likes.ts <likes-raw.json> [dbPath]");
    process.exit(1);
  }
  const dbPath = process.argv[3] || defaultDbPath();
  const doc = JSON.parse(readFileSync(inputPath, "utf8")) as { collected_at?: string; posts?: any[] };
  if (!doc || !Array.isArray(doc.posts) || !doc.posts.length || !doc.collected_at) {
    console.error("Invalid archive: expected collected_at and non-empty posts[]");
    process.exit(1);
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  ensureSchema(db);

  const tx = db.transaction(() => {
    const existing = new Set(
      (db.query("SELECT id FROM x_like_posts").all() as Array<{ id: string }>).map((r) => r.id),
    );
    db.exec("UPDATE x_like_posts SET in_latest = 0");
    const upsert = db.prepare(`
      INSERT INTO x_like_posts (
        id, liked_order, url, author_handle, author_name, created_at, text, kind, theme,
        article_title, quoted_url, likes, reposts, replies, bookmarks, views, raw_json, in_latest, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        liked_order=excluded.liked_order, url=excluded.url, author_handle=excluded.author_handle,
        author_name=excluded.author_name, created_at=excluded.created_at, text=excluded.text,
        kind=excluded.kind, theme=excluded.theme, article_title=excluded.article_title,
        quoted_url=excluded.quoted_url, likes=excluded.likes, reposts=excluded.reposts,
        replies=excluded.replies, bookmarks=excluded.bookmarks, views=excluded.views,
        raw_json=excluded.raw_json, in_latest=1, imported_at=CURRENT_TIMESTAMP
    `);
    const delMedia = db.prepare("DELETE FROM x_like_media WHERE post_id = ?");
    const insMedia = db.prepare("INSERT INTO x_like_media (post_id, position, kind, url, poster, alt) VALUES (?, ?, ?, ?, ?, ?)");
    const delLinks = db.prepare("DELETE FROM x_like_links WHERE post_id = ?");
    const insLink = db.prepare("INSERT INTO x_like_links (post_id, position, url, label) VALUES (?, ?, ?, ?)");

    let added = 0;
    let updated = 0;
    let order = 0;
    for (const post of doc.posts) {
      order += 1;
      const id = String(post?.id ?? "");
      if (!POST_ID_RE.test(id)) continue;
      const rawHandle = String(post?.author_handle ?? "");
      const handle = HANDLE_RE.test(rawHandle) ? rawHandle.replace(/^@/, "") : "";
      const url = `https://x.com/${handle || "i"}/status/${id}`;
      const quoted = Array.isArray(post?.quoted_status_urls)
        ? post.quoted_status_urls.map((u: any) => httpsOn(u, new Set(["x.com", "twitter.com"]))).find(Boolean) ?? ""
        : "";
      upsert.run(
        id,
        order,
        url,
        handle,
        String(post?.author_name ?? "").slice(0, 200),
        post?.created_at ? String(post.created_at).slice(0, 30) : null,
        String(post?.text ?? ""),
        kindFor(post),
        themeFor(post),
        String(post?.article?.title ?? "").slice(0, 500),
        quoted,
        Math.max(0, Number(post?.likes) || 0),
        Math.max(0, Number(post?.reposts) || 0),
        Math.max(0, Number(post?.replies) || 0),
        Math.max(0, Number(post?.bookmarks) || 0),
        Math.max(0, Number(post?.views) || 0),
        JSON.stringify(post),
      );
      if (existing.has(id)) updated += 1;
      else added += 1;

      delMedia.run(id);
      if (Array.isArray(post?.media)) {
        let pos = 0;
        for (const m of post.media) {
          if (!m || typeof m !== "object") continue;
          const alt = String(m.alt ?? "").slice(0, 2000);
          if (m.kind === "video" || m.video_url || m.poster) {
            const poster = httpsOn(m.poster, IMAGE_HOSTS);
            const video = httpsOn(m.video_url, VIDEO_HOSTS);
            if (poster || video) insMedia.run(id, pos++, "video", video, poster, alt);
          } else {
            const src = httpsOn(m.src, IMAGE_HOSTS);
            if (src) insMedia.run(id, pos++, "image", src, "", alt);
          }
        }
      }

      delLinks.run(id);
      if (Array.isArray(post?.external_links)) {
        let pos = 0;
        for (const l of post.external_links) {
          const link = webLink(l?.url);
          if (link) insLink.run(id, pos++, link, String(l?.text ?? "").slice(0, 300));
        }
      }
    }

    const total = (db.query("SELECT COUNT(*) AS n FROM x_like_posts").get() as { n: number }).n;
    db.prepare(
      "INSERT INTO x_like_imports (collected_at, posts_in_archive, posts_added, posts_total) VALUES (?, ?, ?, ?)",
    ).run(String(doc.collected_at), doc.posts.length, added, total);
    return { added, updated, total };
  });

  const res = tx();
  db.close();
  console.log(`Imported X likes into ${dbPath}: added=${res.added} updated=${res.updated} total=${res.total}`);
}
