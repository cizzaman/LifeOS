/**
 * Atomic Dashboard Operation Language & Spec Validator (`F-113`, `F-114`, `F-117`).
 *
 * Single write path for all dashboard structural mutations across UI, AI,
 * automations, and MCP. Guarantees:
 *   - Up to 6 pages per dashboard (`MAX_DASHBOARD_PAGES`)
 *   - Up to 12 cards per page (`MAX_CARDS_PER_PAGE`)
 *   - Up to 24 atomic operations per transaction (`MAX_OPERATIONS_PER_TX`)
 *   - `grid` or `story` layout
 *   - Query-driven Pulse data sources only (no hardcoded domain metric blobs)
 *   - Per-card before/after diff extraction for `dashboard_card_history`
 *   - Zero-query visual card signature for listing & personal-data-free JSON templates
 */

import { randomUUID } from "node:crypto";

export const MAX_DASHBOARD_PAGES = 6;
export const MAX_CARDS_PER_PAGE = 12;
export const MAX_OPERATIONS_PER_TX = 24;
export const MAX_TITLE_CHARS = 140;
export const MAX_DESCRIPTION_CHARS = 1000;
export const MAX_MARKDOWN_NOTE_CHARS = 16_000;

export const DASHBOARD_LAYOUTS = ["grid", "story"] as const;
export type DashboardLayout = (typeof DASHBOARD_LAYOUTS)[number];

export const DASHBOARD_AUTHORS = ["user", "ai", "automation"] as const;
export type DashboardAuthor = (typeof DASHBOARD_AUTHORS)[number];

export const ALLOWED_DASHBOARD_SOURCES = [
  "pulse.health",
  "pulse.usage",
  "pulse.work",
  "pulse.telos",
  "pulse.wishes",
  "pulse.jobs",
  "pulse.traffic",
  "pulse.security",
  "pulse.freshness",
  "markdown.note",
] as const;

export type DashboardSourceType = (typeof ALLOWED_DASHBOARD_SOURCES)[number];

export const ALLOWED_CARD_KINDS = [
  "stat",
  "live-metric",
  "table",
  "markdown",
  "figure-bars",
  "figure-day-schedule",
  "figure-flow",
  "figure-levels",
  "figure-matrix",
  "figure-steps",
  "figure-track",
  "viz-ranking",
  "viz-heatmap",
  "viz-multiples",
  "viz-scatter",
  "viz-waterfall",
  "viz-combo",
  "viz-ring",
  "viz-sparkline",
] as const;

export type DashboardCardKind = (typeof ALLOWED_CARD_KINDS)[number];

export const ALLOWED_PERIODS = ["7d", "30d", "90d", "ytd", "custom"] as const;
export type DashboardPeriod = (typeof ALLOWED_PERIODS)[number];

const SOURCE_SET = new Set<string>(ALLOWED_DASHBOARD_SOURCES);
const KIND_SET = new Set<string>(ALLOWED_CARD_KINDS);
const LAYOUT_SET = new Set<string>(DASHBOARD_LAYOUTS);
const PERIOD_SET = new Set<string>(ALLOWED_PERIODS);
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export interface DashboardCardSource {
  type: DashboardSourceType;
  query?: Record<string, unknown>;
  /** Only allowed for `markdown.note` cards. */
  content?: string;
}

export interface DashboardCardSpec {
  id: string;
  title: string;
  kind: DashboardCardKind;
  source: DashboardCardSource;
  span?: number;
  height?: number;
  sensitive?: boolean;
  options?: Record<string, unknown>;
}

export interface DashboardPageSpec {
  id: string;
  title: string;
  cards: DashboardCardSpec[];
}

export interface DashboardFiltersSpec {
  period?: DashboardPeriod;
  from?: string;
  to?: string;
  crossFilters?: Record<string, string>;
}

export interface DashboardSpec {
  title: string;
  description?: string;
  layout: DashboardLayout;
  filters: DashboardFiltersSpec;
  pages: DashboardPageSpec[];
}

export interface DashboardCardSignatureEntry {
  id: string;
  kind: DashboardCardKind;
  sourceType: DashboardSourceType;
  span: number;
}

