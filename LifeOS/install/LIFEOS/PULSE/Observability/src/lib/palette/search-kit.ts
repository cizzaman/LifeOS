/**
 * Shared search & highlighting primitives for CommandPalette v2 and inline
 * search (F-059, F-061 - F-065, F-108).
 *
 * Pure, DOM-free module so every normalizer, highlighter, URL guard, LRU cache,
 * and ranking tie-breaker is deterministically unit-tested.
 */

import {
  findManifestEntry,
  normalizeRoutePath,
} from "../nav-manifest";

export const AREA_BONUS = 25;
export const DEFAULT_LRU_CAPACITY = 60;

export type PaletteLocationTab =
  | "all"
  | "pages"
  | "telos"
  | "projects"
  | "work"
  | "wiki"
  | "memory"
  | "wishes"
  | "dashboards"
  | "system"
  | "actions";

export type RemoteGroupId = Exclude<PaletteLocationTab, "all" | "actions">;
export type SearchCutReason = "budget" | "limit" | null;

export interface HighlightPart {
  text: string;
  match: boolean;
}

export interface RemoteSearchHit {
  id: string;
  title: string;
  subtitle?: string;
  excerpt?: string;
  href: string;
  group: RemoteGroupId;
  badge?: string;
  score: number;
  updatedAt?: string;
}

export interface RemoteSearchGroupSummary {
  id: RemoteGroupId;
  label: string;
  count: number;
  more: boolean;
  bestScore: number;
  items: RemoteSearchHit[];
}

export interface NormalizedSearchResponse {
  query: string;
  area: string | null;
  scope: RemoteGroupId | null;
  tookMs: number;
  truncated: boolean;
  cutReason: SearchCutReason;
  indexedCount: number;
  total: number;
  groups: RemoteSearchGroupSummary[];
  hits: RemoteSearchHit[];
}

export const TAB_LABELS: Record<PaletteLocationTab, string> = {
  all: "Alle",
  pages: "Sider",
  telos: "TELOS",
  projects: "Prosjekter",
  work: "Arbeid",
  wiki: "Wiki",
  memory: "Minne",
  wishes: "Ønsker",
  dashboards: "Dashbord",
  system: "System",
  actions: "Handlinger",
};

export const AREA_ALIASES: Readonly<Record<string, RemoteGroupId>> = {
  pages: "pages",
  page: "pages",
  sider: "pages",
  anatomy: "pages",
  anatomi: "pages",
  telos: "telos",
  life: "telos",
  growth: "telos",
  health: "telos",
  finances: "telos",
  business: "telos",
  projects: "projects",
  project: "projects",
  prosjekter: "projects",
  work: "work",
  worklist: "work",
  arbeid: "work",
  arbeidsliste: "work",
  content: "work",
  bunker: "work",
  conduit: "work",
  wiki: "wiki",
  docs: "wiki",
  doc: "wiki",
  documentation: "wiki",
  workshop: "wiki",
  verksted: "wiki",
  memory: "memory",
  cortex: "memory",
  knowledge: "memory",
  synapse: "memory",
  atlas: "memory",
  books: "memory",
  travel: "memory",
  gear: "memory",
  local: "memory",
  services: "memory",
  "x-likes": "memory",
  xlikes: "memory",
  wishes: "wishes",
  wish: "wishes",
  onsker: "wishes",
  endringsonsker: "wishes",
  dashboards: "dashboards",
  dashboard: "dashboards",
  dashbord: "dashboards",
  system: "system",
  agents: "system",
  skills: "system",
  hooks: "system",
  algorithm: "system",
  assistant: "system",
  harness: "system",
  voice: "system",
  approvals: "system",
  automations: "system",
  upgrades: "system",
  hypotheses: "system",
  arbol: "system",
  jobs: "system",
  traffic: "system",
  security: "system",
  privacy: "system",
  shortcuts: "system",
  ledger: "system",
  performance: "system",
  usage: "system",
  air: "system",
};

const AE_SENTINEL = "\uE001";
const OE_SENTINEL = "\uE002";
const AA_SENTINEL = "\uE003";

function foldSingleChar(ch: string): string {
  const lower = ch.toLowerCase();
  if (lower === "æ") return "æ";
  if (lower === "ø") return "ø";
  if (lower === "å") return "å";
  return lower.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Lowercases text and folds non-Norwegian diacritics while keeping `æ`, `ø`,
 * and `å` strictly distinct from `a`/`ae`/`o`.
 */
export function normalizeSearchText(text: string): string {
  if (!text) return "";
  return text
    .toLowerCase()
    .replace(/æ/g, AE_SENTINEL)
    .replace(/ø/g, OE_SENTINEL)
    .replace(/å/g, AA_SENTINEL)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\uE001/g, "æ")
    .replace(/\uE002/g, "ø")
    .replace(/\uE003/g, "å");
}

