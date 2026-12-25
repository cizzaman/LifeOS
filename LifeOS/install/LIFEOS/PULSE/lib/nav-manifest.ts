/**
 * Canonical navigation, shortcut, module, search-area, and observer-scope manifest.
 *
 * Pure TypeScript with zero React, Lucide, Node, or Bun dependencies so it can be
 * consumed directly by Pulse backend modules, CLI audits, and the Observability UI.
 */

export type NavSectionId = "overview" | "domains" | "knowledge" | "operations";
export type ObserverScope = "full" | "fine" | "open";
export type SearchArea =
  | "all"
  | "telos"
  | "projects"
  | "work"
  | "wiki"
  | "memory"
  | "system";

export interface NavSectionDef {
  id: NavSectionId;
  label: string;
  labelNb: string;
}

export interface NavManifestEntry {
  href: string;
  label: string;
  /** Navnet i den nye visningen, der menyen og forsiden er på norsk. */
  labelNb: string;
  iconName: string;
  section: NavSectionId;
  subgroup?: string;
  module?: string;
  goKey?: string;
  searchArea: SearchArea;
  observerScope: ObserverScope;
  keywords: string[];
}

export interface HiddenRouteEntry {
  href: string;
  label: string;
  parentHref?: string;
  module?: string;
  searchArea: SearchArea;
  observerScope: ObserverScope;
}

export interface GoShortcutItem {
  key: string;
  href: string;
  label: string;
  section: NavSectionId;
  subgroup?: string;
  module?: string;
}

export const NAV_SECTIONS: readonly NavSectionDef[] = [
  { id: "overview", label: "Overview", labelNb: "Oversikt" },
  { id: "domains", label: "Domains", labelNb: "Områder" },
  { id: "knowledge", label: "Knowledge", labelNb: "Kunnskap" },
  { id: "operations", label: "Operations", labelNb: "Drift" },
] as const;

export const SUBGROUP_NB: Readonly<Record<string, string>> = {
  "Agents & AI": "Agenter og AI",
  "Workflow & Governance": "Arbeid og styring",
  "System & Telemetry": "System og målinger",
};

