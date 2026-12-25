"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileDown,
  FileText,
  Printer,
  RefreshCw,
  Search,
  Send,
  X,
} from "lucide-react";
import {
  AiUse,
  DataTable,
  DocumentLink,
  TreeTable,
  type DataTableColumn,
  type TreeTableColumn,
  type TreeTableNode,
} from "@/components/controls";
import { ExportMenu } from "@/components/ExportMenu";
import { FigureDaySchedule, FigureSteps } from "@/components/figures";
import {
  ColumnTip,
  EmptyState,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  StatusBadge,
  TabBar,
  type Dim,
  type TabSpec,
  type TechDetailSection,
} from "@/components/ui/chrome";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { usePageSections, type SideSubnavItem } from "@/contexts/PageSectionsContext";
import {
  highlightParts,
  normalizeSearchText,
  safeLocalUrl,
} from "@/lib/palette/search-kit";
import { getMotion } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { wikiPageUrl } from "@/lib/wiki-links";
import {
  DAY_SCHEDULE_WINDOWS,
  DocsFigure,
  buildDayScheduleRows,
  buildUpdateProgressSteps,
  type AppendixHookRow,
  type AppendixJobRow,
  type AppendixMakeTargetRow,
  type AppendixMcpToolRow,
  type AppendixOperationRow,
  type AppendixPageRow,
  type AppendixSkillRow,
  type AppendixToolRow,
  type ChapterDriftEntry,
  type ChapterDriftStatus,
  type DocsPortalPayload,
  type DocsWishStatus,
  type RequestUpdateApiResponse,
} from "./DocsFigures";

/* ── Shared Wiki index types (coexists with /docs?doc=<slug>) ── */

export interface WikiTreeNode {
  label: string;
  slug?: string;
  category?: string;
  children?: WikiTreeNode[];
  count?: number;
}

export interface WikiPageSummary {
  slug: string;
  title: string;
  category: string;
  tags?: string[];
  quality?: number | null;
  lastModified: string;
  wordCount: number;
  group?: string;
}

export interface WikiIndexPayload {
  tree: WikiTreeNode[];
  recentChanges: WikiPageSummary[];
  stats: { totalSystem: number };
}

export type PortalTabId = "portal" | "appendices" | "glossary" | "wiki";

export interface DocsSearchEntry {
  id: string;
  kind:
    | "chapter"
    | "section"
    | "rule"
    | "glossary"
    | "appendix-a"
    | "appendix-b"
    | "appendix-c"
    | "appendix-d"
    | "wiki";
  badge: string;
  title: string;
  body: string;
  tab: PortalTabId;
  targetId?: string;
  href?: string;
}

export interface DocsSearchHit {
  entry: DocsSearchEntry;
  score: number;
  snippet: string;
}

export interface ModuleTreeRowData {
  kind: "module" | "page" | "operation" | "total";
  enabled?: boolean;
  href?: string;
  method?: AppendixOperationRow["method"];
  path?: string;
  scope?: AppendixOperationRow["scope"];
  confirm?: boolean;
  section?: string;
  goKey?: string | null;
  summary?: string;
  pageCount?: number;
  operationCount?: number;
  moduleCount?: number;
  enabledModuleCount?: number;
}

const PORTAL_TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Kapittelmanifest og SHA-256 ferskhet",
    body: "Strukturerte kapitler og ordliste leses fra DOCUMENTATION/portal/. SHA-256 fingeravtrykk over kildefilene sammenlignes med state.json ved hvert kall uten AI.",
    mono: "GET /api/docs/portal · POST /api/docs/refresh",
  },
  {
    heading: "Fire live vedlegg (A til D)",
    body: "Vedleggene genereres fortløpende fra nav-manifest.ts, PULSE.toml, planlagte jobber, TOOLS/*.ts, Makefile, operasjonskatalogen, MCP, skills og hooks uten hemmeligheter.",
    mono: "PULSE/modules/docs-portal.ts",
  },
  {
    heading: "Oppdateringsflyt og A4-utskrift",
    body: "Bestill oppdatering oppretter høyst én åpen oppgave med purpose = documentation i /wishes. Utskriftsvisningen på /docs/print tvinger lys kontrast og liggende A4 på brede figurer.",
    mono: "POST /api/docs/request-update · /docs/print",
  },
];

const START_HERE_SLUGS = [
  {
    slug: "LifeosSystemArchitecture",
    tagline: "Hoveddokumentet for arkitekturen med alle delsystemer i sammenheng.",
  },
  {
    slug: "LifeOs__LifeOsThesis",
    tagline: "Bakgrunnen og tesen bak LifeOS som personlig operativsystem.",
  },
  {
    slug: "ARCHITECTURE_SUMMARY",
    tagline: "Kortfattet arkitektursammendrag generert fra systemkoden.",
  },
];

const NB_COLLATOR = new Intl.Collator("nb", { numeric: true, sensitivity: "base" });

/* ── Exported pure helpers (unit-tested in DocsFigures.test.tsx) ── */

/** Harmonized quality display matching WikiMeta (`<= 1 ? pct : score/10`, F-007). */
export function formatWikiQuality(quality: number | null | undefined): string {
  if (quality === undefined || quality === null) return "kvalitet ikke oppgitt";
  return quality <= 1 ? `${Math.round(quality * 100)}%` : `${quality}/10`;
}

export function driftStatusMeta(status: ChapterDriftStatus): { label: string; dim: Dim } {
  switch (status) {
    case "fresh":
      return { label: "Stemmer med koden", dim: "ok" };
    case "drifted":
      return { label: "Endret siden stempling", dim: "warn" };
    case "missing_source":
      return { label: "Kilde mangler", dim: "err" };
  }
}

export function wishStatusLabel(status: DocsWishStatus): string {
  switch (status) {
    case "new":
      return "Ny";
    case "needs_answer":
      return "Trenger avklaring";
    case "in_progress":
      return "Pågår";
    case "done":
      return "Ferdig";
    case "declined":
      return "Avslått";
  }
}

function flattenWikiTree(nodes: WikiTreeNode[] | undefined): WikiTreeNode[] {
  if (!nodes) return [];
  const out: WikiTreeNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children) out.push(...flattenWikiTree(n.children));
  }
  return out;
}