export interface DashboardSignature {
  pageCount: number;
  cardCount: number;
  layout: DashboardLayout;
  cards: DashboardCardSignatureEntry[];
}

export type DashboardOperation =
  | { op: "add_page"; pageId?: string; title: string; index?: number }
  | { op: "remove_page"; pageId: string }
  | { op: "rename_page"; pageId: string; title: string }
  | {
      op: "add_card";
      pageId: string;
      card: Omit<DashboardCardSpec, "id"> & { id?: string };
      index?: number;
    }
  | {
      op: "update_card";
      cardId: string;
      pageId?: string;
      patch: Partial<Omit<DashboardCardSpec, "id">>;
    }
  | { op: "remove_card"; cardId: string; pageId?: string }
  | { op: "move_card"; cardId: string; toPageId: string; toIndex?: number }
  | { op: "set_title"; title: string; description?: string }
  | { op: "set_layout"; layout: DashboardLayout }
  | { op: "set_filters"; filters: DashboardFiltersSpec };

export interface CardHistoryDelta {
  cardId: string;
  opType: string;
  before: DashboardCardSpec | null;
  after: DashboardCardSpec | null;
}

export type ApplyOperationsResult =
  | {
      ok: true;
      spec: DashboardSpec;
      cardDiffs: CardHistoryDelta[];
      summary: string;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      opIndex?: number;
    };

export type SpecValidationResult =
  | { ok: true; spec: DashboardSpec }
  | { ok: false; code: string; message: string };

export function isAllowedDashboardSource(raw: unknown): raw is DashboardSourceType {
  return typeof raw === "string" && SOURCE_SET.has(raw);
}

export function isAllowedCardKind(raw: unknown): raw is DashboardCardKind {
  return typeof raw === "string" && KIND_SET.has(raw);
}

export function isAllowedLayout(raw: unknown): raw is DashboardLayout {
  return typeof raw === "string" && LAYOUT_SET.has(raw);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}

function sanitizeMultiline(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, maxLen);
}

function makeShortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export function validateCardSource(
  raw: unknown,
): { ok: true; source: DashboardCardSource } | { ok: false; code: string; message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_source", message: "Card source must be an object." };
  }
  const type = raw.type;
  if (!isAllowedDashboardSource(type)) {
    return {
      ok: false,
      code: "disallowed_source",
      message: `Disallowed dashboard data source '${String(type ?? "")}'. Allowed: ${ALLOWED_DASHBOARD_SOURCES.join(", ")}.`,
    };
  }

  // Prevent hardcoded static datasets masquerading as live sources
  if (type !== "markdown.note") {
    if ("rows" in raw || "metrics" in raw || "staticData" in raw || "hardcoded" in raw) {
      return {
        ok: false,
        code: "hardcoded_data_forbidden",
        message: `Live source '${type}' must be query-driven and cannot embed static rows or metrics.`,
      };
    }
  }

  let query: Record<string, unknown> | undefined;
  if (raw.query !== undefined) {
    if (!isPlainRecord(raw.query)) {
      return { ok: false, code: "invalid_query", message: "source.query must be a JSON object." };
    }
    const serialized = JSON.stringify(raw.query);
    if (serialized.length > 4096) {
      return { ok: false, code: "query_too_large", message: "source.query exceeds 4096 bytes." };
    }
    query = JSON.parse(serialized) as Record<string, unknown>;
  }

  let content: string | undefined;
  if (type === "markdown.note") {
    content = sanitizeMultiline(raw.content ?? "", MAX_MARKDOWN_NOTE_CHARS);
  }

  return {
    ok: true,
    source: {
      type,
      ...(query ? { query } : {}),
      ...(content !== undefined ? { content } : {}),
    },
  };
}