export const NAV_ENTRIES: readonly NavManifestEntry[] = [
  // ── Overview ──
  {
    href: "/",
    label: "Home",
    labelNb: "Forsiden",
    iconName: "Home",
    section: "overview",
    goKey: "h",
    searchArea: "telos",
    observerScope: "fine",
    keywords: ["dashboard", "pulse", "start", "hjem"],
  },
  {
    href: "/life",
    label: "Life",
    labelNb: "Livet nå",
    iconName: "Compass",
    section: "overview",
    goKey: "l",
    searchArea: "all",
    observerScope: "full",
    keywords: ["overview", "today", "snapshot", "dashboard", "rings"],
  },
  {
    href: "/telos",
    label: "TELOS",
    labelNb: "TELOS",
    iconName: "Target",
    section: "overview",
    module: "telos",
    goKey: "t",
    searchArea: "telos",
    observerScope: "fine",
    keywords: ["goals", "mål", "maal", "mission", "problems", "strategies"],
  },
  {
    href: "/work",
    label: "Work",
    labelNb: "Arbeid",
    iconName: "FolderKanban",
    section: "overview",
    module: "work",
    goKey: "w",
    searchArea: "work",
    observerScope: "fine",
    keywords: ["kanban", "sessions", "tasks", "projects", "repos", "sites"],
  },
  {
    href: "/dashboards",
    label: "Dashboards",
    labelNb: "Dashbord",
    iconName: "LayoutDashboard",
    section: "overview",
    module: "dashboards",
    goKey: "b",
    searchArea: "all",
    observerScope: "fine",
    keywords: ["dashbord", "cards", "custom", "charts", "metrics"],
  },
  {
    href: "/worklist",
    label: "Worklist",
    labelNb: "Arbeidsliste",
    iconName: "ListTodo",
    section: "overview",
    module: "worklist",
    goKey: "q",
    searchArea: "work",
    observerScope: "full",
    keywords: ["arbeidsliste", "queue", "tasks", "oppgaver", "todo"],
  },

  // ── Domains ──
  {
    href: "/health",
    label: "Health",
    labelNb: "Helse",
    iconName: "Activity",
    section: "domains",
    module: "health",
    searchArea: "all",
    observerScope: "fine",
    keywords: ["sleep", "fitness", "helse", "trening"],
  },
  {
    href: "/anatomy",
    label: "Anatomy",
    labelNb: "Anatomi",
    iconName: "PersonStanding",
    section: "domains",
    module: "anatomy",
    searchArea: "all",
    observerScope: "open",
    keywords: ["anatomi", "atlas", "body", "3d", "muscles", "skeleton", "joints"],
  },
  {
    href: "/finances",
    label: "Finances",
    labelNb: "Økonomi",
    iconName: "DollarSign",
    section: "domains",
    module: "finances",
    searchArea: "all",
    observerScope: "fine",
    keywords: ["money", "burn", "expenses", "revenue", "økonomi", "okonomi"],
  },
  {
    href: "/business",
    label: "Business",
    labelNb: "Firma",
    iconName: "Briefcase",
    section: "domains",
    module: "business",
    searchArea: "all",
    observerScope: "full",
    keywords: ["company", "newsletter"],
  },
  {
    href: "/services",
    label: "Services",
    labelNb: "Tjenester",
    iconName: "Tag",
    section: "domains",
    module: "services",
    searchArea: "all",
    observerScope: "full",
    keywords: ["tjenester", "tilbud", "offers", "packages", "consulting", "skills"],
  },
  {
    href: "/growth",
    label: "Growth",
    labelNb: "Vekst",
    iconName: "TrendingUp",
    section: "domains",
    module: "growth",
    searchArea: "all",
    observerScope: "full",
    keywords: ["metrics", "subscribers", "audience"],
  },
  {
    href: "/content",
    label: "Content",
    labelNb: "Innhold",
    iconName: "Clapperboard",
    section: "domains",
    module: "content",
    searchArea: "all",
    observerScope: "full",
    keywords: ["videos", "pipeline", "conveyor"],
  },
  {
    href: "/local",
    label: "Local",
    labelNb: "Nærmiljø",
    iconName: "MapPin",
    section: "domains",
    module: "local",
    searchArea: "all",
    observerScope: "full",
    keywords: ["civic", "crime", "city"],
  },
  {
    href: "/travel",
    label: "Travel Map",
    labelNb: "Reisekart",
    iconName: "Globe",
    section: "domains",
    module: "travel",
    searchArea: "all",
    observerScope: "full",
    keywords: ["reisekart", "atlas", "globe", "places", "countries", "visits", "trips"],
  },
  {
    href: "/gear",
    label: "Gear",
    labelNb: "Utstyr",
    iconName: "Boxes",
    section: "domains",
    module: "gear",
    searchArea: "all",
    observerScope: "full",
    keywords: ["assets", "inventory", "own", "stuff"],
  },
  {
    href: "/books",
    label: "Books",
    labelNb: "Bøker",
    iconName: "Library",
    section: "domains",
    module: "books",
    searchArea: "all",
    observerScope: "full",
    keywords: ["reading", "library", "favorites", "authors", "bøker", "boker"],
  },
  {
    href: "/air",
    label: "Air",
    labelNb: "Luft",
    iconName: "Wind",
    section: "domains",
    module: "air",
    searchArea: "all",
    observerScope: "full",
    keywords: ["airquality", "sensors", "co2", "pm25", "rooms"],
  },

  // ── Knowledge ──
  {
    href: "/memory",
    label: "Cortex",
    labelNb: "Minnet (Cortex)",
    iconName: "Brain",
    section: "knowledge",
    module: "memory",
    goKey: "m",
    searchArea: "memory",
    observerScope: "full",
    keywords: ["memory", "knowledge", "wiki", "notes", "archive", "graph", "søk", "sok"],
  },
  {
    href: "/synapse",
    label: "Synapse",
    labelNb: "Synapse",
    iconName: "Share2",
    section: "knowledge",
    module: "synapse",
    searchArea: "memory",
    observerScope: "full",
    keywords: ["ideas", "capture", "router", "amber"],
  },
  {
    href: "/x-likes",
    label: "X Likes",
    labelNb: "Likt på X",
    iconName: "Heart",
    section: "knowledge",
    module: "xlikes",
    searchArea: "memory",
    observerScope: "full",
    keywords: ["x-likes", "twitter", "bookmarks", "posts", "liked", "archive"],
  },
  {
    href: "/atlas",
    label: "Atlas",
    labelNb: "Atlas",
    iconName: "Waypoints",
    section: "knowledge",
    module: "atlas",
    searchArea: "memory",
    observerScope: "full",
    keywords: ["graph", "assets", "estate", "infrastructure", "blast radius", "domains", "workers", "current state"],
  },
  {
    href: "/pages",
    label: "Pages",
    labelNb: "Egne sider",
    iconName: "FileCode",
    section: "knowledge",
    module: "pages",
    searchArea: "wiki",
    observerScope: "full",
    keywords: ["html", "documents", "user pages", "notes"],
  },
  {
    href: "/docs",
    label: "Docs",
    labelNb: "Dokumentasjon",
    iconName: "BookOpen",
    section: "knowledge",
    module: "docs",
    goKey: "d",
    searchArea: "wiki",
    observerScope: "open",
    keywords: ["dokumentasjon", "ordliste", "documentation", "wiki", "portal", "glossary"],
  },
  {
    href: "/workshop",
    label: "Workshop",
    labelNb: "Verksted",
    iconName: "Wrench",
    section: "knowledge",
    module: "workshop",
    goKey: "k",
    searchArea: "wiki",
    observerScope: "fine",
    keywords: ["verksted", "verktøy", "verktoy", "sandbox", "modules", "canvas", "blocks"],
  },

  // ── Operations: Agents & AI ──
  {
    href: "/agents",
    label: "Agents",
    labelNb: "Agenter",
    iconName: "UsersRound",
    section: "operations",
    subgroup: "Agents & AI",
    goKey: "a",
    searchArea: "system",
    observerScope: "fine",
    keywords: ["system", "vitals", "runs", "meta", "spør", "spor"],
  },
  {
    href: "/harness",
    label: "Harness",
    labelNb: "Mål i arbeid",
    iconName: "Cpu",
    section: "operations",
    subgroup: "Agents & AI",
    module: "harness",
    searchArea: "system",
    observerScope: "fine",
    keywords: ["harness", "continuous", "autonomous", "mcp", "computer-use", "browser-use", "goals", "decisions", "daily"],
  },
  {
    href: "/voice",
    label: "Voice",
    labelNb: "Tale",
    iconName: "Mic",
    section: "operations",
    subgroup: "Agents & AI",
    module: "voice",
    searchArea: "system",
    observerScope: "fine",
    keywords: ["voice", "dictation", "relay", "tex", "opptak", "whisper", "transcribe", "inbox", "mic", "tale", "diktering"],
  },
  {
    href: "/assistant",
    label: "Assistant",
    labelNb: "Assistent",
    iconName: "Bot",
    section: "operations",
    subgroup: "Agents & AI",
    module: "da",
    searchArea: "system",
    observerScope: "full",
    keywords: ["chat", "ask", "spør", "spor", "da"],
  },
  {
    href: "/algorithm",
    label: "Algorithm",
    labelNb: "Algoritmen",
    iconName: "Workflow",
    section: "operations",
    subgroup: "Agents & AI",
    module: "algorithm",
    searchArea: "system",
    observerScope: "open",
    keywords: ["thinking", "doctrine", "rules", "loop"],
  },
  {
    href: "/skills",
    label: "Skills",
    labelNb: "Ferdigheter",
    iconName: "Zap",
    section: "operations",
    subgroup: "Agents & AI",
    searchArea: "system",
    observerScope: "fine",
    keywords: ["capabilities", "tools", "verktøy", "verktoy"],
  },
  {
    href: "/hooks",
    label: "Hooks",
    labelNb: "Hooks",
    iconName: "Webhook",
    section: "operations",
    subgroup: "Agents & AI",
    searchArea: "system",
    observerScope: "open",
    keywords: ["events", "triggers"],
  },

  // ── Operations: Workflow & Governance ──
  {
    href: "/wishes",
    label: "Wishes",
    labelNb: "Ønsker",
    iconName: "MessageSquarePlus",
    section: "operations",
    subgroup: "Workflow & Governance",
    module: "wishes",
    goKey: "e",
    searchArea: "system",
    observerScope: "full",
    keywords: ["endringsønsker", "ønsker", "endringsonsker", "onsker", "feedback", "requests", "issues"],
  },
  {
    href: "/approvals",
    label: "Approvals",
    labelNb: "Godkjenninger",
    iconName: "CheckCircle2",
    section: "operations",
    subgroup: "Workflow & Governance",
    module: "approvals",
    goKey: "g",
    searchArea: "system",
    observerScope: "full",
    keywords: ["godkjenning", "godkjenninger", "confirm", "pending", "actions", "review"],
  },
  {
    href: "/automations",
    label: "Automations",
    labelNb: "Automasjoner",
    iconName: "Repeat",
    section: "operations",
    subgroup: "Workflow & Governance",
    module: "automations",
    goKey: "u",
    searchArea: "system",
    observerScope: "fine",
    keywords: ["automasjoner", "schedules", "triggers", "rules", "flows"],
  },
  {
    href: "/upgrades",
    label: "Upgrades",
    labelNb: "Forbedringer",
    iconName: "Sparkles",
    section: "operations",
    subgroup: "Workflow & Governance",
    module: "upgrades",
    searchArea: "system",
    observerScope: "open",
    keywords: ["hypotheses", "recommendations", "improvements", "directives", "proposals"],
  },
  {
    href: "/bunker",
    label: "Bunker",
    labelNb: "Bunker",
    iconName: "Container",
    section: "operations",
    subgroup: "Workflow & Governance",
    module: "bunker",
    searchArea: "system",
    observerScope: "full",
    keywords: ["apps", "chassis"],
  },
  {
    href: "/arbol",
    label: "Arbol",
    labelNb: "Arbol",
    iconName: "TreePine",
    section: "operations",
    subgroup: "Workflow & Governance",
    searchArea: "system",
    observerScope: "open",
    keywords: ["workers", "pipeline"],
  },

  // ── Operations: System & Telemetry ──
  {
    href: "/jobs",
    label: "Jobs",
    labelNb: "Jobber",
    iconName: "Clock",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "jobs",
    goKey: "j",
    searchArea: "system",
    observerScope: "open",
    keywords: ["cron", "scheduled", "timers", "systemd", "jobber"],
  },
  {
    href: "/traffic",
    label: "Traffic",
    labelNb: "Trafikk",
    iconName: "Radio",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "traffic",
    goKey: "r",
    searchArea: "system",
    observerScope: "open",
    keywords: ["trafikk", "requests", "mcp", "telemetry", "http"],
  },
  {
    href: "/security",
    label: "Security",
    labelNb: "Sikkerhet",
    iconName: "ShieldCheck",
    section: "operations",
    subgroup: "System & Telemetry",
    goKey: "s",
    searchArea: "system",
    observerScope: "full",
    keywords: ["monitoring", "audit", "sikkerhet", "tls"],
  },
  {
    href: "/privacy",
    label: "Privacy",
    labelNb: "Personvern",
    iconName: "Lock",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "privacy",
    goKey: "p",
    searchArea: "system",
    observerScope: "open",
    keywords: ["personvern", "transparency", "ai", "data", "retention"],
  },
  {
    href: "/shortcuts",
    label: "Shortcuts",
    labelNb: "Snarveier",
    iconName: "Keyboard",
    section: "operations",
    subgroup: "System & Telemetry",
    goKey: "x",
    searchArea: "system",
    observerScope: "open",
    keywords: ["hurtigtaster", "snarveier", "søk", "sok", "keys", "keyboard", "hotkeys"],
  },
  {
    href: "/conduit",
    label: "Conduit",
    labelNb: "Conduit",
    iconName: "Radar",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "conduit",
    searchArea: "system",
    observerScope: "full",
    keywords: ["sensors"],
  },
  {
    href: "/ledger",
    label: "Ledger",
    labelNb: "Endringslogg",
    iconName: "ScrollText",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "ledger",
    searchArea: "system",
    observerScope: "open",
    keywords: ["versions", "updates", "deploys", "drift", "integrity", "registry", "changelog", "events"],
  },
  {
    href: "/performance",
    label: "Perf",
    labelNb: "Ytelse",
    iconName: "BarChart3",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "performance",
    searchArea: "system",
    observerScope: "full",
    keywords: ["performance", "latency", "p95"],
  },
  {
    href: "/usage",
    label: "Usage",
    labelNb: "Forbruk",
    iconName: "Gauge",
    section: "operations",
    subgroup: "System & Telemetry",
    module: "usage",
    searchArea: "system",
    observerScope: "full",
    keywords: ["tokens", "cost", "limits"],
  },
] as const;

