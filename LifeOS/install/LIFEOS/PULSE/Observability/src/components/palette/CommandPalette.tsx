"use client";

/**
 * Global Search & Command Palette v2 (F-055, F-059 - F-067, F-089).
 *
 * - Strictly uses `POST /api/search` (zero query strings in URLs or logs).
 * - 60-entry client LRU cache, `keepsEarlier` narrowing retention, 120ms loader delay.
 * - Full ARIA `role="combobox"` / `aria-activedescendant` / `role="listbox"` / `role="option"`.
 * - Max 4 rows per group in `All` + "Alle N i <Gruppe> →" switching to server-side `scope` (`limit: 30`).
 * - `<output>` spread counter, clickable scope chip (removable with Backspace at pos 0),
 *   truncation notice (`truncated` / `cutReason`), and `100+` group counts.
 * - 2-way source switch (`Hele LifeOS` vs `Kun <aktivt område>`) toggled with Ctrl/⌘+S / Alt+S.
 * - Bidirectional query transfer with AskPanel via `ShellDialogChannel`.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import {
  ArrowRight,
  Download,
  Eye,
  EyeOff,
  HelpCircle,
  Keyboard,
  Lock,
  MessageSquarePlus,
  Palette,
  PanelLeft,
  Printer,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  navGroups,
  paletteEntries,
  sectionForPath,
  type NavItem,
  type NavSectionId,
} from "@/lib/nav-manifest";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { apneNyVisning, useHarNyVisning, useVisning } from "@/lib/visning";
import {
  frecencyBoost,
  loadStore,
  recordSelection,
  topRecents,
} from "@/lib/palette/frecency";
import {
  PALETTE_OPEN_EVENT,
  ShellDialogChannel,
  openAskPanel,
  openShortcutsModal,
  toggleSidebar,
  type PaletteScope,
} from "@/lib/palette/events";
import {
  DEFAULT_LRU_CAPACITY,
  SearchLruCache,
  TAB_LABELS,
  areaLabel,
  formatGroupCount,
  highlightParts,
  keepsEarlierQuery,
  normalizeRemoteSearchResponse,
  safeLocalUrl,
  scoreSearchCandidate,
  searchAreaForPath,
  type NormalizedSearchResponse,
  type PaletteLocationTab,
  type RemoteGroupId,
  type RemoteSearchGroupSummary,
  type RemoteSearchHit,
} from "@/lib/palette/search-kit";
import {
  detectIsMac,
  formatModKey,
  isAltGrEvent,
} from "@/lib/shortcuts/kit";
import {
  THEMES,
  setTheme,
  toggleLightDark,
  toggleMotion,
  useMotion,
  useTheme,
} from "@/lib/theme";
import { downloadBlob, sanitizeFilename, toCsv } from "@/lib/export";
import { useObserverMode } from "@/contexts/ObserverModeContext";

type SourceMode = "all" | "area";

const LAST_QUERY_KEY = "pulse-palette-last-query";
const SOURCE_MODE_KEY = "pulse-palette-source-mode";
const ALL_GROUP_PREVIEW_LIMIT = 4;
const SCOPED_FETCH_LIMIT = 30;
const LOADER_DELAY_MS = 120;

const TAB_ORDER: readonly PaletteLocationTab[] = [
  "all",
  "pages",
  "telos",
  "projects",
  "work",
  "wiki",
  "memory",
  "wishes",
  "dashboards",
  "system",
  "actions",
];

const SECTION_LABELS: Record<NavSectionId, string> = {
  overview: "Overview",
  domains: "Domains",
  knowledge: "Knowledge",
  operations: "Operations",
};

interface QuickAction {
  id: string;
  label: string;
  hint?: string;
  keywords: string[];
  icon:
    | "ask"
    | "shortcuts"
    | "wish"
    | "print"
    | "export"
    | "refresh"
    | "theme"
    | "motion"
    | "observer"
    | "readonly"
    | "sidebar";
  swatch?: { ground: string; accent: string; border: string };
  active?: boolean;
  featured?: boolean;
  run: () => void;
}

type PaletteRow =
  | {
      kind: "page";
      id: string;
      entry: NavItem;
      groupKey: string;
      groupLabel: string;
      tab: "pages";
      score: number;
    }
  | {
      kind: "remote";
      id: string;
      hit: RemoteSearchHit;
      groupKey: string;
      groupLabel: string;
      tab: RemoteGroupId;
      score: number;
    }
  | {
      kind: "action";
      id: string;
      action: QuickAction;
      groupKey: string;
      groupLabel: string;
      tab: "actions";
      score: number;
    }
  | {
      kind: "show-all";
      id: string;
      targetTab: PaletteLocationTab;
      groupKey: string;
      groupLabel: string;
      totalCount: number;
      more: boolean;
    };

interface GroupedDisplaySection {
  key: string;
  label: string;
  tab: PaletteLocationTab;
  totalCount: number;
  more: boolean;
  rows: PaletteRow[];
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const parts = highlightParts(text, query);
  if (parts.length === 0) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <mark key={i} className="palette-mark">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

function isRemoteTab(tab: PaletteLocationTab): tab is RemoteGroupId {
  return tab !== "all" && tab !== "actions";
}

export default function CommandPalette() {
  const router = useRouter();
  const pathname = usePathname() || "/";
  const activeTheme = useTheme();
  const ny = useVisning() === "ny";
  const harNyVisning = useHarNyVisning();
  const motion = useMotion();
  const {
    observerMode,
    toggleObserverMode,
    readOnly,
    readOnlyState,
    enableReadOnlyMode,
    disableReadOnlyMode,
  } = useObserverMode();
  const isEnabled = useEnabledModules();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<PaletteLocationTab>("all");
  const [sourceMode, setSourceMode] = useState<SourceMode>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [remoteResp, setRemoteResp] = useState<NormalizedSearchResponse | null>(null);
  const [showLoader, setShowLoader] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isMac, setIsMac] = useState(true);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lruRef = useRef(new SearchLruCache<NormalizedSearchResponse>(DEFAULT_LRU_CAPACITY));
  const lastFetchedQueryRef = useRef("");
  const queryRef = useRef(query);

  const listboxId = useId();
  const optionPrefix = useId();

  queryRef.current = query;

  useEffect(() => {
    setIsMac(detectIsMac());
    try {
      const savedMode = window.sessionStorage.getItem(SOURCE_MODE_KEY);
      if (savedMode === "area" || savedMode === "all") {
        setSourceMode(savedMode);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const enabledEntries = useMemo(() => paletteEntries.filter(isEnabled), [isEnabled]);
  const enabledGroups = useMemo(
    () =>
      navGroups
        .map((g) => ({ ...g, items: g.items.filter(isEnabled) }))
        .filter((g) => g.items.length > 0),
    [isEnabled],
  );

  const currentSection = useMemo(() => sectionForPath(pathname), [pathname]);
  const currentArea = useMemo(() => searchAreaForPath(pathname), [pathname]);
  const canFilterByArea = currentArea !== "all";
  const effectiveSourceMode: SourceMode = canFilterByArea ? sourceMode : "all";

  const persistSourceMode = useCallback((next: SourceMode) => {
    setSourceMode(next);
    try {
      window.sessionStorage.setItem(SOURCE_MODE_KEY, next);
    } catch {
      /* ignore */
    }
  }, []);

  const updateQuery = useCallback((value: string) => {
    setQuery(value);
    ShellDialogChannel.setDraftQuery("search", value);
    try {
      if (value) window.sessionStorage.setItem(LAST_QUERY_KEY, value);
      else window.sessionStorage.removeItem(LAST_QUERY_KEY);
    } catch {
      /* ignore */
    }
  }, []);

  const openWith = useCallback(
    (scope: PaletteScope, transferQuery?: string) => {
      const nextTab: PaletteLocationTab =
        scope && TAB_ORDER.includes(scope as PaletteLocationTab)
          ? (scope as PaletteLocationTab)
          : "all";

      let nextQuery = transferQuery;
      if (nextQuery === undefined) {
        try {
          nextQuery = window.sessionStorage.getItem(LAST_QUERY_KEY) ?? "";
        } catch {
          nextQuery = "";
        }
      }

      setQuery(nextQuery);
      ShellDialogChannel.setDraftQuery("search", nextQuery);
      setActiveTab(nextTab);
      setSelectedIndex(0);
      setStatusMessage(null);
      setOpen(true);
    },
    [],
  );

  const closePalette = useCallback(() => {
    setOpen(false);
    setStatusMessage(null);
    ShellDialogChannel.close("search");
  }, []);

  // Coordinate via ShellDialogChannel (mutual exclusion + transferQuery)
  useEffect(() => {
    const unsub = ShellDialogChannel.subscribe((detail) => {
      if (detail.active === "search") {
        openWith(detail.scope ?? null, detail.transferQuery);
      } else {
        setOpen(false);
      }
    });

    const onLegacyOpen = (e: Event) => {
      const d = (e as CustomEvent).detail as
        | { scope?: PaletteScope; transferQuery?: string }
        | undefined;
      if (ShellDialogChannel.getActive() !== "search") {
        ShellDialogChannel.openSearch(d?.scope ?? null, {
          transferQuery: d?.transferQuery,
        });
      }
    };
    window.addEventListener(PALETTE_OPEN_EVENT, onLegacyOpen);

    return () => {
      unsub();
      window.removeEventListener(PALETTE_OPEN_EVENT, onLegacyOpen);
    };
  }, [openWith]);

  // Focus & select query on open + lock background scroll
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  // Live backend search exclusively via POST /api/search (zero GET query fallback, F-059)
  // Includes 60-entry LRU cache, keepsEarlier retention, and 120ms loader delay (F-064).
  useEffect(() => {
    const q = query.trim();
    if (!open || q.length < 2) {
      setRemoteResp(null);
      setShowLoader(false);
      lastFetchedQueryRef.current = "";
      return;
    }

    const requestScope: RemoteGroupId | undefined =
      activeTab !== "all" && isRemoteTab(activeTab)
        ? activeTab
        : effectiveSourceMode === "area" && canFilterByArea
          ? (currentArea as RemoteGroupId)
          : undefined;

    const limit = requestScope ? SCOPED_FETCH_LIMIT : 40;
    const cacheKey = `${q.toLowerCase()}|${requestScope ?? "all"}|${currentArea}|${limit}|${observerMode ? 1 : 0}`;

    const cached = lruRef.current.get(cacheKey);
    if (cached) {
      setRemoteResp(cached);
      setShowLoader(false);
      lastFetchedQueryRef.current = q;
      return;
    }

    // Retain earlier hits while narrowing a search (keepsEarlier, F-064)
    if (!keepsEarlierQuery(lastFetchedQueryRef.current, q)) {
      setRemoteResp(null);
    }

    const controller = new AbortController();
    let settled = false;

    const loaderTimer = window.setTimeout(() => {
      if (!settled && !controller.signal.aborted) {
        setShowLoader(true);
      }
    }, LOADER_DELAY_MS);

    const debounceTimer = window.setTimeout(async () => {
      try {
        const res = await fetch("/api/search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(observerMode ? { "X-LifeOS-Observer": "1" } : {}),
          },
          body: JSON.stringify({
            q,
            area: currentArea,
            ...(requestScope ? { scope: requestScope } : {}),
            limit,
            observer: observerMode,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`status ${res.status}`);
        }
        const json = await res.json();
        const normalized = normalizeRemoteSearchResponse(json);
        if (!controller.signal.aborted) {
          settled = true;
          lruRef.current.set(cacheKey, normalized);
          lastFetchedQueryRef.current = q;
          setRemoteResp(normalized);
          setShowLoader(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          settled = true;
          setShowLoader(false);
        }
      }
    }, 90);

    return () => {
      settled = true;
      window.clearTimeout(debounceTimer);
      window.clearTimeout(loaderTimer);
      controller.abort();
    };
  }, [open, query, activeTab, effectiveSourceMode, canFilterByArea, currentArea, observerMode]);

  const currentFraParam = useMemo(() => {
    const full =
      typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}`
        : pathname;
    return encodeURIComponent(safeLocalUrl(full, "/"));
  }, [pathname]);

  const handleRefreshIndex = useCallback(async () => {
    lruRef.current.clear();
    setStatusMessage("Oppfrisker søkeindeks…");
    try {
      const res = await fetch("/api/search/refresh", { method: "POST" });
      if (res.ok) {
        setStatusMessage("Søkeindeks oppfrisket.");
      } else {
        setStatusMessage("Kunne ikke oppfriske indeks (lesemodus eller utilgjengelig).");
      }
    } catch {
      setStatusMessage("Kunne ikke nå /api/search/refresh.");
    }
  }, []);

  const handleExportPagesCsv = useCallback(() => {
    const csv = toCsv(enabledEntries, [
      { key: "label", label: "Side" },
      { key: "href", label: "Sti" },
      { key: "section", label: "Seksjon" },
      { key: "goKey", label: "Snarvei" },
    ]);
    downloadBlob(
      csv,
      sanitizeFilename("lifeos-sider", "csv"),
      "text/csv;charset=utf-8",
    );
  }, [enabledEntries]);

  const modKey = formatModKey(isMac);
  const modSep = isMac ? "" : "+";

  // Extended Quick Actions (F-055, F-066, F-089)
  const actions: QuickAction[] = useMemo(() => {
    const list: QuickAction[] = [];

    if (isEnabled({ module: "ask" })) {
      list.push({
        id: "action-ask-ai",
        label: "Spør AI om dette eller søketeksten",
        hint: `${modKey}${modSep}J`,
        keywords: ["spør", "ask", "ai", "assistent", "chat", "hjelp", "forklar"],
        icon: "ask",
        featured: true,
        run: () => {
          openAskPanel({ transferQuery: queryRef.current });
        },
      });
    }

    if (isEnabled({ module: "shortcuts" })) {
      list.push({
        id: "action-shortcuts-page",
        label: "Tastatursnarveier & øvingssone",
        hint: "/shortcuts",
        keywords: ["snarveier", "shortcuts", "hurtigtaster", "tastatur", "øving", "keys"],
        icon: "shortcuts",
        featured: true,
        run: () => router.push("/shortcuts"),
      });
    }

    if (isEnabled({ module: "wishes" }) && !observerMode && !readOnly) {
      list.push({
        id: "action-report-wish",
        label: "Meld endringsønske for denne siden",
        hint: "/wishes",
        keywords: ["ønske", "endringsønske", "feil", "meld", "wish", "bug", "feedback", "report"],
        icon: "wish",
        featured: true,
        run: () => router.push(`/wishes?fra=${currentFraParam}`),
      });
    }

    if (isEnabled({ module: "docs" })) {
      list.push({
        id: "action-docs-print",
        label: "Skriv ut dokumentasjon (A4)",
        hint: "/docs/print",
        keywords: ["print", "pdf", "skriv ut", "dokumentasjon", "docs", "utskrift"],
        icon: "print",
        featured: true,
        run: () => router.push("/docs/print"),
      });
    }

    list.push({
      id: "action-print-page",
      label: "Skriv ut aktiv side",
      hint: `${modKey}${modSep}P`,
      keywords: ["print", "skriv ut", "pdf", "utskrift", "a4"],
      icon: "print",
      run: () => {
        window.setTimeout(() => window.print(), 60);
      },
    });

    if (!readOnly) {
      list.push({
        id: "action-export-pages-csv",
        label: "Eksporter sideoversikt (CSV)",
        hint: "CSV",
        keywords: ["eksporter", "export", "csv", "last ned", "download", "tabell"],
        icon: "export",
        run: handleExportPagesCsv,
      });

      list.push({
        id: "action-refresh-search",
        label: "Oppfrisk søkeindeks",
        hint: "POST",
        keywords: ["oppfrisk", "refresh", "indeks", "reindex", "søk", "cache"],
        icon: "refresh",
        featured: true,
        run: () => {
          void handleRefreshIndex();
        },
      });
    }

    list.push(
      {
        id: "action-shortcuts-modal",
        label: "Vis hurtigoversikt over snarveier",
        hint: "?",
        keywords: ["shortcuts", "keyboard", "keys", "help", "snarveier", "modal"],
        icon: "shortcuts",
        run: () => openShortcutsModal(),
      },
      {
        id: "action-toggle-sidebar",
        label: "Skjul / vis sidemeny",
        hint: `${modKey}${modSep}B`,
        keywords: ["sidebar", "menu", "collapse", "expand", "nav", "meny", "sidemeny"],
        icon: "sidebar",
        run: () => toggleSidebar(),
      },
      ...(ny
        ? [{
            id: "action-innstillinger",
            label: "Innstillinger: utseende, plassering og visning",
            hint: ",",
            keywords: ["innstillinger", "settings", "utseende", "visning", "ny", "gammel", "plassering", "størrelse"],
            icon: "theme",
            featured: true,
            run: () => window.Studio?.apne(),
          } satisfies QuickAction]
        : []),
      ...(harNyVisning
        ? [{
            id: "action-ny-visning",
            label: "Ny visning av denne siden",
            keywords: ["ny", "visning", "studio", "forside", "utseende"],
            icon: "theme",
            run: apneNyVisning,
          } satisfies QuickAction]
        : []),
      {
        id: "action-toggle-theme",
        label: "Bytt lyst / mørkt tema",
        hint: THEMES.find((t) => t.id === activeTheme)?.altLabel,
        keywords: ["theme", "tema", "dark", "light", "mode", "farge", "mørk", "lys"],
        icon: "theme",
        featured: true,
        run: () => toggleLightDark(),
      },
      ...THEMES.map(
        (t): QuickAction => ({
          id: `action-theme-${t.id}`,
          label: `Tema: ${t.altLabel} (${t.label})`,
          hint: activeTheme === t.id ? "Aktivt" : undefined,
          keywords: ["theme", "tema", t.label.toLowerCase(), t.altLabel.toLowerCase(), t.id],
          icon: "theme",
          swatch: { ground: t.ground, accent: t.accent, border: t.border },
          active: activeTheme === t.id,
          run: () => setTheme(t.id),
        }),
      ),
      {
        id: "action-toggle-motion",
        label: `Bevegelse (${motion === "on" ? "På" : "Av"})`,
        hint: motion === "on" ? "Slå av" : "Slå på",
        keywords: ["motion", "bevegelse", "animation", "reduce", "transitions"],
        icon: "motion",
        run: () => toggleMotion(),
      },
      {
        id: "action-toggle-observer",
        label: `Observer-modus (${observerMode ? "På" : "Av"})`,
        hint: observerMode ? "Vis data" : "Skjul persondata",
        keywords: ["observer", "privacy", "blur", "hide", "demo", "skjul"],
        icon: "observer",
        run: () => toggleObserverMode(),
      },
    );

    if (!readOnlyState.permanent) {
      list.push({
        id: "action-toggle-readonly",
        label: readOnly
          ? "Avslutt server-lesemodus"
          : "Aktiver 30-min server-lesemodus (Demo Lock)",
        hint: readOnly ? "Lås opp" : "30m",
        keywords: ["readonly", "lesemodus", "demo", "lock", "lås", "skrivebeskyttet"],
        icon: "readonly",
        run: () => {
          if (readOnly) void disableReadOnlyMode();
          else void enableReadOnlyMode(30);
        },
      });
    }

    return list;
  }, [
    isEnabled,
    modKey,
    modSep,
    observerMode,
    readOnly,
    readOnlyState.permanent,
    currentFraParam,
    router,
    handleExportPagesCsv,
    handleRefreshIndex,
    activeTheme,
    ny,
    harNyVisning,
    motion,
    toggleObserverMode,
    enableReadOnlyMode,
    disableReadOnlyMode,
  ]);

  // Build unified candidates across pages, remote hits, and quick actions
  const { groupedSections, tabCounts, totalMatches, placeCount } = useMemo(() => {
    const q = query.trim();
    const counts: Record<PaletteLocationTab, number> = {
      all: 0,
      pages: 0,
      telos: 0,
      projects: 0,
      work: 0,
      wiki: 0,
      memory: 0,
      wishes: 0,
      dashboards: 0,
      system: 0,
      actions: 0,
    };

    const moreFlags: Partial<Record<PaletteLocationTab, boolean>> = {};
    const sections: GroupedDisplaySection[] = [];

    // ── Empty query: Recents + Enabled pages + Featured actions ──
    if (!q) {
      const recents = topRecents(5)
        .map((href) => enabledEntries.find((e) => e.href === href))
        .filter((e): e is NavItem => Boolean(e));
      const recentSet = new Set(recents.map((r) => r.href));

      if (recents.length > 0 && (activeTab === "all" || activeTab === "pages")) {
        const rows: PaletteRow[] = recents.map((entry) => ({
          kind: "page",
          id: `recent-${entry.href}`,
          entry,
          groupKey: "recent",
          groupLabel: "Nylig besøkt",
          tab: "pages",
          score: 120,
        }));
        sections.push({
          key: "recent",
          label: "Nylig besøkt",
          tab: "pages",
          totalCount: rows.length,
          more: false,
          rows,
        });
      }

      const orderedGroups = [...enabledGroups].sort((a, b) => {
        if (a.id === currentSection) return -1;
        if (b.id === currentSection) return 1;
        return 0;
      });

      let pageTotal = recents.length;
      for (const group of orderedGroups) {
        const remaining = group.items.filter((i) => !recentSet.has(i.href));
        pageTotal += remaining.length;
        if (remaining.length === 0) continue;
        if (activeTab !== "all" && activeTab !== "pages") continue;

        const visibleItems =
          activeTab === "all" ? remaining.slice(0, ALL_GROUP_PREVIEW_LIMIT) : remaining;
        const rows: PaletteRow[] = visibleItems.map((entry) => ({
          kind: "page",
          id: `page-${entry.href}`,
          entry,
          groupKey: `sec-${group.id}`,
          groupLabel:
            group.id === currentSection ? `${group.label} (her)` : group.label,
          tab: "pages",
          score: group.id === currentSection ? 80 : 50,
        }));
        sections.push({
          key: `sec-${group.id}`,
          label: group.id === currentSection ? `${group.label} (her)` : group.label,
          tab: "pages",
          totalCount: remaining.length,
          more: false,
          rows,
        });
      }
      counts.pages = pageTotal;

      const visibleActions =
        activeTab === "actions" ? actions : actions.filter((a) => a.featured);
      counts.actions = actions.length;
      if (visibleActions.length > 0 && (activeTab === "all" || activeTab === "actions")) {
        sections.push({
          key: "actions",
          label: "Hurtighandlinger",
          tab: "actions",
          totalCount: actions.length,
          more: false,
          rows: visibleActions.map((action) => ({
            kind: "action",
            id: action.id,
            action,
            groupKey: "actions",
            groupLabel: "Hurtighandlinger",
            tab: "actions",
            score: 40,
          })),
        });
      }

      counts.all = counts.pages + counts.actions;
      return {
        groupedSections: sections,
        tabCounts: counts,
        totalMatches: 0,
        placeCount: 0,
      };
    }

    // ── Active query: unified AreaBonus scoring across local pages, remote groups, and actions ──
    const store = loadStore();
    const areaFilter =
      effectiveSourceMode === "area" && canFilterByArea ? (currentArea as RemoteGroupId) : null;

    // 1. Local pages
    const scoredPages = enabledEntries
      .filter((entry) => {
        if (!areaFilter) return true;
        return searchAreaForPath(entry.href) === areaFilter;
      })
      .map((entry) => {
        const candidateArea = searchAreaForPath(entry.href);
        const score = scoreSearchCandidate(
          q,
          entry.label,
          [...(entry.keywords ?? []), entry.href, SECTION_LABELS[entry.section]],
          {
            activeArea: currentArea,
            candidateArea,
            frecencyBoost: frecencyBoost(entry.href, store),
          },
        );
        return { entry, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    // 2. Remote hits grouped by RemoteGroupId (skipping duplicate pages if local pages already cover them)
    const remoteGroupsById = new Map<RemoteGroupId, RemoteSearchGroupSummary>();
    for (const g of remoteResp?.groups ?? []) {
      if (areaFilter && g.id !== areaFilter && g.id !== "pages") continue;
      remoteGroupsById.set(g.id, g);
    }

    // 3. Matching quick actions (included unless area-filtered to a narrow content area)
    const scoredActions = actions
      .map((action) => ({
        action,
        score: scoreSearchCandidate(q, action.label, action.keywords, {
          activeArea: currentArea,
          candidateArea: "all",
        }),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);

    // Populate counts
    counts.pages = scoredPages.length;
    counts.actions = scoredActions.length;

    for (const [id, g] of remoteGroupsById.entries()) {
      if (id === "pages") continue;
      counts[id] = g.count;
      if (g.more) moreFlags[id] = true;
    }

    let total = counts.pages + counts.actions;
    let places = 0;
    if (counts.pages > 0) places++;
    if (counts.actions > 0) places++;
    for (const [id, g] of remoteGroupsById.entries()) {
      if (id === "pages") continue;
      if (g.count > 0) {
        total += g.count;
        places++;
      }
    }
    counts.all = total;

    // Collect sortable candidate buckets
    const buckets: Array<{
      bestScore: number;
      section: GroupedDisplaySection;
    }> = [];

    if (scoredPages.length > 0 && (activeTab === "all" || activeTab === "pages")) {
      const limit = activeTab === "all" ? ALL_GROUP_PREVIEW_LIMIT : 30;
      const rows: PaletteRow[] = scoredPages.slice(0, limit).map(({ entry, score }) => ({
        kind: "page",
        id: `page-${entry.href}`,
        entry,
        groupKey: "pages",
        groupLabel: TAB_LABELS.pages,
        tab: "pages",
        score,
      }));
      if (activeTab === "all" && scoredPages.length > ALL_GROUP_PREVIEW_LIMIT) {
        rows.push({
          kind: "show-all",
          id: "show-all-pages",
          targetTab: "pages",
          groupKey: "pages",
          groupLabel: TAB_LABELS.pages,
          totalCount: scoredPages.length,
          more: false,
        });
      }
      buckets.push({
        bestScore: scoredPages[0]?.score ?? 0,
        section: {
          key: "pages",
          label: TAB_LABELS.pages,
          tab: "pages",
          totalCount: scoredPages.length,
          more: false,
          rows,
        },
      });
    }

    for (const [id, g] of remoteGroupsById.entries()) {
      if (id === "pages") continue;
      if (activeTab !== "all" && activeTab !== id) continue;
      if (g.items.length === 0) continue;

      const limit = activeTab === "all" ? ALL_GROUP_PREVIEW_LIMIT : SCOPED_FETCH_LIMIT;
      const visibleHits = g.items.slice(0, limit);
      const rows: PaletteRow[] = visibleHits.map((hit) => ({
        kind: "remote",
        id: `remote-${hit.id}`,
        hit,
        groupKey: `remote-${id}`,
        groupLabel: g.label || TAB_LABELS[id],
        tab: id,
        score: hit.score,
      }));

      if (activeTab === "all" && (g.count > visibleHits.length || g.more)) {
        rows.push({
          kind: "show-all",
          id: `show-all-${id}`,
          targetTab: id,
          groupKey: `remote-${id}`,
          groupLabel: g.label || TAB_LABELS[id],
          totalCount: g.count,
          more: g.more,
        });
      }

      buckets.push({
        bestScore: g.bestScore + (id === currentArea ? 25 : 0),
        section: {
          key: `remote-${id}`,
          label: g.label || TAB_LABELS[id],
          tab: id,
          totalCount: g.count,
          more: g.more,
          rows,
        },
      });
    }

    if (scoredActions.length > 0 && (activeTab === "all" || activeTab === "actions")) {
      const limit = activeTab === "all" ? ALL_GROUP_PREVIEW_LIMIT : 20;
      const rows: PaletteRow[] = scoredActions.slice(0, limit).map(({ action, score }) => ({
        kind: "action",
        id: action.id,
        action,
        groupKey: "actions",
        groupLabel: TAB_LABELS.actions,
        tab: "actions",
        score,
      }));
      if (activeTab === "all" && scoredActions.length > ALL_GROUP_PREVIEW_LIMIT) {
        rows.push({
          kind: "show-all",
          id: "show-all-actions",
          targetTab: "actions",
          groupKey: "actions",
          groupLabel: TAB_LABELS.actions,
          totalCount: scoredActions.length,
          more: false,
        });
      }
      buckets.push({
        bestScore: scoredActions[0]?.score ?? 0,
        section: {
          key: "actions",
          label: TAB_LABELS.actions,
          tab: "actions",
          totalCount: scoredActions.length,
          more: false,
          rows,
        },
      });
    }

    // Sort groups by unified bestScore descending
    buckets.sort((a, b) => b.bestScore - a.bestScore);

    return {
      groupedSections: buckets.map((b) => b.section),
      tabCounts: counts,
      totalMatches: total,
      placeCount: places,
    };
  }, [
    query,
    enabledEntries,
    enabledGroups,
    currentSection,
    currentArea,
    effectiveSourceMode,
    canFilterByArea,
    activeTab,
    remoteResp,
    actions,
  ]);

  const flatRows = useMemo(
    () => groupedSections.flatMap((g) => g.rows),
    [groupedSections],
  );

  const visibleTabs = useMemo(
    () =>
      TAB_ORDER.filter(
        (id) => id === "all" || tabCounts[id] > 0 || id === activeTab,
      ),
    [tabCounts, activeTab],
  );

  // Reset active selection when query/tab/source changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, activeTab, effectiveSourceMode]);

  const clampedIndex = Math.min(selectedIndex, Math.max(0, flatRows.length - 1));
  const activeOptionId =
    flatRows[clampedIndex] ? `${optionPrefix}-opt-${clampedIndex}` : undefined;

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, open]);

  const activateRow = useCallback(
    (row: PaletteRow, newTab: boolean) => {
      if (row.kind === "show-all") {
        setActiveTab(row.targetTab);
        setSelectedIndex(0);
        inputRef.current?.focus();
        return;
      }
      if (row.kind === "action") {
        // Keep palette open for inline refresh confirmation; close for all other actions
        if (row.action.id !== "action-refresh-search") {
          setOpen(false);
          ShellDialogChannel.close("search");
        }
        row.action.run();
        return;
      }
      const rawHref = row.kind === "page" ? row.entry.href : row.hit.href;
      const safeHref = safeLocalUrl(rawHref, "/");
      if (row.kind === "page") {
        recordSelection(row.entry.href);
      }
      setOpen(false);
      ShellDialogChannel.close("search");
      if (newTab) {
        window.open(safeHref, "_blank", "noopener,noreferrer");
      } else {
        router.push(safeHref);
      }
    },
    [router],
  );

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      const altGr = isAltGrEvent(e);

      // Ctrl/⌘+S (without AltGr) or Alt+S: toggle 2-way source switch (F-065)
      if (
        canFilterByArea &&
        !altGr &&
        e.key.toLowerCase() === "s" &&
        (((e.metaKey || e.ctrlKey) && !e.altKey) || (e.altKey && !e.metaKey && !e.ctrlKey))
      ) {
        e.preventDefault();
        persistSourceMode(effectiveSourceMode === "all" ? "area" : "all");
        return;
      }

      // Backspace at cursor position 0 removes active scope chip (F-062)
      if (
        e.key === "Backspace" &&
        activeTab !== "all" &&
        e.currentTarget.selectionStart === 0 &&
        e.currentTarget.selectionEnd === 0
      ) {
        e.preventDefault();
        setActiveTab("all");
        setSelectedIndex(0);
        return;
      }

      if (e.key === "ArrowDown" || (e.ctrlKey && !altGr && e.key.toLowerCase() === "n")) {
        e.preventDefault();
        setSelectedIndex((i) => (flatRows.length ? (i + 1) % flatRows.length : 0));
        return;
      }

      if (e.key === "ArrowUp" || (e.ctrlKey && !altGr && e.key.toLowerCase() === "p")) {
        e.preventDefault();
        setSelectedIndex((i) =>
          flatRows.length ? (i - 1 + flatRows.length) % flatRows.length : 0,
        );
        return;
      }

      if (e.key === "Enter" && flatRows[clampedIndex]) {
        e.preventDefault();
        activateRow(flatRows[clampedIndex], e.metaKey || e.ctrlKey);
        return;
      }

      if (e.key === "Tab") {
        e.preventDefault();
        if (visibleTabs.length <= 1) return;
        const idx = visibleTabs.indexOf(activeTab);
        const delta = e.shiftKey ? -1 : 1;
        const next = visibleTabs[(idx + delta + visibleTabs.length) % visibleTabs.length];
        if (next) {
          setActiveTab(next);
          setSelectedIndex(0);
        }
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (activeTab !== "all") {
          setActiveTab("all");
          setSelectedIndex(0);
        } else {
          closePalette();
        }
      }
    },
    [
      canFilterByArea,
      persistSourceMode,
      effectiveSourceMode,
      activeTab,
      flatRows,
      clampedIndex,
      activateRow,
      visibleTabs,
      closePalette,
    ],
  );

  if (!open) return null;

  const renderActionIcon = (action: QuickAction): ReactNode => {
    if (action.swatch) {
      return (
        <span
          aria-hidden
          className="fig-key shrink-0"
          style={{
            borderColor: action.swatch.border,
            background: `linear-gradient(135deg, ${action.swatch.ground} 50%, ${action.swatch.accent} 50%)`,
          }}
        />
      );
    }
    const cls = "w-4 h-4 text-ink-3 shrink-0";
    switch (action.icon) {
      case "ask":
        return <Sparkles className={cls} strokeWidth={1.5} />;
      case "shortcuts":
        return <Keyboard className={cls} strokeWidth={1.5} />;
      case "wish":
        return <MessageSquarePlus className={cls} strokeWidth={1.5} />;
      case "print":
        return <Printer className={cls} strokeWidth={1.5} />;
      case "export":
        return <Download className={cls} strokeWidth={1.5} />;
      case "refresh":
        return <RefreshCw className={cls} strokeWidth={1.5} />;
      case "theme":
        return <Palette className={cls} strokeWidth={1.5} />;
      case "motion":
        return <Sparkles className={cls} strokeWidth={1.5} />;
      case "observer":
        return observerMode ? (
          <EyeOff className={cls} strokeWidth={1.5} />
        ) : (
          <Eye className={cls} strokeWidth={1.5} />
        );
      case "readonly":
        return <Lock className={cls} strokeWidth={1.5} />;
      case "sidebar":
        return <PanelLeft className={cls} strokeWidth={1.5} />;
    }
  };

  let flatIdx = 0;

  return (
    <div
      data-palette-root
      className="cmd-palette-backdrop print-hidden"
      onClick={closePalette}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Globalt søk"
        className="palette-dialog cmd-palette-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top hairline progress sweep (shown only after 120ms delay) */}
        <div className={cn("palette-loader", showLoader && "is-loading")} aria-hidden />

        {/* Search input + removable scope chip */}
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[color:var(--border)] flex-wrap sm:flex-nowrap">
          <Search className="w-4 h-4 text-ink-3 shrink-0" strokeWidth={1.5} />

          {activeTab !== "all" && (
            <button
              type="button"
              onClick={() => {
                setActiveTab("all");
                inputRef.current?.focus();
              }}
              aria-label={`Fjern filter ${TAB_LABELS[activeTab]}`}
              className="palette-scope-chip"
            >
              <span>{TAB_LABELS[activeTab]}</span>
              <X className="w-3 h-3" strokeWidth={1.5} aria-hidden />
            </button>
          )}

          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label="Søk i hele LifeOS"
            value={query}
            onChange={(e) => updateQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={
              activeTab === "all"
                ? "Søk i sider, TELOS, arbeid, wiki, minne, ønsker eller handlinger…"
                : `Søk i ${TAB_LABELS[activeTab]}…`
            }
            className="flex-1 min-w-[140px] bg-transparent text-[15px] text-ink-1 placeholder:text-ink-3 outline-none caret-[color:var(--primary)]"
          />

          {query && (
            <button
              type="button"
              onClick={() => {
                updateQuery("");
                inputRef.current?.focus();
              }}
              aria-label="Tøm søkefelt"
              className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] text-ink-3 hover:text-ink-1 hover:bg-[color:var(--primary-soft)] cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          )}

          <kbd className="shortcut-kbd shrink-0">Esc</kbd>
        </div>

        {/* 2-way contextual source switch + spread output (F-062, F-065) */}
        <div className="palette-spread-bar">
          {canFilterByArea ? (
            <div
              role="radiogroup"
              aria-label="Søkekilde"
              className="palette-source-switch"
            >
              <button
                type="button"
                role="radio"
                aria-checked={effectiveSourceMode === "all"}
                onClick={() => {
                  persistSourceMode("all");
                  inputRef.current?.focus();
                }}
                className={cn(
                  "palette-source-btn",
                  effectiveSourceMode === "all" && "is-active",
                )}
              >
                Hele LifeOS
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveSourceMode === "area"}
                onClick={() => {
                  persistSourceMode("area");
                  inputRef.current?.focus();
                }}
                className={cn(
                  "palette-source-btn",
                  effectiveSourceMode === "area" && "is-active",
                )}
              >
                Kun {areaLabel(currentArea)}
              </button>
              <span className="mono text-[12px] text-ink-3 hidden sm:inline">
                {modKey}{modSep}S
              </span>
            </div>
          ) : (
            <span className="mono text-[12px] text-ink-3">Hele LifeOS</span>
          )}

          <output
            aria-live="polite"
            className="mono text-[12px] text-ink-3 tabular-nums"
          >
            {statusMessage
              ? statusMessage
              : query.trim()
                ? totalMatches > 0
                  ? `${totalMatches} treff på ${placeCount} ${placeCount === 1 ? "sted" : "steder"}`
                  : showLoader
                    ? "Søker…"
                    : "Ingen treff"
                : `${enabledEntries.length} aktive sider`}
          </output>
        </div>

        {/* Location tabs (underline only, tabular counts with 100+) */}
        <div
          role="tablist"
          aria-label="Søkefilter"
          className="flex items-center gap-4 px-4 pt-2 border-b border-[color:var(--border)] overflow-x-auto"
        >
          {visibleTabs.map((id) => {
            const isSelected = activeTab === id;
            const remoteGroup = remoteResp?.groups.find((g) => g.id === id);
            const countText = formatGroupCount(tabCounts[id], remoteGroup?.more);
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => {
                  setActiveTab(id);
                  inputRef.current?.focus();
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 pb-2 -mb-px mono text-[12px] uppercase tracking-[0.08em] whitespace-nowrap bg-transparent border-0 border-b cursor-pointer shrink-0",
                  isSelected
                    ? "text-ink-1 border-[color:var(--primary)]"
                    : "text-ink-2 border-transparent hover:text-ink-1",
                )}
              >
                <span>{TAB_LABELS[id]}</span>
                <span className="text-ink-3 tabular-nums">{countText}</span>
              </button>
            );
          })}
        </div>

        {/* Truncation notice when backend hits budget or limit (F-061) */}
        {remoteResp?.truncated && (
          <div className="palette-truncation" role="status">
            <span className="fig-key" style={{ color: "var(--warn)" }} aria-hidden />
            <span>
              {remoteResp.cutReason === "budget"
                ? "Søket nådde tidsgrensen og viser de beste treffene. Skriv mer presist eller velg en fane."
                : "Flere treff ble avkortet av resultatgrensen. Velg en gruppe for opptil 30 treff."}
            </span>
          </div>
        )}

        {/* Grouped listbox */}
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="Søkeresultater"
          className="max-h-[52vh] overflow-y-auto p-2"
        >
          {flatRows.length === 0 ? (
            <div className="px-4 py-10 text-center text-[14px] text-ink-2 flex flex-col items-center gap-3">
              <span>
                {showLoader
                  ? "Søker…"
                  : query.trim()
                    ? `Ingen treff for «${query.trim()}»${activeTab !== "all" ? ` i ${TAB_LABELS[activeTab]}` : ""}`
                    : "Skriv for å søke i hele LifeOS"}
              </span>
              {query.trim() && isEnabled({ module: "ask" }) && (
                <button
                  type="button"
                  onClick={() => openAskPanel({ transferQuery: query })}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>Prøv i Spør AI ({modKey}{modSep}J)</span>
                </button>
              )}
            </div>
          ) : (
            groupedSections.map((group, gIdx) => (
              <div
                key={group.key}
                role="group"
                aria-label={group.label}
                className={cn(gIdx > 0 && "mt-2 pt-2 border-t border-[color:var(--line-1)]")}
              >
                <div className="flex items-center justify-between px-3 py-1.5">
                  <span className="label-caps text-ink-3">{group.label}</span>
                  <span className="mono text-[12px] text-ink-3 tabular-nums">
                    {formatGroupCount(group.totalCount, group.more)}
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {group.rows.map((row) => {
                    const idx = flatIdx++;
                    const isSelected = idx === clampedIndex;
                    const optId = `${optionPrefix}-opt-${idx}`;
                    const rowClass = cn(
                      "w-full text-left px-3 py-2 flex items-center gap-3 rounded-[10px] border cursor-pointer",
                      isSelected
                        ? "bg-[color:var(--primary-soft)] border-[color:var(--primary)] text-ink-1"
                        : "border-transparent bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1",
                    );

                    if (row.kind === "show-all") {
                      return (
                        <button
                          key={row.id}
                          id={optId}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onMouseEnter={() => setSelectedIndex(idx)}
                          onClick={() => activateRow(row, false)}
                          className={cn(rowClass, "palette-show-all")}
                        >
                          <span className="flex-1 min-w-0 mono text-[12px] text-ink-1">
                            Alle {formatGroupCount(row.totalCount, row.more)} i {row.groupLabel}
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
                        </button>
                      );
                    }

                    if (row.kind === "page") {
                      const Icon = row.entry.icon;
                      return (
                        <button
                          key={row.id}
                          id={optId}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onMouseEnter={() => setSelectedIndex(idx)}
                          onClick={(e) => activateRow(row, e.metaKey || e.ctrlKey)}
                          className={rowClass}
                        >
                          <Icon className="w-4 h-4 text-ink-3 shrink-0" strokeWidth={1.5} />
                          <span className="flex-1 min-w-0 text-[14px] text-ink-1 break-words">
                            <HighlightText text={row.entry.label} query={query} />
                          </span>
                          <span className="shrink-0 mono text-[12px] text-ink-3">
                            {row.entry.href}
                          </span>
                        </button>
                      );
                    }

                    if (row.kind === "remote") {
                      return (
                        <button
                          key={row.id}
                          id={optId}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onMouseEnter={() => setSelectedIndex(idx)}
                          onClick={(e) => activateRow(row, e.metaKey || e.ctrlKey)}
                          className={rowClass}
                        >
                          <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                            <span className="text-[14px] text-ink-1 break-words">
                              <HighlightText text={row.hit.title} query={query} />
                            </span>
                            {(row.hit.excerpt || row.hit.subtitle) && (
                              <span className="text-[13px] text-ink-2 leading-snug break-words">
                                <HighlightText
                                  text={row.hit.excerpt || row.hit.subtitle || ""}
                                  query={query}
                                />
                              </span>
                            )}
                          </span>
                          {row.hit.badge && (
                            <span className="shrink-0 px-2 py-0.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] uppercase tracking-[0.06em] text-ink-3">
                              {row.hit.badge}
                            </span>
                          )}
                        </button>
                      );
                    }

                    return (
                      <button
                        key={row.id}
                        id={optId}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onMouseEnter={() => setSelectedIndex(idx)}
                        onClick={() => activateRow(row, false)}
                        className={rowClass}
                      >
                        {renderActionIcon(row.action)}
                        <span className="flex-1 min-w-0 text-[14px] text-ink-1 break-words">
                          <HighlightText text={row.action.label} query={query} />
                        </span>
                        {row.action.hint && (
                          <span className="shrink-0 mono text-[12px] text-ink-3">
                            {row.action.hint}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer keyboard hints + clickable `? snarveier` & `⌘J spør AI` (F-066) */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-t border-[color:var(--border)] mono text-[12px] text-ink-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>↑↓ velg</span>
            <span>⏎ åpne</span>
            <span>{modKey}{modSep}⏎ ny fane</span>
            <span>Tab gruppe</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openShortcutsModal()}
              className="palette-footer-btn"
            >
              <HelpCircle className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
              <span>? snarveier</span>
            </button>
            {isEnabled({ module: "ask" }) && (
              <button
                type="button"
                onClick={() => openAskPanel({ transferQuery: query })}
                className="palette-footer-btn"
              >
                <Sparkles className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden />
                <span>{modKey}{modSep}J spør AI</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