export function validateCardSpec(
  raw: unknown,
  fallbackId?: string,
): { ok: true; card: DashboardCardSpec } | { ok: false; code: string; message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_card", message: "Card definition must be an object." };
  }

  const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : (fallbackId ?? makeShortId("card"));
  if (!ID_RE.test(rawId)) {
    return { ok: false, code: "invalid_card_id", message: `Invalid card id '${rawId}'.` };
  }

  const title = sanitizeText(raw.title, MAX_TITLE_CHARS);
  if (!title) {
    return { ok: false, code: "missing_card_title", message: "Card title is required." };
  }

  if (!isAllowedCardKind(raw.kind)) {
    return {
      ok: false,
      code: "invalid_card_kind",
      message: `Unknown card kind '${String(raw.kind ?? "")}'.`,
    };
  }

  const srcRes = validateCardSource(raw.source);
  if (!srcRes.ok) return srcRes;

  let span = 6;
  if (raw.span !== undefined) {
    const n = Number(raw.span);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      return { ok: false, code: "invalid_span", message: "Card span must be an integer between 1 and 12." };
    }
    span = n;
  }

  let height: number | undefined;
  if (raw.height !== undefined) {
    const h = Number(raw.height);
    if (!Number.isInteger(h) || h < 1 || h > 4) {
      return { ok: false, code: "invalid_height", message: "Card height must be an integer between 1 and 4." };
    }
    height = h;
  }

  let options: Record<string, unknown> | undefined;
  if (raw.options !== undefined) {
    if (!isPlainRecord(raw.options)) {
      return { ok: false, code: "invalid_options", message: "Card options must be an object." };
    }
    const serialized = JSON.stringify(raw.options);
    if (serialized.length > 4096) {
      return { ok: false, code: "options_too_large", message: "Card options exceed 4096 bytes." };
    }
    options = JSON.parse(serialized) as Record<string, unknown>;
  }

  return {
    ok: true,
    card: {
      id: rawId,
      title,
      kind: raw.kind,
      source: srcRes.source,
      span,
      ...(height !== undefined ? { height } : {}),
      ...(raw.sensitive !== undefined ? { sensitive: Boolean(raw.sensitive) } : {}),
      ...(options ? { options } : {}),
    },
  };
}

export function validateFiltersSpec(
  raw: unknown,
): { ok: true; filters: DashboardFiltersSpec } | { ok: false; code: string; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, filters: { period: "30d" } };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_filters", message: "filters must be an object." };
  }

  const filters: DashboardFiltersSpec = {};
  if (raw.period !== undefined) {
    if (typeof raw.period !== "string" || !PERIOD_SET.has(raw.period)) {
      return {
        ok: false,
        code: "invalid_period",
        message: `Invalid period '${String(raw.period)}'. Allowed: ${ALLOWED_PERIODS.join(", ")}.`,
      };
    }
    filters.period = raw.period as DashboardPeriod;
  } else {
    filters.period = "30d";
  }

  if (typeof raw.from === "string" && raw.from.trim()) {
    filters.from = sanitizeText(raw.from, 32);
  }
  if (typeof raw.to === "string" && raw.to.trim()) {
    filters.to = sanitizeText(raw.to, 32);
  }
  if (raw.crossFilters !== undefined) {
    if (!isPlainRecord(raw.crossFilters)) {
      return { ok: false, code: "invalid_cross_filters", message: "crossFilters must be a string map." };
    }
    const cf: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.crossFilters).slice(0, 12)) {
      const cleanK = sanitizeText(k, 48);
      const cleanV = sanitizeText(v, 120);
      if (cleanK && cleanV) cf[cleanK] = cleanV;
    }
    if (Object.keys(cf).length > 0) filters.crossFilters = cf;
  }

  return { ok: true, filters };
}