/**
 * Splits `text` into matched and unmatched segments using normalized matching
 * with exact index mapping back to the original string, so diacritics like
 * `é` match `e` while `æ`/`ø`/`å` remain distinct and no character is altered.
 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  if (!text) return [];
  const rawTokens = normalizeSearchText(query)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (rawTokens.length === 0) return [{ text, match: false }];

  // Ignore 1-char noise tokens when longer tokens are present.
  const longTokens = rawTokens.filter((t) => t.length >= 2);
  const tokens = longTokens.length > 0 ? longTokens : rawTokens;

  // Build normalized string with exact [origStart, origEnd) mapping per normalized unit.
  let normStr = "";
  const indexMap: Array<{ start: number; end: number }> = [];

  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const cpLen = cp > 0xffff ? 2 : 1;
    let end = i + cpLen;

    // Attach trailing combining marks to the base code point so e + \u0301 maps together.
    while (end < text.length) {
      const nextCp = text.codePointAt(end)!;
      if (nextCp >= 0x0300 && nextCp <= 0x036f) {
        end += 1;
      } else {
        break;
      }
    }

    const cluster = text.slice(i, end);
    const folded = foldSingleChar(cluster);
    for (let k = 0; k < folded.length; k++) {
      normStr += folded[k];
      indexMap.push({ start: i, end });
    }
    i = end;
  }

  const intervals: Array<[number, number]> = [];
  for (const token of tokens) {
    let from = 0;
    while (from < normStr.length) {
      const idx = normStr.indexOf(token, from);
      if (idx === -1) break;
      const startMap = indexMap[idx];
      const endMap = indexMap[idx + token.length - 1];
      if (startMap && endMap) {
        intervals.push([startMap.start, endMap.end]);
      }
      from = idx + Math.max(1, token.length);
    }
  }

  if (intervals.length === 0) {
    return [{ text, match: false }];
  }

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of intervals) {
    const prev = merged[merged.length - 1];
    if (prev && span[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }

  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), match: false });
    }
    parts.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), match: false });
  }
  return parts;
}

/**
 * Validates that a navigation URL is strictly a safe relative local path.
 * Blocks external schemes (`http:`, `https:`, `javascript:`, `data:`, etc.),
 * protocol-relative URLs (`//evil.com`), backslashes, and control characters.
 */
export function safeLocalUrl(raw: unknown, fallback = "/"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (/[\x00-\x1F\x7F\\]/.test(trimmed)) return fallback;
  if (!trimmed.startsWith("/")) return fallback;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return fallback;

  // Guard against embedded scheme or whitespace tricks
  if (/^\/+[a-z][a-z0-9+.-]*:/i.test(trimmed)) return fallback;
  return trimmed;
}

/**
 * Maps any Pulse route path to its active search area for `+25 AreaBonus`
 * ranking and the 2-way contextual source switch.
 */
export function searchAreaForPath(
  pathname: string | null | undefined,
): RemoteGroupId | "all" {
  const clean = normalizeRoutePath(pathname);
  if (clean === "/") return "telos";

  // Dedicated new routes with first-class search groups
  if (clean === "/wishes" || clean.startsWith("/wishes/")) return "wishes";
  if (clean === "/dashboards" || clean.startsWith("/dashboards/")) return "dashboards";
  if (clean === "/projects" || clean.startsWith("/projects/")) return "projects";

  const entry = findManifestEntry(clean);
  if (entry && entry.searchArea && entry.searchArea !== "all") {
    return entry.searchArea as RemoteGroupId;
  }

  const firstSeg = clean.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  if (firstSeg && AREA_ALIASES[firstSeg]) {
    return AREA_ALIASES[firstSeg];
  }
  return "all";
}

export function areaLabel(area: RemoteGroupId | "all"): string {
  return TAB_LABELS[area] ?? area;
}