export const HIDDEN_ROUTES: readonly HiddenRouteEntry[] = [
  {
    href: "/telos/item",
    label: "TELOS Item",
    parentHref: "/telos",
    module: "telos",
    searchArea: "telos",
    observerScope: "full",
  },
  {
    href: "/memory/graph",
    label: "Cortex Graph",
    parentHref: "/memory",
    module: "memory",
    searchArea: "memory",
    observerScope: "full",
  },
  {
    href: "/memory/knowledge",
    label: "Knowledge Archive",
    parentHref: "/memory",
    module: "memory",
    searchArea: "memory",
    observerScope: "full",
  },
  {
    href: "/knowledge",
    label: "Knowledge",
    parentHref: "/memory",
    module: "memory",
    searchArea: "memory",
    observerScope: "full",
  },
  {
    href: "/knowledge/graph",
    label: "Knowledge Graph",
    parentHref: "/memory",
    module: "memory",
    searchArea: "memory",
    observerScope: "full",
  },
  {
    href: "/assets",
    label: "Assets",
    parentHref: "/gear",
    module: "gear",
    searchArea: "all",
    observerScope: "full",
  },
  {
    href: "/projects",
    label: "Projects",
    parentHref: "/work",
    module: "work",
    searchArea: "projects",
    observerScope: "full",
  },
  {
    href: "/hypotheses",
    label: "Hypotheses",
    parentHref: "/upgrades",
    module: "upgrades",
    searchArea: "system",
    observerScope: "full",
  },
  {
    href: "/system",
    label: "System",
    parentHref: "/docs",
    searchArea: "system",
    observerScope: "fine",
  },
  {
    href: "/system/graph",
    label: "System Graph",
    parentHref: "/memory",
    searchArea: "system",
    observerScope: "full",
  },
  {
    href: "/wishes/access",
    label: "Wishes Access",
    parentHref: "/wishes",
    module: "wishes",
    searchArea: "system",
    observerScope: "full",
  },
  {
    href: "/docs/print",
    label: "Docs Print",
    parentHref: "/docs",
    module: "docs",
    searchArea: "wiki",
    observerScope: "open",
  },
] as const;