export function validateDashboardSpec(raw: unknown): SpecValidationResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_spec", message: "Dashboard spec must be an object." };
  }

  const title = sanitizeText(raw.title, MAX_TITLE_CHARS);
  if (!title) {
    return { ok: false, code: "missing_title", message: "Dashboard title is required." };
  }

  const description = raw.description !== undefined ? sanitizeText(raw.description, MAX_DESCRIPTION_CHARS) : undefined;

  const layoutRaw = raw.layout ?? "grid";
  if (!isAllowedLayout(layoutRaw)) {
    return { ok: false, code: "invalid_layout", message: "Layout must be 'grid' or 'story'." };
  }

  const filterRes = validateFiltersSpec(raw.filters);
  if (!filterRes.ok) return filterRes;

  if (!Array.isArray(raw.pages) || raw.pages.length === 0) {
    return { ok: false, code: "missing_pages", message: "Dashboard must contain at least 1 page." };
  }
  if (raw.pages.length > MAX_DASHBOARD_PAGES) {
    return {
      ok: false,
      code: "max_pages_exceeded",
      message: `Dashboard cannot exceed ${MAX_DASHBOARD_PAGES} pages.`,
    };
  }

  const seenPageIds = new Set<string>();
  const seenCardIds = new Set<string>();
  const pages: DashboardPageSpec[] = [];

  for (let pIdx = 0; pIdx < raw.pages.length; pIdx++) {
    const rawPage = raw.pages[pIdx];
    if (!isPlainRecord(rawPage)) {
      return { ok: false, code: "invalid_page", message: `Page at index ${pIdx} must be an object.` };
    }
    const pageId =
      typeof rawPage.id === "string" && rawPage.id.trim()
        ? rawPage.id.trim()
        : `page-${pIdx + 1}`;
    if (!ID_RE.test(pageId)) {
      return { ok: false, code: "invalid_page_id", message: `Invalid page id '${pageId}'.` };
    }
    if (seenPageIds.has(pageId)) {
      return { ok: false, code: "duplicate_page_id", message: `Duplicate page id '${pageId}'.` };
    }
    seenPageIds.add(pageId);

    const pageTitle = sanitizeText(rawPage.title, MAX_TITLE_CHARS);
    if (!pageTitle) {
      return { ok: false, code: "missing_page_title", message: `Page '${pageId}' requires a title.` };
    }

    const rawCards = Array.isArray(rawPage.cards) ? rawPage.cards : [];
    if (rawCards.length > MAX_CARDS_PER_PAGE) {
      return {
        ok: false,
        code: "max_cards_exceeded",
        message: `Page '${pageId}' exceeds maximum ${MAX_CARDS_PER_PAGE} cards.`,
      };
    }

    const cards: DashboardCardSpec[] = [];
    for (let cIdx = 0; cIdx < rawCards.length; cIdx++) {
      const cardRes = validateCardSpec(rawCards[cIdx]);
      if (!cardRes.ok) return cardRes;
      if (seenCardIds.has(cardRes.card.id)) {
        return {
          ok: false,
          code: "duplicate_card_id",
          message: `Duplicate card id '${cardRes.card.id}'.`,
        };
      }
      seenCardIds.add(cardRes.card.id);
      cards.push(cardRes.card);
    }

    pages.push({ id: pageId, title: pageTitle, cards });
  }

  return {
    ok: true,
    spec: {
      title,
      ...(description ? { description } : {}),
      layout: layoutRaw,
      filters: filterRes.filters,
      pages,
    },
  };
}

function findCardLocation(
  spec: DashboardSpec,
  cardId: string,
  preferredPageId?: string,
): { pageIndex: number; cardIndex: number } | null {
  for (let p = 0; p < spec.pages.length; p++) {
    if (preferredPageId && spec.pages[p]!.id !== preferredPageId) continue;
    const c = spec.pages[p]!.cards.findIndex((card) => card.id === cardId);
    if (c !== -1) return { pageIndex: p, cardIndex: c };
  }
  return null;
}

function cloneSpec(spec: DashboardSpec): DashboardSpec {
  return JSON.parse(JSON.stringify(spec)) as DashboardSpec;
}

/**
 * Atomically applies 1..24 validated operations to a cloned DashboardSpec.
 * Any error aborts the whole batch so partial mutations never occur.
 */