export function mapRawCategoryToGroup(raw: string, href?: string): RemoteGroupId {
  const norm = normalizeSearchText(raw).trim();
  if (norm && AREA_ALIASES[norm]) return AREA_ALIASES[norm];

  if (norm.startsWith("telos") || ["goal", "goals", "mission", "problem", "strategy", "metric"].includes(norm)) {
    return "telos";
  }
  if (["repo", "repos", "site", "sites"].includes(norm)) return "projects";
  if (["task", "tasks", "session", "sessions", "kanban", "workstream"].includes(norm)) return "work";
  if (["system-doc", "guide", "guides", "isa", "isas", "chapter", "glossary", "portal"].includes(norm)) {
    return "wiki";
  }
  if (["note", "notes", "person", "people", "company", "idea", "ideas", "blog", "book", "research", "lesson", "wisdom"].includes(norm)) {
    return "memory";
  }
  if (href) {
    const byHref = searchAreaForPath(href);
    if (byHref !== "all") return byHref;
  }
  return "system";
}

export interface ScoreCandidateOptions {
  activeArea?: RemoteGroupId | "all" | null;
  candidateArea?: RemoteGroupId | "all" | null;
  frecencyBoost?: number;
}

/**
 * Unified relevance scorer aligned with Pulse's server search tiers:
 *   100 exact title/id
 *    80 starts with query
 *    60 title word starts with query
 *    30 contains all query terms across title or secondary fields
 *  +25 AREA_BONUS when candidateArea matches activeArea
 */
export function scoreSearchCandidate(
  rawQuery: string,
  title: string,
  secondaryFields: readonly string[] = [],
  opts: ScoreCandidateOptions = {},
): number {
  const q = normalizeSearchText(rawQuery).trim();
  if (!q) return 0;

  const terms = q.split(/\s+/).filter(Boolean);
  const normTitle = normalizeSearchText(title).trim();
  const normSecondary = secondaryFields.map((f) => normalizeSearchText(f)).join(" ");
  const haystack = `${normTitle} ${normSecondary}`.trim();

  // Require all multi-word terms to appear somewhere in title or secondary fields.
  for (const term of terms) {
    if (!haystack.includes(term)) return 0;
  }

  let base = 0;
  if (normTitle === q) {
    base = 100;
  } else if (normTitle.startsWith(q)) {
    base = 80;
  } else {
    const titleWords = normTitle.split(/[\s/_.:-]+/).filter(Boolean);
    if (titleWords.some((w) => w.startsWith(q)) || terms.every((t) => titleWords.some((w) => w.startsWith(t)))) {
      base = 60;
    } else if (terms.every((t) => normTitle.includes(t))) {
      base = 45;
    } else {
      base = 30;
    }
  }

  const areaBonus =
    opts.activeArea &&
    opts.activeArea !== "all" &&
    opts.candidateArea &&
    opts.candidateArea === opts.activeArea
      ? AREA_BONUS
      : 0;

  return base + areaBonus + (opts.frecencyBoost ?? 0);
}

/**
 * Returns true when `nextQuery` narrows `prevQuery` (typing additional chars),
 * allowing CommandPalette to retain earlier hits without flashing empty while
 * waiting for the fresh response (F-064).
 */
export function keepsEarlierQuery(prevQuery: string, nextQuery: string): boolean {
  const prev = normalizeSearchText(prevQuery).trim();
  const next = normalizeSearchText(nextQuery).trim();
  if (prev.length < 2 || next.length < prev.length) return false;
  return next.startsWith(prev);
}

/** Fixed-capacity client LRU cache (default 60 entries, F-064). */
export class SearchLruCache<T> {
  private readonly capacity: number;
  private readonly store = new Map<string, T>();

  constructor(capacity = DEFAULT_LRU_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get size(): number {
    return this.store.size;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  get(key: string): T | undefined {
    const val = this.store.get(key);
    if (val === undefined) return undefined;
    // Refresh recency order
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }

  set(key: string, value: T): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.capacity) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) {
        this.store.delete(oldest);
      }
    }
    this.store.set(key, value);
  }

  clear(): void {
    this.store.clear();
  }
}

/** Format group count as `100+` when server reports overflow (`more: true` or >= 100). */
export function formatGroupCount(count: number, more = false): string {
  if (more || count >= 100) return "100+";
  return String(Math.max(0, count));
}

/**
 * Normalize a `POST /api/search` v2 payload into typed groups, hits, and
 * truncation metadata while sanitizing every result URL through `safeLocalUrl()`.
 */