/** Build a centered <= 180-char excerpt around the first matching token (F-108). */
export function buildSearchExcerpt(text: string, query: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;

  const normText = normalizeSearchText(clean);
  const tokens = normalizeSearchText(query)
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let hitIdx = -1;
  for (const token of tokens) {
    const idx = normText.indexOf(token);
    if (idx !== -1 && (hitIdx === -1 || idx < hitIdx)) {
      hitIdx = idx;
    }
  }

  if (hitIdx === -1 || hitIdx < Math.floor(maxLen * 0.35)) {
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }

  const start = Math.max(0, hitIdx - Math.floor(maxLen * 0.35));
  const end = Math.min(clean.length, start + maxLen - 2);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/** Build the unified local search index across chapters, rules, glossary, appendices A-D, and wiki titles. */
export function buildDocsSearchIndex(
  portal: DocsPortalPayload,
  wikiIndex: WikiIndexPayload | null,
): DocsSearchEntry[] {
  const entries: DocsSearchEntry[] = [];

  for (const ch of portal.chapters) {
    entries.push({
      id: `sr-ch-${ch.id}`,
      kind: "chapter",
      badge: `Kapittel ${ch.number}`,
      title: ch.title,
      body: `${ch.summary} ${ch.sources.join(" ")} ${ch.pages.join(" ")}`,
      tab: "portal",
      targetId: `chapter-${ch.id}`,
    });

    for (const sec of ch.sections) {
      entries.push({
        id: `sr-sec-${ch.id}-${sec.id}`,
        kind: "section",
        badge: `Kapittel ${ch.number}`,
        title: sec.heading,
        body: sec.body,
        tab: "portal",
        targetId: `sec-${ch.id}-${sec.id}`,
      });
    }

    for (const rule of ch.rules) {
      entries.push({
        id: `sr-rule-${ch.id}-${rule.id}`,
        kind: "rule",
        badge: `Regel · Kap. ${ch.number}`,
        title: rule.title,
        body: rule.detail,
        tab: "portal",
        targetId: `rule-${ch.id}-${rule.id}`,
      });
    }
  }

  for (const term of portal.glossary.entries) {
    entries.push({
      id: `sr-term-${term.id}`,
      kind: "glossary",
      badge: "Ordliste",
      title: term.term,
      body: term.definition,
      tab: "glossary",
      targetId: `term-${term.id}`,
    });
  }

  for (const page of portal.appendices.surfaces.pages) {
    entries.push({
      id: `sr-app-a-page-${page.href}`,
      kind: "appendix-a",
      badge: "Vedlegg A",
      title: `${page.label} (${page.href})`,
      body: `Seksjon ${page.section}, modul ${page.module ?? "kjerne"}, snarvei ${page.goKey ? `g ${page.goKey}` : "ingen"}, observer ${page.observerScope}`,
      tab: "appendices",
      targetId: "appendix-a",
    });
  }

  for (const op of portal.appendices.surfaces.operations) {
    entries.push({
      id: `sr-app-a-op-${op.id}`,
      kind: "appendix-a",
      badge: "Vedlegg A · API",
      title: `${op.method} ${op.path}`,
      body: `${op.id} (${op.module}): ${op.summary}`,
      tab: "appendices",
      targetId: "appendix-a",
    });
  }

  for (const job of portal.appendices.jobs.jobs) {
    entries.push({
      id: `sr-app-b-job-${job.id}`,
      kind: "appendix-b",
      badge: "Vedlegg B · Jobb",
      title: job.title,
      body: `${job.id} (${job.executor}), plan ${job.schedule ?? job.cadence}, status ${job.state}`,
      tab: "appendices",
      targetId: "appendix-b",
    });
  }

  for (const tool of portal.appendices.tools.tools) {
    entries.push({
      id: `sr-app-c-tool-${tool.name}`,
      kind: "appendix-c",
      badge: "Vedlegg C · CLI",
      title: tool.name,
      body: `${tool.file}: ${tool.description}`,
      tab: "appendices",
      targetId: "appendix-c",
    });
  }

  for (const target of portal.appendices.tools.makeTargets) {
    entries.push({
      id: `sr-app-c-make-${target.target}`,
      kind: "appendix-c",
      badge: "Vedlegg C · Make",
      title: `make ${target.target}`,
      body: target.description,
      tab: "appendices",
      targetId: "appendix-c",
    });
  }

  for (const mcp of portal.appendices.extensions.mcpTools) {
    entries.push({
      id: `sr-app-d-mcp-${mcp.name}`,
      kind: "appendix-d",
      badge: "Vedlegg D · MCP",
      title: mcp.name,
      body: `${mcp.module}: ${mcp.description}`,
      tab: "appendices",
      targetId: "appendix-d",
    });
  }

  for (const skill of portal.appendices.extensions.skills) {
    entries.push({
      id: `sr-app-d-skill-${skill.name}`,
      kind: "appendix-d",
      badge: "Vedlegg D · Skill",
      title: skill.name,
      body: skill.description,
      tab: "appendices",
      targetId: "appendix-d",
    });
  }

  for (const hook of portal.appendices.extensions.hooks) {
    entries.push({
      id: `sr-app-d-hook-${hook.file}`,
      kind: "appendix-d",
      badge: "Vedlegg D · Hook",
      title: hook.name,
      body: `${hook.file}: ${hook.description}`,
      tab: "appendices",
      targetId: "appendix-d",
    });
  }

  if (wikiIndex) {
    const docRoot = wikiIndex.tree.find((n) => n.label.toLowerCase() === "documentation");
    const leaves = flattenWikiTree(docRoot?.children).filter((n) => Boolean(n.slug));
    const seenSlugs = new Set<string>();
    for (const leaf of leaves) {
      if (!leaf.slug || seenSlugs.has(leaf.slug)) continue;
      seenSlugs.add(leaf.slug);
      entries.push({
        id: `sr-wiki-${leaf.slug}`,
        kind: "wiki",
        badge: "Wiki",
        title: leaf.label,
        body: `Markdown-dokument (${leaf.slug}) i dokumentasjonsbiblioteket.`,
        tab: "wiki",
        href: wikiPageUrl(leaf.category ?? "system-doc", leaf.slug),
      });
    }
  }

  return entries;
}

/** Score and filter portal entries using Norwegian-aware normalization (æ/ø/å preserved). */
export function searchDocsPortal(
  entries: readonly DocsSearchEntry[],
  rawQuery: string,
  limit = 14,
): DocsSearchHit[] {
  const q = normalizeSearchText(rawQuery).trim();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const hits: DocsSearchHit[] = [];

  for (const entry of entries) {
    const normTitle = normalizeSearchText(entry.title);
    const normBody = normalizeSearchText(entry.body);
    const normBadge = normalizeSearchText(entry.badge);
    const combined = `${normTitle} ${normBody} ${normBadge}`;

    let allPresent = true;
    for (const term of terms) {
      if (!combined.includes(term)) {
        allPresent = false;
        break;
      }
    }
    if (!allPresent) continue;

    let score = 30;
    if (normTitle === q) score = 100;
    else if (normTitle.startsWith(q)) score = 80;
    else if (terms.every((t) => normTitle.includes(t))) score = 60;
    else if (terms.some((t) => normTitle.includes(t))) score = 45;

    if (entry.kind === "chapter" || entry.kind === "glossary") {
      score += 8;
    }

    hits.push({
      entry,
      score,
      snippet: buildSearchExcerpt(entry.body, rawQuery, 180),
    });
  }

  hits.sort((a, b) => b.score - a.score || NB_COLLATOR.compare(a.entry.title, b.entry.title));
  return hits.slice(0, Math.max(1, limit));
}

/** Build hierarchical module -> pages/operations nodes for <TreeTable /> in Appendices A-D. */
export function buildModuleSurfaceTree(
  portal: DocsPortalPayload,
): TreeTableNode<ModuleTreeRowData>[] {
  const { modules, pages, operations } = portal.appendices.surfaces;

  const moduleEnabled = new Map<string, boolean>();
  for (const mod of modules) {
    moduleEnabled.set(mod.name, mod.enabled);
  }

  const pagesByModule = new Map<string, AppendixPageRow[]>();
  for (const page of pages) {
    const key = page.module ?? "kjerne";
    const list = pagesByModule.get(key);
    if (list) list.push(page);
    else pagesByModule.set(key, [page]);
    if (!moduleEnabled.has(key)) {
      moduleEnabled.set(key, key === "kjerne" ? true : page.enabled);
    }
  }

  const opsByModule = new Map<string, AppendixOperationRow[]>();
  for (const op of operations) {
    const key = op.module || "kjerne";
    const list = opsByModule.get(key);
    if (list) list.push(op);
    else opsByModule.set(key, [op]);
    if (!moduleEnabled.has(key)) {
      moduleEnabled.set(key, true);
    }
  }

  const allModuleNames = Array.from(moduleEnabled.keys()).sort((a, b) => {
    if (a === "kjerne") return -1;
    if (b === "kjerne") return 1;
    const aItems = (pagesByModule.get(a)?.length ?? 0) + (opsByModule.get(a)?.length ?? 0);
    const bItems = (pagesByModule.get(b)?.length ?? 0) + (opsByModule.get(b)?.length ?? 0);
    if (aItems > 0 && bItems === 0) return -1;
    if (aItems === 0 && bItems > 0) return 1;
    return NB_COLLATOR.compare(a, b);
  });

  let defaultExpandedCount = 0;
  const nodes: TreeTableNode<ModuleTreeRowData>[] = allModuleNames.map((modName) => {
    const modPages = [...(pagesByModule.get(modName) ?? [])].sort((a, b) =>
      NB_COLLATOR.compare(a.label, b.label),
    );
    const modOps = [...(opsByModule.get(modName) ?? [])].sort((a, b) =>
      NB_COLLATOR.compare(a.id, b.id),
    );

    const children: TreeTableNode<ModuleTreeRowData>[] = [
      ...modPages.map((page) => ({
        id: `mod-${modName}-page-${page.href}-${page.section}`,
        label: <span className="text-[13px] text-ink-1 break-words">{page.label}</span>,
        kind: "item" as const,
        data: {
          kind: "page" as const,
          enabled: page.enabled,
          href: page.href,
          section: page.section,
          goKey: page.goKey,
        },
      })),
      ...modOps.map((op) => ({
        id: `mod-${modName}-op-${op.id}`,
        label: <span className="mono text-[12px] text-ink-1 break-words">{op.id}</span>,
        kind: "item" as const,
        data: {
          kind: "operation" as const,
          method: op.method,
          path: op.path,
          scope: op.scope,
          confirm: op.confirm,
          summary: op.summary,
        },
      })),
    ];

    const shouldExpand = children.length > 0 && defaultExpandedCount < 2;
    if (shouldExpand) defaultExpandedCount += 1;

    const sections = Array.from(new Set(modPages.map((p) => p.section))).join(", ");
    const summary =
      children.length === 0
        ? "Bakgrunns- eller hjelpemodul uten egne registrerte sider"
        : sections
          ? `Seksjon: ${sections}`
          : "Registrerte API-operasjoner";

    return {
      id: `mod-${modName}`,
      label: <span className="mono text-[12px] font-medium text-ink-1 break-words">{modName}</span>,
      kind: "group",
      defaultExpanded: shouldExpand,
      data: {
        kind: "module",
        enabled: moduleEnabled.get(modName) ?? false,
        pageCount: modPages.length,
        operationCount: modOps.length,
        summary,
      },
      children: children.length > 0 ? children : undefined,
    };
  });

  if (nodes.length > 0) {
    nodes.push({
      id: "mod-tree-total",
      label: <span className="text-[13px] font-medium text-ink-1">Totalt i moduloversikten</span>,
      kind: "total",
      data: {
        kind: "total",
        moduleCount: portal.appendices.surfaces.counts.totalModules,
        enabledModuleCount: portal.appendices.surfaces.counts.enabledModules,
        pageCount: pages.length,
        operationCount: operations.length,
      },
    });
  }

  return nodes;
}

/* ── Small presentational helpers ── */

function HighlightedText({ text, query }: { text: string; query: string }) {
  const parts = highlightParts(text, query);
  return (
    <>
      {parts.map((part, idx) =>
        part.match ? (
          <mark
            key={idx}
            className="px-0.5 rounded-[4px] bg-[color:var(--primary-soft)] text-ink-1 border border-[color:var(--primary)]"
          >
            {part.text}
          </mark>
        ) : (
          <span key={idx}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** Renders inline backtick spans cleanly without HTML parsing or regex traps. */
function ProseText({ text, className }: { text: string; className?: string }) {
  const segments = text.split("`");
  return (
    <span className={className}>
      {segments.map((segment, idx) =>
        idx % 2 === 1 ? (
          <code
            key={idx}
            className="mono text-[12px] px-1.5 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1 break-words"
          >
            {segment}
          </code>
        ) : (
          <span key={idx}>{segment}</span>
        ),
      )}
    </span>
  );
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "Ikke registrert";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("nb-NO", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function foundHighlightClass(active: boolean): string {
  return active
    ? "is-found border-[color:var(--primary)] bg-[color:var(--primary-soft)] outline outline-2 outline-[color:var(--primary)] outline-offset-2"
    : "";
}

/* ── Main DocsPortalView component ── */

export interface DocsPortalViewProps {
  portal: DocsPortalPayload;
  wikiIndex: WikiIndexPayload | null;
  initialTab?: PortalTabId;
  refreshing: boolean;
  requestingUpdate: boolean;
  updateFeedback: RequestUpdateApiResponse | null;
  actionError: string | null;
  onRefresh: () => void;
  onRequestUpdate: () => void;
}

export function DocsPortalView({
  portal,
  wikiIndex,
  initialTab = "portal",
  refreshing,
  requestingUpdate,
  updateFeedback,
  actionError,
  onRefresh,
  onRequestUpdate,
}: DocsPortalViewProps) {
  const router = useRouter();
  const { isLocked } = useObserverMode();

  const [activeTab, setActiveTab] = useState<PortalTabId>(initialTab);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedHitIdx, setSelectedHitIdx] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [glossaryQuery, setGlossaryQuery] = useState("");
  const [foundId, setFoundId] = useState<string | null>(null);
  const [nowMinute, setNowMinute] = useState<number | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const foundTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const updateNow = () => {
      const d = new Date();
      setNowMinute(d.getHours() * 60 + d.getMinutes());
    };
    updateNow();
    const interval = window.setInterval(updateNow, 60_000);
    return () => window.clearInterval(interval);
  }, []);

  useEffect(() => {
    return () => {
      if (foundTimerRef.current) clearTimeout(foundTimerRef.current);
    };
  }, []);

  // Build maps for fast lookup
  const driftByChapterId = useMemo(() => {
    const map = new Map<string, ChapterDriftEntry>();
    for (const entry of portal.drift.chapters) {
      map.set(entry.id, entry);
    }
    return map;
  }, [portal.drift.chapters]);

  const chapterById = useMemo(() => {
    const map = new Map(portal.chapters.map((ch) => [ch.id, ch]));
    return map;
  }, [portal.chapters]);

  const glossaryById = useMemo(() => {
    const map = new Map(portal.glossary.entries.map((e) => [e.id, e]));
    return map;
  }, [portal.glossary.entries]);

  // Register live scrollspy sections with AppHeader <SideSubnav />
  const subnavSections = useMemo<SideSubnavItem[]>(() => {
    if (activeTab === "portal") {
      return [
        { id: "docs-status", label: "Ferskhet" },
        ...portal.chapters.map((ch) => ({
          id: `chapter-${ch.id}`,
          label: `${ch.number} ${ch.title}`,
        })),
      ];
    }
    if (activeTab === "appendices") {
      return [
        { id: "appendix-a", label: "Vedlegg A: Sider og API" },
        { id: "appendix-b", label: "Vedlegg B: Jobber" },
        { id: "appendix-c", label: "Vedlegg C: CLI og Make" },
        { id: "appendix-d", label: "Vedlegg D: MCP og hooks" },
      ];
    }
    if (activeTab === "glossary") {
      return [{ id: "glossary-top", label: `Ordliste (${portal.glossary.entries.length})` }];
    }
    return [
      { id: "wiki-start", label: "Start her" },
      { id: "wiki-sections", label: "Seksjoner" },
      { id: "wiki-recent", label: "Sist oppdatert" },
    ];
  }, [activeTab, portal.chapters, portal.glossary.entries.length]);

  usePageSections(subnavSections);

  // Full-text inline search index and results
  const searchEntries = useMemo(
    () => buildDocsSearchIndex(portal, wikiIndex),
    [portal, wikiIndex],
  );

  const searchHits = useMemo(
    () => searchDocsPortal(searchEntries, searchQuery, 14),
    [searchEntries, searchQuery],
  );

  useEffect(() => {
    setSelectedHitIdx(0);
  }, [searchQuery]);

  // Jump to an anchor element across tabs and apply 2.4s `.is-found` highlight
  const jumpToTarget = useCallback(
    (tab: PortalTabId, targetId: string) => {
      if (foundTimerRef.current) {
        clearTimeout(foundTimerRef.current);
        foundTimerRef.current = null;
      }

      if (activeTab !== tab) {
        setActiveTab(tab);
      }

      const activate = () => {
        const el = document.getElementById(targetId);
        if (!el) return;
        const behavior: ScrollBehavior = getMotion() === "off" ? "auto" : "smooth";
        el.scrollIntoView({ behavior, block: "center" });
        el.classList.add("is-found");
        setFoundId(targetId);

        foundTimerRef.current = setTimeout(() => {
          el.classList.remove("is-found");
          setFoundId((current) => (current === targetId ? null : current));
          foundTimerRef.current = null;
        }, 2400);
      };

      // Allow tab content to mount before scrolling
      requestAnimationFrame(() => {
        requestAnimationFrame(activate);
      });
    },
    [activeTab],
  );

  const handleActivateHit = useCallback(
    (hit: DocsSearchHit) => {
      setSearchOpen(false);
      if (hit.entry.href) {
        const dest = safeLocalUrl(hit.entry.href, "/docs");
        router.push(dest);
        return;
      }
      if (hit.entry.targetId) {
        jumpToTarget(hit.entry.tab, hit.entry.targetId);
      }
    },
    [jumpToTarget, router],
  );

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      if (searchQuery) {
        setSearchQuery("");
        setSearchOpen(false);
      } else {
        searchInputRef.current?.blur();
      }
      return;
    }
    if (!searchOpen || searchHits.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedHitIdx((prev) => (prev + 1) % searchHits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedHitIdx((prev) => (prev - 1 + searchHits.length) % searchHits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = searchHits[selectedHitIdx] ?? searchHits[0];
      if (chosen) handleActivateHit(chosen);
    }
  };

  // Filtered and sorted glossary
  const sortedGlossary = useMemo(() => {
    const sorted = [...portal.glossary.entries].sort((a, b) =>
      NB_COLLATOR.compare(a.term, b.term),
    );
    const q = normalizeSearchText(glossaryQuery).trim();
    if (!q) return sorted;
    const terms = q.split(/\s+/).filter(Boolean);
    return sorted.filter((entry) => {
      const hay = normalizeSearchText(`${entry.term} ${entry.definition} ${entry.id}`);
      return terms.every((t) => hay.includes(t));
    });
  }, [portal.glossary.entries, glossaryQuery]);

  // Day schedule rows for Vedlegg B
  const dayScheduleRows = useMemo(() => buildDayScheduleRows(portal), [portal]);

  // 4-step documentation update progress
  const progressSteps = useMemo(() => buildUpdateProgressSteps(portal), [portal]);

  // Drift status summary styling
  const overallDriftDim: Dim =
    portal.drift.missingSourceChapters > 0
      ? "err"
      : portal.drift.driftedChapters > 0
        ? "warn"
        : "ok";

  const staleDriftEntries = useMemo(
    () => portal.drift.chapters.filter((ch) => ch.status !== "fresh"),
    [portal.drift.chapters],
  );

  // Export data for <ExportMenu />
  const chapterExportRows = useMemo(
    () =>
      portal.chapters.map((ch) => {
        const d = driftByChapterId.get(ch.id);
        return {
          nummer: ch.number,
          kapittel: ch.title,
          del: ch.partId,
          status: d ? driftStatusMeta(d.status).label : "Ukjent",
          kildefiler: d?.sourceFileCount ?? ch.sources.length,
          seksjoner: ch.sections.length,
          regler: ch.rules.length,
          hash: d ? d.currentHash.slice(0, 12) : "",
        };
      }),
    [portal.chapters, driftByChapterId],
  );

  const chapterExportCols = useMemo(
    () => [
      { key: "nummer", label: "Nummer" },
      { key: "kapittel", label: "Kapittel" },
      { key: "del", label: "Del" },
      { key: "status", label: "Ferskhet" },
      { key: "kildefiler", label: "Kildefiler" },
      { key: "seksjoner", label: "Seksjoner" },
      { key: "regler", label: "Regler" },
      { key: "hash", label: "SHA-256" },
    ],
    [],
  );

  // Hierarchical module -> pages/operations tree for Vedlegg A (F-033)
  const moduleTreeNodes = useMemo(() => buildModuleSurfaceTree(portal), [portal]);

  const moduleTreeColumns = useMemo<TreeTableColumn<ModuleTreeRowData>[]>(
    () => [
      {
        id: "type",
        label: "Type",
        render: (node) => {
          const d = node.data;
          if (!d) return null;
          if (d.kind === "module") return <Pill>Modul</Pill>;
          if (d.kind === "page") return <Pill>Side</Pill>;
          if (d.kind === "operation") return <Pill>{`API · ${d.method ?? "GET"}`}</Pill>;
          return <span className="mono text-[12px] text-ink-3">Sum</span>;
        },
      },
      {
        id: "route",
        label: "Rute / endepunkt",
        render: (node) => {
          const d = node.data;
          if (!d) return null;
          if (d.kind === "module") {
            return (
              <span className="mono text-[12px] text-ink-3 tabular-nums">
                {`${d.pageCount ?? 0} sider · ${d.operationCount ?? 0} API`}
              </span>
            );
          }
          if (d.kind === "page") {
            const href = d.href ?? "/docs";
            return d.enabled ? (
              <Link
                href={safeLocalUrl(href, "/docs")}
                className="mono text-[12px] text-ink-1 underline decoration-line-3 underline-offset-[3px] hover:decoration-[color:var(--primary)] break-words"
              >
                {href}
              </Link>
            ) : (
              <span className="mono text-[12px] text-ink-3 break-words">{href}</span>
            );
          }
          if (d.kind === "operation") {
            return <span className="mono text-[12px] text-ink-2 break-words">{d.path}</span>;
          }
          return (
            <span className="mono text-[12px] text-ink-2 tabular-nums">
              {`${d.pageCount ?? 0} sider · ${d.operationCount ?? 0} API`}
            </span>
          );
        },
      },
      {
        id: "detail",
        label: "Detaljer",
        render: (node) => {
          const d = node.data;
          if (!d) return null;
          if (d.kind === "page") {
            return (
              <span className="mono text-[12px] text-ink-2 break-words">
                {`${d.section ?? ""}${d.goKey ? ` · g ${d.goKey}` : ""}`}
              </span>
            );
          }
          if (d.kind === "total") {
            return (
              <span className="mono text-[12px] text-ink-2 tabular-nums">
                {`${d.enabledModuleCount ?? 0}/${d.moduleCount ?? 0} aktive moduler`}
              </span>
            );
          }
          return <span className="text-[13px] text-ink-2 break-words">{d.summary ?? ""}</span>;
        },
      },
      {
        id: "status",
        label: "Status / omfang",
        align: "right",
        render: (node) => {
          const d = node.data;
          if (!d) return null;
          if (d.kind === "module" || d.kind === "page") {
            return (
              <StatusBadge dim={d.enabled ? "ok" : "neutral"}>
                {d.enabled ? "Aktiv" : "Avslått"}
              </StatusBadge>
            );
          }
          if (d.kind === "operation") {
            return (
              <StatusBadge dim={d.confirm ? "warn" : d.scope === "write" ? "blue" : "ok"}>
                {d.confirm ? "Bekreftes" : d.scope === "write" ? "Skriv" : "Les"}
              </StatusBadge>
            );
          }
          return (
            <span className="mono text-[12px] text-ink-2 tabular-nums">
              {`${(d.pageCount ?? 0) + (d.operationCount ?? 0)} elementer`}
            </span>
          );
        },
      },
    ],
    [],
  );

  // DataTable column schemas for Appendices A, B, C, D
  const pageColumns = useMemo<DataTableColumn<AppendixPageRow>[]>(
    () => [
      {
        id: "label",
        label: "Side",
        sortType: "text",
        render: (row) =>
          row.enabled ? (
            <Link
              href={safeLocalUrl(row.href, "/docs")}
              className="text-ink-1 underline decoration-line-3 underline-offset-[3px] hover:decoration-[color:var(--primary)] break-words"
            >
              {row.label}
            </Link>
          ) : (
            <span className="text-ink-3 break-words">{row.label}</span>
          ),
      },
      {
        id: "href",
        label: "Rute",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2 break-words">{row.href}</span>,
      },
      {
        id: "section",
        label: "Seksjon",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2">{row.section}</span>,
      },
      {
        id: "module",
        label: "Modul",
        sortType: "text",
        accessor: (row) => row.module ?? "kjerne",
        render: (row) => (
          <span className="mono text-[12px] text-ink-2">{row.module ?? "kjerne"}</span>
        ),
      },
      {
        id: "goKey",
        label: "Snarvei",
        sortType: "text",
        accessor: (row) => (row.goKey ? `g ${row.goKey}` : ""),
        render: (row) =>
          row.goKey ? (
            <kbd className="shortcut-kbd">{`g ${row.goKey}`}</kbd>
          ) : (
            <span className="mono text-[12px] text-ink-3">Ingen</span>
          ),
      },
      {
        id: "observerScope",
        label: "Observer",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2">{row.observerScope}</span>,
      },
      {
        id: "enabled",
        label: "Status",
        sortType: "text",
        accessor: (row) => (row.enabled ? "Aktiv" : "Avslått"),
        render: (row) => (
          <StatusBadge dim={row.enabled ? "ok" : "neutral"}>
            {row.enabled ? "Aktiv" : "Avslått"}
          </StatusBadge>
        ),
      },
    ],
    [],
  );

  const operationColumns = useMemo<DataTableColumn<AppendixOperationRow>[]>(
    () => [
      {
        id: "id",
        label: "Operasjon",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-1 break-words">{row.id}</span>,
      },
      {
        id: "method",
        label: "Metode",
        sortType: "text",
        render: (row) => <Pill>{row.method}</Pill>,
      },
      {
        id: "path",
        label: "Endepunkt",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2 break-words">{row.path}</span>,
      },
      {
        id: "module",
        label: "Modul",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2">{row.module}</span>,
      },
      {
        id: "scope",
        label: "Omfang",
        sortType: "text",
        render: (row) => (
          <StatusBadge dim={row.confirm ? "warn" : row.scope === "write" ? "blue" : "ok"}>
            {row.confirm ? "Bekreftes" : row.scope === "write" ? "Skriv" : "Les"}
          </StatusBadge>
        ),
      },
      {
        id: "summary",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.summary}</span>,
      },
    ],
    [],
  );

  const jobColumns = useMemo<DataTableColumn<AppendixJobRow>[]>(
    () => [
      {
        id: "title",
        label: "Jobb",
        sortType: "text",
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-ink-1 break-words">{row.title}</div>
            <div className="mono text-[12px] text-ink-3 break-words">{row.id}</div>
          </div>
        ),
      },
      {
        id: "executor",
        label: "Kjører",
        sortType: "text",
        render: (row) => <Pill>{row.executor}</Pill>,
      },
      {
        id: "cadence",
        label: "Tidsplan",
        sortType: "text",
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[13px] text-ink-1 break-words">{row.cadence}</div>
            {row.schedule && (
              <div className="mono text-[12px] text-ink-3 break-words">{row.schedule}</div>
            )}
          </div>
        ),
      },
      {
        id: "state",
        label: "Tilstand",
        sortType: "text",
        render: (row) => (
          <StatusBadge
            dim={
              !row.enabled
                ? "neutral"
                : row.lastResult === "error" || row.consecutiveFailures > 0
                  ? "err"
                  : "ok"
            }
          >
            {!row.enabled
              ? "Pauset"
              : row.lastResult === "error"
                ? `Feil (${row.consecutiveFailures})`
                : row.state}
          </StatusBadge>
        ),
      },
      {
        id: "lastRun",
        label: "Siste kjøring",
        sortType: "date",
        accessor: (row) => row.lastRun ?? "",
        render: (row) => (
          <span className="mono text-[12px] text-ink-2">
            {row.lastRun ? formatDateTime(row.lastRun) : "Ikke kjørt"}
          </span>
        ),
      },
    ],
    [],
  );

  const toolColumns = useMemo<DataTableColumn<AppendixToolRow>[]>(
    () => [
      {
        id: "name",
        label: "Verktøy",
        sortType: "text",
        render: (row) => <span className="text-[13px] font-medium text-ink-1">{row.name}</span>,
      },
      {
        id: "file",
        label: "Fil",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2 break-words">{row.file}</span>,
      },
      {
        id: "description",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.description}</span>,
      },
    ],
    [],
  );

  const makeColumns = useMemo<DataTableColumn<AppendixMakeTargetRow>[]>(
    () => [
      {
        id: "target",
        label: "Mål",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-1">{`make ${row.target}`}</span>,
      },
      {
        id: "description",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.description}</span>,
      },
    ],
    [],
  );

  const mcpColumns = useMemo<DataTableColumn<AppendixMcpToolRow>[]>(
    () => [
      {
        id: "name",
        label: "MCP-verktøy",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-1 break-words">{row.name}</span>,
      },
      {
        id: "module",
        label: "Modul",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2">{row.module}</span>,
      },
      {
        id: "write",
        label: "Type",
        sortType: "text",
        accessor: (row) => (row.write ? "Skriv" : "Les"),
        render: (row) => (
          <StatusBadge dim={row.write ? "warn" : "ok"}>
            {row.write ? "Skriv" : "Les"}
          </StatusBadge>
        ),
      },
      {
        id: "description",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.description}</span>,
      },
    ],
    [],
  );

  const skillColumns = useMemo<DataTableColumn<AppendixSkillRow>[]>(
    () => [
      {
        id: "name",
        label: "Skill",
        sortType: "text",
        render: (row) => <span className="text-[13px] font-medium text-ink-1 break-words">{row.name}</span>,
      },
      {
        id: "description",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.description}</span>,
      },
    ],
    [],
  );

  const hookColumns = useMemo<DataTableColumn<AppendixHookRow>[]>(
    () => [
      {
        id: "name",
        label: "Hook",
        sortType: "text",
        render: (row) => <span className="text-[13px] font-medium text-ink-1 break-words">{row.name}</span>,
      },
      {
        id: "file",
        label: "Fil",
        sortType: "text",
        render: (row) => <span className="mono text-[12px] text-ink-2 break-words">{row.file}</span>,
      },
      {
        id: "description",
        label: "Beskrivelse",
        sortType: "text",
        render: (row) => <span className="text-[13px] text-ink-2 break-words">{row.description}</span>,
      },
    ],
    [],
  );

  const tabs = useMemo<TabSpec<PortalTabId>[]>(
    () => [
      { id: "portal", label: "Portal", badge: portal.chapters.length },
      { id: "appendices", label: "Vedlegg A til D", badge: 4 },
      { id: "glossary", label: "Ordliste", badge: portal.glossary.entries.length },
      {
        id: "wiki",
        label: "Wiki-bibliotek",
        badge: wikiIndex?.stats.totalSystem,
      },
    ],
    [portal.chapters.length, portal.glossary.entries.length, wikiIndex?.stats.totalSystem],
  );

  // Wiki library helpers (preserves F-007 Start Here & section cards)
  const wikiLibrary = useMemo(() => {
    if (!wikiIndex) return null;
    const documentationNode =
      wikiIndex.tree.find((n) => n.label.toLowerCase() === "documentation") ?? null;
    const groups = documentationNode?.children ?? [];
    const leaves = flattenWikiTree(groups).filter((n) => Boolean(n.slug));
    const slugToNode = new Map<string, WikiTreeNode>();
    for (const leaf of leaves) {
      if (leaf.slug) slugToNode.set(leaf.slug, leaf);
    }
    const startHere = START_HERE_SLUGS.flatMap((entry) => {
      const node = slugToNode.get(entry.slug);
      if (!node) return [];
      return [
        {
          slug: entry.slug,
          tagline: entry.tagline,
          title: node.label,
          category: node.category,
        },
      ];
    });
    return { groups, startHere, recentChanges: wikiIndex.recentChanges };
  }, [wikiIndex]);

  const activeWish = updateFeedback?.wish ?? portal.updateStatus.openWish;

  return (
    <PageShell>
      {/* Top PageHeader with ExportMenu, /docs/print and optional /api/docs/pdf */}
      <PageHeader
        art="docs"
        title={portal.manifest.title}
        subtitle={portal.manifest.subtitle}
        help="Levende dokumentasjon med SHA-256 kildekontroll, 7 datadrevne systemfigurer, 4 autogenererte vedlegg, ordliste og rått Markdown-bibliotek."
        techTitle="LifeOS Dokumentasjonsportal"
        techEyebrow="Levende dokumentasjon"
        techSections={PORTAL_TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <ExportMenu
              filename="lifeos-dokumentasjonsportal"
              title={portal.manifest.title}
              columns={chapterExportCols}
              rows={chapterExportRows}
              onPrint={() => router.push("/docs/print")}
            />
            <Link
              href="/docs/print"
              className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[34px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
            >
              <Printer className="w-3.5 h-3.5 text-ink-2 shrink-0" strokeWidth={1.5} />
              <span>Utskriftsvisning</span>
            </Link>
            {portal.pdfAvailable && !isLocked ? (
              <a
                href="/api/docs/pdf"
                className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[34px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 hover:bg-[color:var(--surface-subtle)] no-underline"
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                <span>Last ned PDF</span>
              </a>
            ) : (
              <Link
                href="/docs/print"
                className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[34px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 no-underline"
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                <span>Lagre som PDF</span>
              </Link>
            )}
          </div>
        }
      />

      {/* Inline Full-Text Search Bar (F-108: focused via `/`, Norwegian diacritic folding, 180-char <mark> excerpts) */}
      <div className="relative print-hidden">
        <label htmlFor="docs-portal-search" className="sr-only">
          Søk i dokumentasjonsportalen
        </label>
        <div className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] focus-within:border-[color:var(--primary)]">
          <Search className="w-4 h-4 text-ink-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <input
            ref={searchInputRef}
            id="docs-portal-search"
            type="search"
            data-page-search=""
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setSearchOpen(true);
            }}
            onFocus={() => {
              if (searchQuery.trim()) setSearchOpen(true);
            }}
            onKeyDown={handleSearchKeyDown}
            placeholder="Søk på tvers av kapitler, regler, ordliste, vedlegg A til D og wiki…"
            aria-label="Søk på tvers av kapitler, regler, ordliste, vedlegg og wiki"
            aria-expanded={searchOpen && searchQuery.trim().length > 0}
            aria-controls="docs-search-results"
            className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[14px] text-ink-1 placeholder:text-ink-3"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setSearchOpen(false);
                searchInputRef.current?.focus();
              }}
              aria-label="Tøm søkefelt"
              className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] border border-transparent hover:border-[color:var(--border)] text-ink-3 hover:text-ink-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          ) : (
            <kbd className="shortcut-kbd" aria-hidden="true">
              /
            </kbd>
          )}
        </div>

        {searchOpen && searchQuery.trim().length > 0 && (
          <div
            id="docs-search-results"
            role="listbox"
            aria-label="Søketreff i dokumentasjonsportalen"
            className="mt-2 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-[color:var(--border)] bg-[color:var(--surface-subtle)] mono text-[12px] text-ink-2">
              <output aria-live="polite">
                {searchHits.length === 0
                  ? "Ingen treff i dokumentasjonsportalen."
                  : `${searchHits.length} treff (piltaster og Enter for å hoppe)`}
              </output>
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="mono text-[12px] text-ink-3 hover:text-ink-1 cursor-pointer"
              >
                Lukk (Esc)
              </button>
            </div>

            {searchHits.length > 0 && (
              <ul className="divide-y divide-[color:var(--border)] max-h-[380px] overflow-y-auto">
                {searchHits.map((hit, idx) => {
                  const isSelected = idx === selectedHitIdx;
                  return (
                    <li key={hit.entry.id} role="option" aria-selected={isSelected}>
                      <button
                        type="button"
                        onClick={() => handleActivateHit(hit)}
                        onMouseEnter={() => setSelectedHitIdx(idx)}
                        className={cn(
                          "w-full text-left px-4 py-3 flex flex-col gap-1 cursor-pointer transition-colors",
                          isSelected
                            ? "bg-[color:var(--primary-soft)]"
                            : "bg-transparent hover:bg-[color:var(--surface-subtle)]",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[14px] font-medium text-ink-1 break-words">
                            <HighlightedText text={hit.entry.title} query={searchQuery} />
                          </span>
                          <Pill>{hit.entry.badge}</Pill>
                        </div>
                        <p className="text-[13px] text-ink-2 leading-relaxed break-words">
                          <HighlightedText text={hit.snippet} query={searchQuery} />
                        </p>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* SHA-256 Freshness Status Bar & 4-Step Update Workflow (F-109, F-111) */}
      <section id="docs-status" aria-label="Ferskhet og oppdateringsflyt">
        <Panel className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge dim={overallDriftDim}>{portal.drift.summaryText}</StatusBadge>
                <AiUse usesAi={false} label="Uten AI" />
                {portal.drift.commit && (
                  <Pill title="Stemplet git-commit">
                    {`Commit ${portal.drift.commit.slice(0, 12)}`}
                  </Pill>
                )}
              </div>
              <p className="mono text-[12px] text-ink-3 break-words">
                {portal.drift.stampedAt
                  ? `Sist stemplet ${formatDateTime(portal.drift.stampedAt)} · Kontrollert ${formatDateTime(portal.generatedAt)}`
                  : `Ikke stemplet ennå · Kontrollert ${formatDateTime(portal.generatedAt)}`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 print-hidden">
              <button
                type="button"
                disabled={refreshing}
                onClick={onRefresh}
                className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw
                  className={cn("w-3.5 h-3.5 shrink-0", refreshing && "animate-spin")}
                  strokeWidth={1.5}
                />
                <span>{refreshing ? "Sjekker…" : "Sjekk ferskhet nå"}</span>
              </button>

              {!isLocked && (
                <button
                  type="button"
                  disabled={requestingUpdate}
                  onClick={onRequestUpdate}
                  className="inline-flex items-center gap-2 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 hover:bg-[color:var(--surface-subtle)] disabled:opacity-50 cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>
                    {requestingUpdate
                      ? "Bestiller…"
                      : activeWish
                        ? `Åpen oppgave (${activeWish.publicId})`
                        : "Bestill oppdatering"}
                  </span>
                </button>
              )}
            </div>
          </div>

          {actionError && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-[10px] border border-[color:var(--err)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-1"
            >
              {actionError}
            </div>
          )}

          {activeWish && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface-subtle)]"
            >
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-1 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-ink-2 shrink-0" strokeWidth={1.5} />
                <span className="break-words">
                  {updateFeedback
                    ? updateFeedback.created
                      ? `Oppdateringsoppgave ${activeWish.publicId} er opprettet.`
                      : `Eksisterende oppdateringsoppgave ${activeWish.publicId} er allerede åpen (idempotent).`
                    : `Aktiv dokumentasjonsoppgave ${activeWish.publicId} (${wishStatusLabel(activeWish.status)}).`}
                </span>
              </div>
              <Link
                href={safeLocalUrl(activeWish.href, "/wishes")}
                className="inline-flex items-center gap-1.5 mono text-[12px] text-ink-1 underline decoration-line-3 underline-offset-[3px] hover:decoration-[color:var(--primary)] shrink-0"
              >
                <span>Åpne i /wishes</span>
                <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.5} />
              </Link>
            </div>
          )}

          {/* 4-step update workflow indicator */}
          <FigureSteps
            bare
            steps={progressSteps}
            ariaLabel="Firestegs fremdrift for dokumentasjonsoppdatering"
          />

          {/* Collapsible drift detail list & update history */}
          <details className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]">
            <summary className="px-3.5 py-2.5 mono text-[12px] text-ink-2 cursor-pointer select-none flex flex-wrap items-center justify-between gap-2">
              <span>
                {staleDriftEntries.length > 0
                  ? `Vis driftliste (${staleDriftEntries.length} kapittel med avvik av ${portal.drift.totalChapters})`
                  : `Vis SHA-256 fingeravtrykk for alle ${portal.drift.totalChapters} kapitler`}
              </span>
              <span className="text-ink-3">Klikk for detaljer</span>
            </summary>

            <div className="px-3.5 pb-3.5 pt-2 border-t border-[color:var(--border)] space-y-3">
              <div className="divide-y divide-[color:var(--border)]">
                {portal.drift.chapters.map((entry) => {
                  const meta = driftStatusMeta(entry.status);
                  return (
                    <div
                      key={entry.id}
                      className="py-2.5 flex flex-wrap items-start justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <button
                          type="button"
                          onClick={() => jumpToTarget("portal", `chapter-${entry.id}`)}
                          className="text-left text-[13px] font-medium text-ink-1 hover:underline cursor-pointer break-words"
                        >
                          {`${entry.number} ${entry.title}`}
                        </button>
                        <div className="mono text-[12px] text-ink-3 break-words">
                          {`${entry.sourceFileCount} kildefiler · gjeldende ${entry.currentHash.slice(0, 12)}`}
                          {entry.stampedHash
                            ? ` · stemplet ${entry.stampedHash.slice(0, 12)}`
                            : " · ikke stemplet"}
                        </div>
                        {entry.missingSources.length > 0 && (
                          <div className="mono text-[12px] text-ink-1 break-words">
                            {`Manglende kildefiler: ${entry.missingSources.join(", ")}`}
                          </div>
                        )}
                      </div>
                      <StatusBadge dim={meta.dim}>{meta.label}</StatusBadge>
                    </div>
                  );
                })}
              </div>

              {portal.updateStatus.history.length > 0 && (
                <div className="pt-2 border-t border-[color:var(--border)]">
                  <div className="label-caps mb-2">Tidligere dokumentasjonsoppdateringer</div>
                  <div className="flex flex-wrap gap-2">
                    {portal.updateStatus.history.map((item) => (
                      <Link
                        key={item.id}
                        href={safeLocalUrl(item.href, "/wishes")}
                        className="inline-flex items-center gap-2 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 no-underline"
                      >
                        <span>{item.publicId}</span>
                        <span>{wishStatusLabel(item.status)}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </details>
        </Panel>
      </section>

      {/* Main section tabs: Portal | Vedlegg A til D | Ordliste | Wiki-bibliotek */}
      <TabBar
        tabs={tabs}
        active={activeTab}
        onChange={setActiveTab}
        className="print-hidden"
      />

      {/* TAB 1: PORTAL (5 parts, 7 chapters, 7 data-driven figures) */}
      {activeTab === "portal" && (
        <div className="space-y-8">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatTile
              label="Kapitler"
              value={`${portal.drift.freshChapters}/${portal.drift.totalChapters}`}
              sub="stemmer med koden"
              tip="Antall dokumentasjonskapitler der SHA-256 kildefingeravtrykk samsvarer med state.json."
            />
            <StatTile
              label="Aktive sider"
              value={portal.liveCounts.enabledPages}
              sub={`av ${portal.liveCounts.pages} i manifest`}
              tip="Antall aktiverte sider fra PULSE/lib/nav-manifest.ts."
            />
            <StatTile
              label="Moduler"
              value={`${portal.liveCounts.enabledModules}/${portal.liveCounts.modules}`}
              sub="påslått i Pulse"
              tip="Aktive modulbrytere fra PULSE.toml og PULSE.user.toml."
            />
            <StatTile
              label="Planlagte jobber"
              value={portal.liveCounts.scheduledJobs}
              sub={`${portal.appendices.jobs.counts.scheduledOnDayLine} på døgnlinje`}
              tip="Samlet antall planlagte jobber på tvers av Pulse cron og systemtimere."
            />
          </div>

          {portal.manifest.parts.map((part) => {
            const partChapters = part.chapters
              .map((id) => chapterById.get(id))
              .filter((c): c is NonNullable<typeof c> => Boolean(c));

            return (
              <section key={part.id} className="space-y-5">
                <div className="border-b border-[color:var(--border)] pb-2.5">
                  <div className="label-caps text-ink-3">{part.number}</div>
                  <h2
                    className="text-[20px] font-medium text-ink-1 mt-0.5"
                    style={{ fontFamily: "var(--font-display)" }}
                  >
                    {part.title}
                  </h2>
                  <p className="text-[14px] text-ink-2 mt-1 leading-relaxed">{part.summary}</p>
                </div>

                <div className="space-y-6">
                  {partChapters.map((chapter) => {
                    const drift = driftByChapterId.get(chapter.id);
                    const driftMeta = driftStatusMeta(drift?.status ?? "drifted");
                    const chapterAnchor = `chapter-${chapter.id}`;

                    return (
                      <article
                        key={chapter.id}
                        id={chapterAnchor}
                        className={cn(
                          "rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-5 max-sm:p-4 space-y-5 scroll-mt-6",
                          foundHighlightClass(foundId === chapterAnchor),
                        )}
                      >
                        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[color:var(--line-1)] pb-3.5">
                          <div className="min-w-0 space-y-1">
                            <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                              {`Kapittel ${chapter.number}`}
                            </div>
                            <h3
                              className="text-[20px] font-medium text-ink-1 leading-snug break-words"
                              style={{ fontFamily: "var(--font-display)" }}
                            >
                              {chapter.title}
                            </h3>
                            <p className="text-[14px] text-ink-2 leading-relaxed break-words">
                              {chapter.summary}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <StatusBadge dim={driftMeta.dim}>{driftMeta.label}</StatusBadge>
                            {drift && (
                              <Pill title={`SHA-256: ${drift.currentHash}`}>
                                {`${drift.sourceFileCount} filer`}
                              </Pill>
                            )}
                          </div>
                        </header>

                        {/* Embedded data-driven chapter figure (F-106) */}
                        {chapter.figure && (
                          <DocsFigure
                            figure={chapter.figure}
                            portal={portal}
                            density="screen"
                            nowMinute={nowMinute}
                          />
                        )}

                        {/* Chapter prose sections */}
                        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                          {chapter.sections.map((sec) => {
                            const secAnchor = `sec-${chapter.id}-${sec.id}`;
                            return (
                              <div
                                key={sec.id}
                                id={secAnchor}
                                className={cn(
                                  "rounded-[10px] border border-[color:var(--border)] p-4 space-y-2 min-w-0 scroll-mt-6",
                                  foundHighlightClass(foundId === secAnchor),
                                )}
                              >
                                <h4 className="panel-title text-ink-1 break-words">
                                  {sec.heading}
                                </h4>
                                <p className="text-[14px] text-ink-2 leading-relaxed break-words">
                                  <ProseText text={sec.body} />
                                </p>
                              </div>
                            );
                          })}
                        </div>

                        {/* Chapter rules */}
                        {chapter.rules.length > 0 && (
                          <div className="space-y-2.5">
                            <h4 className="label-caps">Bindende regler</h4>
                            <ul className="grid grid-cols-1 md:grid-cols-3 gap-3">
                              {chapter.rules.map((rule) => {
                                const ruleAnchor = `rule-${chapter.id}-${rule.id}`;
                                return (
                                  <li
                                    key={rule.id}
                                    id={ruleAnchor}
                                    className={cn(
                                      "rounded-[10px] border border-[color:var(--border)] border-l-2 border-l-[color:var(--primary)] p-3.5 space-y-1 min-w-0 scroll-mt-6",
                                      foundHighlightClass(foundId === ruleAnchor),
                                    )}
                                  >
                                    <div className="text-[14px] font-medium text-ink-1 break-words">
                                      {rule.title}
                                    </div>
                                    <p className="text-[13px] text-ink-2 leading-relaxed break-words">
                                      <ProseText text={rule.detail} />
                                    </p>
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        )}

                        {/* Code references */}
                        {chapter.code.length > 0 && (
                          <div className="space-y-2">
                            <h4 className="label-caps">I koden</h4>
                            <div className="rounded-[10px] border border-[color:var(--border)] divide-y divide-[color:var(--border)]">
                              {chapter.code.map((ref) => (
                                <div
                                  key={ref.path}
                                  className="px-3.5 py-2.5 grid grid-cols-1 md:grid-cols-[200px_1fr] gap-1.5 md:gap-4"
                                >
                                  <div className="text-[13px] font-medium text-ink-1 break-words">
                                    {ref.label}
                                  </div>
                                  <div className="min-w-0 space-y-0.5">
                                    <div className="mono text-[12px] text-ink-2 break-words">
                                      {ref.path}
                                    </div>
                                    <div className="text-[13px] text-ink-2 break-words">
                                      <ProseText text={ref.note} />
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Cross-links: pages, wiki docs, glossary terms */}
                        <footer className="pt-2 border-t border-[color:var(--line-1)] flex flex-wrap gap-x-6 gap-y-3">
                          {chapter.pages.length > 0 && (
                            <div className="space-y-1.5 min-w-0">
                              <div className="label-caps text-ink-3">Sider</div>
                              <div className="flex flex-wrap gap-1.5">
                                {chapter.pages.map((href) => (
                                  <Link
                                    key={href}
                                    href={safeLocalUrl(href, "/docs")}
                                    className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
                                  >
                                    {href}
                                  </Link>
                                ))}
                              </div>
                            </div>
                          )}

                          {chapter.docs.length > 0 && (
                            <div className="space-y-1.5 min-w-0">
                              <div className="label-caps text-ink-3">Wiki-dokumenter</div>
                              <div className="flex flex-wrap gap-1.5">
                                {chapter.docs.map((slug) => (
                                  <DocumentLink
                                    key={slug}
                                    href={wikiPageUrl("system-doc", slug)}
                                    label={slug}
                                    fileType="MD"
                                    variant="chip"
                                  />
                                ))}
                              </div>
                            </div>
                          )}

                          {chapter.terms.length > 0 && (
                            <div className="space-y-1.5 min-w-0">
                              <div className="label-caps text-ink-3">Ordliste</div>
                              <div className="flex flex-wrap gap-1.5">
                                {chapter.terms.map((termId) => {
                                  const term = glossaryById.get(termId);
                                  return (
                                    <button
                                      key={termId}
                                      type="button"
                                      onClick={() => jumpToTarget("glossary", `term-${termId}`)}
                                      className="px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                                    >
                                      {term?.term ?? termId}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </footer>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* TAB 2: LIVE APPENDICES A, B, C, D (F-107) */}
      {activeTab === "appendices" && (
        <div className="space-y-8">
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            {[
              { id: "appendix-a", label: "Vedlegg A: Sider og API" },
              { id: "appendix-b", label: "Vedlegg B: Jobber og døgnlinje" },
              { id: "appendix-c", label: "Vedlegg C: CLI og Makefile" },
              { id: "appendix-d", label: "Vedlegg D: MCP, skills og hooks" },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => jumpToTarget("appendices", item.id)}
                className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Appendix A */}
          <section
            id="appendix-a"
            className={cn(
              "space-y-4 scroll-mt-6 rounded-[10px]",
              foundHighlightClass(foundId === "appendix-a"),
            )}
          >
            <Panel className="space-y-5">
              <PanelHeader
                title={portal.appendices.surfaces.title}
                meta={`${portal.appendices.surfaces.counts.enabledPages} aktive sider · ${portal.appendices.surfaces.counts.operations} operasjoner`}
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile label="Aktive sider" value={portal.appendices.surfaces.counts.enabledPages} />
                <StatTile
                  label="Aktive moduler"
                  value={`${portal.appendices.surfaces.counts.enabledModules}/${portal.appendices.surfaces.counts.totalModules}`}
                />
                <StatTile label="g-snarveier" value={portal.appendices.surfaces.counts.shortcuts} />
                <StatTile label="API-operasjoner" value={portal.appendices.surfaces.counts.operations} />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Modulhierarki (moduler → sider og operasjoner)</h3>
                <TreeTable
                  labelHeader="Modul / element"
                  columns={moduleTreeColumns}
                  nodes={moduleTreeNodes}
                  emptyLabel="Ingen moduler eller operasjoner registrert."
                  ariaLabel="Vedlegg A: hierarkisk treoversikt over moduler, sider og API-operasjoner"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Alle sider og snarveier</h3>
                <DataTable
                  columns={pageColumns}
                  rows={portal.appendices.surfaces.pages}
                  rowKey={(row) => `${row.href}-${row.section}`}
                  exportFilename="lifeos-vedlegg-a-sider"
                  ariaLabel="Vedlegg A: sider, moduler og snarveier"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Registrerte API-operasjoner</h3>
                <DataTable
                  columns={operationColumns}
                  rows={portal.appendices.surfaces.operations}
                  rowKey={(row) => row.id}
                  exportFilename="lifeos-vedlegg-a-operasjoner"
                  emptyLabel="Ingen API-operasjoner registrert."
                  ariaLabel="Vedlegg A: API-operasjoner"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Modulbrytere</h3>
                <div className="flex flex-wrap gap-1.5">
                  {portal.appendices.surfaces.modules.map((mod) => (
                    <StatusBadge key={mod.name} dim={mod.enabled ? "ok" : "neutral"}>
                      {mod.name}
                    </StatusBadge>
                  ))}
                </div>
              </div>
            </Panel>
          </section>

          {/* Appendix B */}
          <section
            id="appendix-b"
            className={cn(
              "space-y-4 scroll-mt-6 rounded-[10px]",
              foundHighlightClass(foundId === "appendix-b"),
            )}
          >
            <Panel className="space-y-5">
              <PanelHeader
                title={portal.appendices.jobs.title}
                meta={`${portal.appendices.jobs.counts.totalJobs} jobber · ${portal.appendices.jobs.counts.failingJobs} med feil`}
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile label="Totalt jobber" value={portal.appendices.jobs.counts.totalJobs} />
                <StatTile label="Aktive" value={portal.appendices.jobs.counts.activeJobs} />
                <StatTile
                  label="På døgnlinje"
                  value={portal.appendices.jobs.counts.scheduledOnDayLine}
                />
                <StatTile
                  label="Feilende"
                  value={portal.appendices.jobs.counts.failingJobs}
                  dim={portal.appendices.jobs.counts.failingJobs > 0 ? "err" : "ok"}
                />
              </div>

              <FigureDaySchedule
                id="appendix-b-day-schedule"
                rows={dayScheduleRows}
                windows={[...DAY_SCHEDULE_WINDOWS]}
                nowMinute={nowMinute}
                density="screen"
                caption="24-timers døgnplan matet direkte fra Vedlegg B med stilletidsvindu 21:00 til 06:00."
                ariaLabel="Vedlegg B: 24-timers døgnplan over planlagte jobber"
              />

              <DataTable
                columns={jobColumns}
                rows={portal.appendices.jobs.jobs}
                rowKey={(row) => `${row.executor}-${row.id}`}
                exportFilename="lifeos-vedlegg-b-jobber"
                emptyLabel="Ingen planlagte jobber funnet."
                ariaLabel="Vedlegg B: planlagte jobber og siste status"
              />
            </Panel>
          </section>

          {/* Appendix C */}
          <section
            id="appendix-c"
            className={cn(
              "space-y-4 scroll-mt-6 rounded-[10px]",
              foundHighlightClass(foundId === "appendix-c"),
            )}
          >
            <Panel className="space-y-5">
              <PanelHeader
                title={portal.appendices.tools.title}
                meta={`${portal.appendices.tools.counts.tools} CLI-verktøy · ${portal.appendices.tools.counts.makeTargets} Makefile-mål`}
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile label="CLI-verktøy" value={portal.appendices.tools.counts.tools} />
                <StatTile label="Makefile-mål" value={portal.appendices.tools.counts.makeTargets} />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">CLI-verktøy i TOOLS/*.ts</h3>
                <DataTable
                  columns={toolColumns}
                  rows={portal.appendices.tools.tools}
                  rowKey={(row) => row.file}
                  exportFilename="lifeos-vedlegg-c-verktoy"
                  emptyLabel="Ingen CLI-verktøy funnet."
                  ariaLabel="Vedlegg C: CLI-verktøy"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Makefile-mål</h3>
                <DataTable
                  columns={makeColumns}
                  rows={portal.appendices.tools.makeTargets}
                  rowKey={(row) => row.target}
                  exportFilename="lifeos-vedlegg-c-makefile"
                  emptyLabel="Ingen Makefile-mål funnet."
                  ariaLabel="Vedlegg C: Makefile-mål"
                />
              </div>
            </Panel>
          </section>

          {/* Appendix D */}
          <section
            id="appendix-d"
            className={cn(
              "space-y-4 scroll-mt-6 rounded-[10px]",
              foundHighlightClass(foundId === "appendix-d"),
            )}
          >
            <Panel className="space-y-5">
              <PanelHeader
                title={portal.appendices.extensions.title}
                meta={`${portal.appendices.extensions.counts.mcpTools} MCP · ${portal.appendices.extensions.counts.skills} skills · ${portal.appendices.extensions.counts.hooks} hooks`}
              />

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile label="MCP-verktøy" value={portal.appendices.extensions.counts.mcpTools} />
                <StatTile
                  label="Eksterne MCP-verter"
                  value={portal.appendices.extensions.counts.remoteMcpAllowlist}
                />
                <StatTile label="Skills" value={portal.appendices.extensions.counts.skills} />
                <StatTile label="Hooks" value={portal.appendices.extensions.counts.hooks} />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">MCP-verktøy</h3>
                <DataTable
                  columns={mcpColumns}
                  rows={portal.appendices.extensions.mcpTools}
                  rowKey={(row) => row.name}
                  exportFilename="lifeos-vedlegg-d-mcp"
                  emptyLabel="Ingen MCP-verktøy registrert."
                  ariaLabel="Vedlegg D: MCP-verktøy"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Tillatte eksterne MCP-verter</h3>
                {portal.appendices.extensions.remoteMcpAllowlist.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {portal.appendices.extensions.remoteMcpAllowlist.map((host) => (
                      <Pill key={host}>{host}</Pill>
                    ))}
                  </div>
                ) : (
                  <p className="text-[13px] text-ink-2">
                    Ingen eksterne MCP-verter er tillatt (default-deny i LIFEOS_REMOTE_MCP_ALLOWLIST).
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Installerte skills</h3>
                <DataTable
                  columns={skillColumns}
                  rows={portal.appendices.extensions.skills}
                  rowKey={(row) => row.name}
                  exportFilename="lifeos-vedlegg-d-skills"
                  emptyLabel="Ingen skills funnet."
                  ariaLabel="Vedlegg D: installerte skills"
                />
              </div>

              <div className="space-y-2">
                <h3 className="label-caps">Hooks</h3>
                <DataTable
                  columns={hookColumns}
                  rows={portal.appendices.extensions.hooks}
                  rowKey={(row) => row.file}
                  exportFilename="lifeos-vedlegg-d-hooks"
                  emptyLabel="Ingen hooks funnet."
                  ariaLabel="Vedlegg D: hooks"
                />
              </div>
            </Panel>
          </section>
        </div>
      )}

      {/* TAB 3: SEARCHABLE GLOSSARY (<dl>) */}
      {activeTab === "glossary" && (
        <section id="glossary-top" className="space-y-4">
          <Panel className="space-y-4">
            <PanelHeader
              title="Ordliste"
              meta={`${sortedGlossary.length} av ${portal.glossary.entries.length} begreper`}
            />

            <div className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] focus-within:border-[color:var(--primary)]">
              <Search className="w-4 h-4 text-ink-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <input
                type="search"
                value={glossaryQuery}
                onChange={(e) => setGlossaryQuery(e.target.value)}
                placeholder="Filtrer ordlisten på begrep eller forklaring…"
                aria-label="Filtrer ordlisten"
                className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[14px] text-ink-1 placeholder:text-ink-3"
              />
              {glossaryQuery && (
                <button
                  type="button"
                  onClick={() => setGlossaryQuery("")}
                  aria-label="Tøm ordlistefilter"
                  className="mono text-[12px] text-ink-3 hover:text-ink-1 cursor-pointer"
                >
                  Tøm
                </button>
              )}
            </div>

            {sortedGlossary.length === 0 ? (
              <EmptyState
                inline
                title="Ingen begreper matchet filteret"
                hint="Prøv et kortere søkeord eller tøm filterfeltet."
              />
            ) : (
              <dl className="divide-y divide-[color:var(--border)]">
                {sortedGlossary.map((entry) => {
                  const termAnchor = `term-${entry.id}`;
                  const linkedChapter = entry.chapterId
                    ? chapterById.get(entry.chapterId)
                    : undefined;
                  return (
                    <div
                      key={entry.id}
                      id={termAnchor}
                      className={cn(
                        "py-4 px-2 rounded-[10px] space-y-2 scroll-mt-6",
                        foundHighlightClass(foundId === termAnchor),
                      )}
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <dt className="text-[15px] font-medium text-ink-1 break-words">
                          <HighlightedText text={entry.term} query={glossaryQuery} />
                        </dt>
                        {linkedChapter && (
                          <button
                            type="button"
                            onClick={() => jumpToTarget("portal", `chapter-${linkedChapter.id}`)}
                            className="inline-flex items-center gap-1 mono text-[12px] text-ink-2 hover:text-ink-1 underline decoration-line-3 underline-offset-[3px] cursor-pointer"
                          >
                            <span>{`Kapittel ${linkedChapter.number}: ${linkedChapter.title}`}</span>
                            <ArrowRight className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                          </button>
                        )}
                      </div>
                      <dd className="text-[14px] text-ink-2 leading-relaxed break-words">
                        <ProseText text={entry.definition} />
                      </dd>
                      {entry.related && entry.related.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="mono text-[12px] text-ink-3">Se også:</span>
                          {entry.related.map((relId) => {
                            const rel = glossaryById.get(relId);
                            return (
                              <button
                                key={relId}
                                type="button"
                                onClick={() => jumpToTarget("glossary", `term-${relId}`)}
                                className="px-2 py-0.5 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                              >
                                {rel?.term ?? relId}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </dl>
            )}
          </Panel>
        </section>
      )}

      {/* TAB 4: WIKI LIBRARY (existing raw Markdown documentation library, F-007) */}
      {activeTab === "wiki" && (
        <div className="space-y-6">
          {!wikiLibrary ? (
            <EmptyState
              inline
              title="Wiki-indeksen er ikke lastet"
              hint="Bruk venstre sidetre eller åpne en dokumentasjonsfil via kommandopaletten (⌘K)."
            />
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <StatTile
                  label="Dokumenter"
                  value={wikiIndex?.stats.totalSystem ?? 0}
                  tip="Antall indekserte Markdown-dokumenter i LIFEOS/DOCUMENTATION/."
                />
                <StatTile
                  label="Seksjoner"
                  value={wikiLibrary.groups.length}
                  tip="Mapper organisert etter delsystem i LifeOS."
                />
              </div>

              {wikiLibrary.startHere.length > 0 && (
                <section id="wiki-start" className="space-y-3">
                  <h2 className="label-caps">Start her</h2>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {wikiLibrary.startHere.map((entry) => (
                      <Link
                        key={entry.slug}
                        href={wikiPageUrl(entry.category ?? "system-doc", entry.slug)}
                        className="flex flex-col gap-2 bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-5 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline group"
                      >
                        <div className="flex items-center gap-2 text-[15px] font-medium text-ink-1 break-words">
                          <BookOpen className="w-4 h-4 text-ink-3 shrink-0" strokeWidth={1.5} />
                          <span>{entry.title}</span>
                        </div>
                        <p className="text-[13px] leading-relaxed text-ink-2 break-words">
                          {entry.tagline}
                        </p>
                        <div className="mt-auto flex items-center justify-between pt-2">
                          <Pill>Start her</Pill>
                          <span className="mono text-[12px] text-ink-3 group-hover:text-ink-1">
                            Åpne
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </section>
              )}

              {wikiLibrary.groups.length > 0 && (
                <section id="wiki-sections" className="space-y-3">
                  <h2 className="label-caps">Utforsk etter seksjon</h2>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                    {wikiLibrary.groups.map((group) => {
                      const firstChild = group.children?.find((c) => Boolean(c.slug));
                      const href =
                        firstChild && firstChild.slug
                          ? wikiPageUrl(firstChild.category ?? "system-doc", firstChild.slug)
                          : "/docs";
                      const previewNames = (group.children ?? [])
                        .filter((c) => Boolean(c.slug))
                        .slice(0, 3)
                        .map((c) => c.label)
                        .join(" · ");

                      return (
                        <Link
                          key={group.label}
                          href={href}
                          className="flex flex-col gap-2 bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-4 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="label-caps text-ink-1 break-words min-w-0">
                              {group.label}
                            </span>
                            {group.count !== undefined && (
                              <span className="mono text-[12px] text-ink-3 shrink-0">
                                {group.count}
                              </span>
                            )}
                          </div>
                          <div className="text-[13px] text-ink-2 leading-relaxed break-words">
                            {previewNames}
                            {(group.children?.length ?? 0) > 3 ? " · …" : ""}
                          </div>
                        </Link>
                      );
                    })}
                  </div>
                </section>
              )}

              {wikiLibrary.recentChanges.length > 0 && (
                <section id="wiki-recent" className="space-y-3">
                  <h2 className="label-caps">Sist oppdatert</h2>
                  <Panel className="p-0 overflow-hidden">
                    <div className="hidden sm:flex items-center gap-4 px-5 py-2.5 border-b border-[color:var(--border)] label-caps text-ink-3">
                      <span className="w-5 shrink-0">#</span>
                      <span className="flex-1 min-w-0">
                        <ColumnTip
                          label="Dokument"
                          tip="Tittel, kategori og ordtelling for sist endrede Markdown-filer."
                        />
                      </span>
                      <span className="shrink-0">
                        <ColumnTip
                          label="Oppdatert"
                          align="right"
                          tip="Dato da den underliggende Markdown-filen sist ble endret."
                        />
                      </span>
                      <span className="w-28 text-right shrink-0">
                        <ColumnTip
                          label="Kvalitet"
                          align="right"
                          tip="Harmonisert kvalitetsskår fra frontmatter (prosent eller skala til 10)."
                        />
                      </span>
                    </div>
                    <div className="divide-y divide-[color:var(--border)]">
                      {wikiLibrary.recentChanges.slice(0, 8).map((page, idx) => (
                        <Link
                          key={page.slug}
                          href={wikiPageUrl(page.category, page.slug)}
                          className="flex flex-wrap sm:flex-nowrap items-center gap-3 sm:gap-4 px-5 py-3 hover:bg-[color:var(--primary-soft)] no-underline"
                        >
                          <span className="mono text-[12px] text-ink-3 shrink-0 w-5">
                            {idx + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-[14px] text-ink-1 break-words">
                              <FileText className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
                              <span>{page.title}</span>
                            </div>
                            <div className="mono text-[12px] text-ink-3">
                              {`${page.category} · ${page.wordCount.toLocaleString("nb-NO")} ord`}
                            </div>
                          </div>
                          <span className="mono text-[12px] text-ink-3 shrink-0">
                            {new Date(page.lastModified).toLocaleDateString("nb-NO", {
                              month: "short",
                              day: "numeric",
                            })}
                          </span>
                          <Pill className="shrink-0">{formatWikiQuality(page.quality)}</Pill>
                        </Link>
                      ))}
                    </div>
                  </Panel>
                </section>
              )}
            </>
          )}
        </div>
      )}
    </PageShell>
  );
}

export default DocsPortalView;