export function applyDashboardOperations(
  currentSpec: DashboardSpec,
  operations: unknown,
): ApplyOperationsResult {
  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      ok: false,
      status: 400,
      code: "empty_operations",
      message: "operations must be a non-empty array.",
    };
  }

  if (operations.length > MAX_OPERATIONS_PER_TX) {
    return {
      ok: false,
      status: 400,
      code: "too_many_operations",
      message: `At most ${MAX_OPERATIONS_PER_TX} operations may be applied in one transaction.`,
    };
  }

  const next = cloneSpec(currentSpec);
  const cardDiffs: CardHistoryDelta[] = [];
  const opNames: string[] = [];

  for (let i = 0; i < operations.length; i++) {
    const rawOp = operations[i];
    if (!isPlainRecord(rawOp) || typeof rawOp.op !== "string") {
      return {
        ok: false,
        status: 400,
        code: "invalid_operation",
        message: `Operation at index ${i} must be an object with an 'op' field.`,
        opIndex: i,
      };
    }

    const op = rawOp as unknown as DashboardOperation;
    opNames.push(op.op);

    switch (op.op) {
      case "add_page": {
        if (next.pages.length >= MAX_DASHBOARD_PAGES) {
          return {
            ok: false,
            status: 400,
            code: "max_pages_exceeded",
            message: `Cannot add page: maximum ${MAX_DASHBOARD_PAGES} pages per dashboard.`,
            opIndex: i,
          };
        }
        const pageId =
          typeof op.pageId === "string" && op.pageId.trim()
            ? op.pageId.trim()
            : makeShortId("page");
        if (!ID_RE.test(pageId)) {
          return { ok: false, status: 400, code: "invalid_page_id", message: `Invalid pageId '${pageId}'.`, opIndex: i };
        }
        if (next.pages.some((p) => p.id === pageId)) {
          return { ok: false, status: 409, code: "duplicate_page_id", message: `Page '${pageId}' already exists.`, opIndex: i };
        }
        const title = sanitizeText(op.title, MAX_TITLE_CHARS);
        if (!title) {
          return { ok: false, status: 400, code: "missing_page_title", message: "Page title is required.", opIndex: i };
        }
        const newPage: DashboardPageSpec = { id: pageId, title, cards: [] };
        const insertAt =
          typeof op.index === "number" && Number.isInteger(op.index)
            ? Math.max(0, Math.min(next.pages.length, op.index))
            : next.pages.length;
        next.pages.splice(insertAt, 0, newPage);
        break;
      }

      case "remove_page": {
        const idx = next.pages.findIndex((p) => p.id === op.pageId);
        if (idx === -1) {
          return { ok: false, status: 404, code: "page_not_found", message: `Page '${String(op.pageId)}' not found.`, opIndex: i };
        }
        if (next.pages.length <= 1) {
          return {
            ok: false,
            status: 400,
            code: "cannot_remove_last_page",
            message: "A dashboard must keep at least 1 page.",
            opIndex: i,
          };
        }
        const [removed] = next.pages.splice(idx, 1);
        for (const card of removed!.cards) {
          cardDiffs.push({
            cardId: card.id,
            opType: "remove_card",
            before: structuredClone(card),
            after: null,
          });
        }
        break;
      }

      case "rename_page": {
        const page = next.pages.find((p) => p.id === op.pageId);
        if (!page) {
          return { ok: false, status: 404, code: "page_not_found", message: `Page '${String(op.pageId)}' not found.`, opIndex: i };
        }
        const title = sanitizeText(op.title, MAX_TITLE_CHARS);
        if (!title) {
          return { ok: false, status: 400, code: "missing_page_title", message: "Page title is required.", opIndex: i };
        }
        page.title = title;
        break;
      }

      case "add_card": {
        const page = next.pages.find((p) => p.id === op.pageId);
        if (!page) {
          return { ok: false, status: 404, code: "page_not_found", message: `Page '${String(op.pageId)}' not found.`, opIndex: i };
        }
        if (page.cards.length >= MAX_CARDS_PER_PAGE) {
          return {
            ok: false,
            status: 400,
            code: "max_cards_exceeded",
            message: `Page '${page.id}' already has the maximum ${MAX_CARDS_PER_PAGE} cards.`,
            opIndex: i,
          };
        }
        const cardRes = validateCardSpec(op.card);
        if (!cardRes.ok) {
          return { ok: false, status: 400, code: cardRes.code, message: cardRes.message, opIndex: i };
        }
        if (findCardLocation(next, cardRes.card.id)) {
          return {
            ok: false,
            status: 409,
            code: "duplicate_card_id",
            message: `Card id '${cardRes.card.id}' already exists on this dashboard.`,
            opIndex: i,
          };
        }
        const insertAt =
          typeof op.index === "number" && Number.isInteger(op.index)
            ? Math.max(0, Math.min(page.cards.length, op.index))
            : page.cards.length;
        page.cards.splice(insertAt, 0, cardRes.card);
        cardDiffs.push({
          cardId: cardRes.card.id,
          opType: "add_card",
          before: null,
          after: structuredClone(cardRes.card),
        });
        break;
      }

      case "update_card": {
        if (typeof op.cardId !== "string" || !op.cardId.trim()) {
          return { ok: false, status: 400, code: "invalid_card_id", message: "cardId is required.", opIndex: i };
        }
        if (!isPlainRecord(op.patch)) {
          return { ok: false, status: 400, code: "invalid_patch", message: "patch must be an object.", opIndex: i };
        }
        const loc = findCardLocation(next, op.cardId, op.pageId);
        if (!loc) {
          return { ok: false, status: 404, code: "card_not_found", message: `Card '${op.cardId}' not found.`, opIndex: i };
        }
        const existing = next.pages[loc.pageIndex]!.cards[loc.cardIndex]!;
        const before = structuredClone(existing);
        const merged = {
          ...existing,
          ...op.patch,
          id: existing.id,
          source: op.patch.source !== undefined ? op.patch.source : existing.source,
        };
        const validated = validateCardSpec(merged, existing.id);
        if (!validated.ok) {
          return { ok: false, status: 400, code: validated.code, message: validated.message, opIndex: i };
        }
        next.pages[loc.pageIndex]!.cards[loc.cardIndex] = validated.card;
        cardDiffs.push({
          cardId: existing.id,
          opType: "update_card",
          before,
          after: structuredClone(validated.card),
        });
        break;
      }

      case "remove_card": {
        const loc = findCardLocation(next, String(op.cardId ?? ""), op.pageId);
        if (!loc) {
          return { ok: false, status: 404, code: "card_not_found", message: `Card '${String(op.cardId)}' not found.`, opIndex: i };
        }
        const [removed] = next.pages[loc.pageIndex]!.cards.splice(loc.cardIndex, 1);
        cardDiffs.push({
          cardId: removed!.id,
          opType: "remove_card",
          before: structuredClone(removed!),
          after: null,
        });
        break;
      }

      case "move_card": {
        const loc = findCardLocation(next, String(op.cardId ?? ""));
        if (!loc) {
          return { ok: false, status: 404, code: "card_not_found", message: `Card '${String(op.cardId)}' not found.`, opIndex: i };
        }
        const destPageIdx = next.pages.findIndex((p) => p.id === op.toPageId);
        if (destPageIdx === -1) {
          return { ok: false, status: 404, code: "page_not_found", message: `Target page '${String(op.toPageId)}' not found.`, opIndex: i };
        }
        const destPage = next.pages[destPageIdx]!;
        if (destPageIdx !== loc.pageIndex && destPage.cards.length >= MAX_CARDS_PER_PAGE) {
          return {
            ok: false,
            status: 400,
            code: "max_cards_exceeded",
            message: `Target page '${destPage.id}' already has the maximum ${MAX_CARDS_PER_PAGE} cards.`,
            opIndex: i,
          };
        }
        const [moved] = next.pages[loc.pageIndex]!.cards.splice(loc.cardIndex, 1);
        const targetIndex =
          typeof op.toIndex === "number" && Number.isInteger(op.toIndex)
            ? Math.max(0, Math.min(destPage.cards.length, op.toIndex))
            : destPage.cards.length;
        destPage.cards.splice(targetIndex, 0, moved!);
        cardDiffs.push({
          cardId: moved!.id,
          opType: "move_card",
          before: structuredClone(moved!),
          after: structuredClone(moved!),
        });
        break;
      }

      case "set_title": {
        const title = sanitizeText(op.title, MAX_TITLE_CHARS);
        if (!title) {
          return { ok: false, status: 400, code: "missing_title", message: "Dashboard title is required.", opIndex: i };
        }
        next.title = title;
        if (op.description !== undefined) {
          const desc = sanitizeText(op.description, MAX_DESCRIPTION_CHARS);
          next.description = desc || undefined;
        }
        break;
      }

      case "set_layout": {
        if (!isAllowedLayout(op.layout)) {
          return { ok: false, status: 400, code: "invalid_layout", message: "Layout must be 'grid' or 'story'.", opIndex: i };
        }
        next.layout = op.layout;
        break;
      }

      case "set_filters": {
        const filterRes = validateFiltersSpec(op.filters);
        if (!filterRes.ok) {
          return { ok: false, status: 400, code: filterRes.code, message: filterRes.message, opIndex: i };
        }
        next.filters = filterRes.filters;
        break;
      }

      default:
        return {
          ok: false,
          status: 400,
          code: "unknown_operation",
          message: `Unknown dashboard operation '${String((rawOp as { op?: unknown }).op)}'.`,
          opIndex: i,
        };
    }
  }

  const finalCheck = validateDashboardSpec(next);
  if (!finalCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: finalCheck.code,
      message: finalCheck.message,
    };
  }

  const uniqueOps = Array.from(new Set(opNames));
  const summary =
    operations.length === 1
      ? uniqueOps[0]!
      : `${operations.length} ops (${uniqueOps.slice(0, 4).join(", ")})`;

  return {
    ok: true,
    spec: finalCheck.spec,
    cardDiffs,
    summary,
  };
}