export const ALL_MANIFEST_ROUTES: readonly string[] = [
  ...NAV_ENTRIES.map((e) => e.href),
  ...HIDDEN_ROUTES.map((r) => r.href),
];

const ENTRY_BY_HREF = new Map<string, NavManifestEntry | HiddenRouteEntry>([
  ...NAV_ENTRIES.map((e) => [e.href, e] as const),
  ...HIDDEN_ROUTES.map((r) => [r.href, r] as const),
]);

export function normalizeRoutePath(pathname: string | null | undefined): string {
  if (!pathname) return "/";
  const withoutQuery = pathname.split(/[?#]/, 1)[0] ?? "/";
  const cleaned = withoutQuery.replace(/\/+$/, "");
  return cleaned || "/";
}

export function findManifestEntry(
  pathname: string | null | undefined,
): NavManifestEntry | HiddenRouteEntry | null {
  const path = normalizeRoutePath(pathname);
  const direct = ENTRY_BY_HREF.get(path);
  if (direct) return direct;

  const segments = path.split("/").filter(Boolean);
  for (let i = segments.length - 1; i > 0; i--) {
    const prefix = "/" + segments.slice(0, i).join("/");
    const match = ENTRY_BY_HREF.get(prefix);
    if (match) return match;
  }
  return null;
}

export function isKnownRoutePath(pathname: string | null | undefined): boolean {
  const path = normalizeRoutePath(pathname);
  return ENTRY_BY_HREF.has(path);
}

export function isNavHrefActive(href: string, pathname: string | null): boolean {
  const path = normalizeRoutePath(pathname);
  if (href === "/") return path === "/";
  if (href === "/memory") {
    return (
      path === "/memory" ||
      path.startsWith("/memory/") ||
      path === "/knowledge" ||
      path.startsWith("/knowledge/")
    );
  }
  if (href === "/work") {
    return path === "/work" || path.startsWith("/work/") || path === "/projects";
  }
  if (href === "/gear") {
    return path === "/gear" || path.startsWith("/gear/") || path === "/assets";
  }
  if (href === "/upgrades") {
    return path === "/upgrades" || path.startsWith("/upgrades/") || path === "/hypotheses";
  }
  return path === href || path.startsWith(`${href}/`);
}

export function sectionForPath(pathname: string | null): NavSectionId {
  for (const entry of NAV_ENTRIES) {
    if (isNavHrefActive(entry.href, pathname)) {
      return entry.section;
    }
  }
  const hidden = findManifestEntry(pathname);
  if (hidden && "parentHref" in hidden && hidden.parentHref) {
    for (const entry of NAV_ENTRIES) {
      if (entry.href === hidden.parentHref) return entry.section;
    }
  }
  return "overview";
}

export function searchAreaForPath(pathname: string | null): SearchArea {
  const path = normalizeRoutePath(pathname);
  const entry = findManifestEntry(path);
  if (entry) return entry.searchArea;
  return "all";
}

export function pageTitleForPath(
  pathname: string | null,
  siteTitle = "LifeOS Pulse",
): string {
  const path = normalizeRoutePath(pathname);
  if (path === "/") return siteTitle;
  const entry = findManifestEntry(path);
  if (!entry) return siteTitle;
  return `${entry.label} · ${siteTitle}`;
}

export function observerScopesMap(): Record<string, ObserverScope> {
  const out: Record<string, ObserverScope> = {};
  for (const entry of NAV_ENTRIES) {
    out[entry.href] = entry.observerScope;
  }
  for (const route of HIDDEN_ROUTES) {
    out[route.href] = route.observerScope;
  }
  return out;
}

export type ModuleFilterInput =
  | Record<string, boolean>
  | ((item: { module?: string }) => boolean)
  | null
  | undefined;

export function goShortcutsForModules(
  enabled?: ModuleFilterInput,
): GoShortcutItem[] {
  const isAllowed = (entry: NavManifestEntry): boolean => {
    if (!enabled || !entry.module) return true;
    if (typeof enabled === "function") return enabled(entry);
    return enabled[entry.module] !== false;
  };

  const out: GoShortcutItem[] = [];
  for (const entry of NAV_ENTRIES) {
    if (!entry.goKey) continue;
    if (!isAllowed(entry)) continue;
    out.push({
      key: entry.goKey,
      href: entry.href,
      label: entry.label,
      section: entry.section,
      subgroup: entry.subgroup,
      module: entry.module,
    });
  }
  return out;
}