export function normalizeRemoteSearchResponse(payload: unknown): NormalizedSearchResponse {
  const empty: NormalizedSearchResponse = {
    query: "",
    area: null,
    scope: null,
    tookMs: 0,
    truncated: false,
    cutReason: null,
    indexedCount: 0,
    total: 0,
    groups: [],
    hits: [],
  };
  if (!payload || typeof payload !== "object") return empty;
  const obj = payload as Record<string, unknown>;

  const groups: RemoteSearchGroupSummary[] = [];
  const hits: RemoteSearchHit[] = [];
  const seen = new Set<string>();

  const parseItem = (
    raw: Record<string, unknown>,
    groupHint: string,
    index: number,
  ): RemoteSearchHit | null => {
    const title = String(raw.title ?? raw.name ?? raw.label ?? "").trim();
    if (!title) return null;
    const rawHref = String(raw.href ?? raw.url ?? raw.path ?? "").trim();
    const safeHref = safeLocalUrl(rawHref, "");
    if (!safeHref) return null;

    const group = mapRawCategoryToGroup(
      String(raw.group ?? raw.area ?? raw.category ?? raw.kind ?? groupHint),
      safeHref,
    );
    const dedupeKey = `${group}:${safeHref}:${title}`;
    if (seen.has(dedupeKey)) return null;
    seen.add(dedupeKey);

    const subtitle = typeof raw.subtitle === "string" ? raw.subtitle.trim() : undefined;
    const excerpt = typeof raw.excerpt === "string"
      ? raw.excerpt.trim()
      : typeof raw.snippet === "string"
        ? raw.snippet.trim()
        : undefined;
    const badge = typeof raw.kind === "string"
      ? raw.kind.trim()
      : typeof raw.badge === "string"
        ? raw.badge.trim()
        : undefined;
    const score = typeof raw.score === "number" && Number.isFinite(raw.score)
      ? raw.score
      : Math.max(1, 50 - index * 0.1);

    return {
      id: String(raw.id ?? `${group}-${safeHref}-${index}`),
      title,
      subtitle: subtitle || undefined,
      excerpt: excerpt || undefined,
      href: safeHref,
      group,
      badge: badge || undefined,
      score,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
    };
  };

  if (Array.isArray(obj.groups)) {
    for (const rawGroup of obj.groups) {
      if (!rawGroup || typeof rawGroup !== "object") continue;
      const g = rawGroup as Record<string, unknown>;
      const id = mapRawCategoryToGroup(String(g.id ?? g.label ?? "system"));
      const rawItems = Array.isArray(g.items) ? g.items : [];
      const parsedItems: RemoteSearchHit[] = [];
      for (let i = 0; i < rawItems.length; i++) {
        const entry = rawItems[i];
        if (!entry || typeof entry !== "object") continue;
        const hit = parseItem(entry as Record<string, unknown>, id, i);
        if (hit) {
          parsedItems.push(hit);
          hits.push(hit);
        }
      }
      const rawCount = typeof g.count === "number" && Number.isFinite(g.count)
        ? g.count
        : parsedItems.length;
      if (parsedItems.length > 0 || rawCount > 0) {
        groups.push({
          id,
          label: typeof g.label === "string" && g.label.trim() ? g.label.trim() : TAB_LABELS[id],
          count: rawCount,
          more: Boolean(g.more) || rawCount >= 100,
          bestScore: typeof g.bestScore === "number" ? g.bestScore : (parsedItems[0]?.score ?? 0),
          items: parsedItems,
        });
      }
    }
  } else if (Array.isArray(obj.results)) {
    const byGroup = new Map<RemoteGroupId, RemoteSearchHit[]>();
    for (let i = 0; i < obj.results.length; i++) {
      const entry = obj.results[i];
      if (!entry || typeof entry !== "object") continue;
      const hit = parseItem(entry as Record<string, unknown>, "", i);
      if (hit) {
        hits.push(hit);
        const list = byGroup.get(hit.group) ?? [];
        list.push(hit);
        byGroup.set(hit.group, list);
      }
    }
    for (const [id, list] of byGroup.entries()) {
      groups.push({
        id,
        label: TAB_LABELS[id],
        count: list.length,
        more: list.length >= 100,
        bestScore: list[0]?.score ?? 0,
        items: list,
      });
    }
  }

  const rawCut = obj.cutReason;
  const cutReason: SearchCutReason =
    rawCut === "budget" || rawCut === "limit" ? rawCut : null;

  const rawScope = typeof obj.scope === "string" && obj.scope.trim()
    ? mapRawCategoryToGroup(obj.scope)
    : null;

  return {
    query: typeof obj.query === "string" ? obj.query : "",
    area: typeof obj.area === "string" ? obj.area : null,
    scope: rawScope,
    tookMs: typeof obj.tookMs === "number" ? obj.tookMs : 0,
    truncated: Boolean(obj.truncated),
    cutReason,
    indexedCount: typeof obj.indexedCount === "number" ? obj.indexedCount : 0,
    total: typeof obj.total === "number" ? obj.total : hits.length,
    groups,
    hits,
  };
}