/**
 * Lightweight visual card signature computed purely from the saved spec
 * (0 live data queries when listing dashboards, `F-117`).
 */
export function extractCardSignature(spec: DashboardSpec): DashboardSignature {
  const cards: DashboardCardSignatureEntry[] = [];
  for (const page of spec.pages) {
    for (const card of page.cards) {
      cards.push({
        id: card.id,
        kind: card.kind,
        sourceType: card.source.type,
        span: card.span ?? 6,
      });
    }
  }
  return {
    pageCount: spec.pages.length,
    cardCount: cards.length,
    layout: spec.layout,
    cards,
  };
}

export interface ExportedDashboardTemplate {
  format: "lifeos-dashboard-template-v1";
  title: string;
  description?: string;
  layout: DashboardLayout;
  spec: DashboardSpec;
  signature: DashboardSignature;
}

/**
 * Strips runtime/personal cross-filters and custom date ranges so exported JSON
 * templates can be shared safely without personal data (`F-117`).
 */
export function sanitizeSpecForTemplateExport(spec: DashboardSpec): ExportedDashboardTemplate {
  const cleanPages: DashboardPageSpec[] = spec.pages.map((page) => ({
    id: page.id,
    title: page.title,
    cards: page.cards.map((card) => ({
      id: card.id,
      title: card.title,
      kind: card.kind,
      source:
        card.source.type === "markdown.note"
          ? {
              type: "markdown.note",
              content: card.sensitive ? "" : (card.source.content ?? ""),
            }
          : {
              type: card.source.type,
              ...(card.source.query ? { query: card.source.query } : {}),
            },
      span: card.span ?? 6,
      ...(card.height !== undefined ? { height: card.height } : {}),
      ...(card.sensitive !== undefined ? { sensitive: card.sensitive } : {}),
      ...(card.options ? { options: card.options } : {}),
    })),
  }));

  const cleanSpec: DashboardSpec = {
    title: spec.title,
    ...(spec.description ? { description: spec.description } : {}),
    layout: spec.layout,
    filters: { period: spec.filters.period === "custom" ? "30d" : (spec.filters.period ?? "30d") },
    pages: cleanPages,
  };

  return {
    format: "lifeos-dashboard-template-v1",
    title: cleanSpec.title,
    ...(cleanSpec.description ? { description: cleanSpec.description } : {}),
    layout: cleanSpec.layout,
    spec: cleanSpec,
    signature: extractCardSignature(cleanSpec),
  };
}

/**
 * Validates imported dashboard template JSON (either full exported envelope or raw DashboardSpec).
 */
export function validateImportedTemplate(raw: unknown): SpecValidationResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_template_json", message: "Imported template must be a JSON object." };
  }
  const candidate = isPlainRecord(raw.spec) ? raw.spec : raw;
  const validated = validateDashboardSpec(candidate);
  if (!validated.ok) return validated;
  // Strip any imported crossFilters so imports start clean
  validated.spec.filters = {
    period: validated.spec.filters.period === "custom" ? "30d" : (validated.spec.filters.period ?? "30d"),
  };
  return validated;
}
