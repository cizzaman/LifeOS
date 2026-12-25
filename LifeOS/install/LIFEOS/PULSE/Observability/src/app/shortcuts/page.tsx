"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import Link from "next/link";
import {
  ArrowRight,
  Check,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatusBadge,
  TabBar,
  type Dim,
  type TabSpec,
} from "@/components/ui/chrome";
import { DataTable, type DataTableColumn } from "@/components/controls";
import { usePageSections } from "@/contexts/PageSectionsContext";
import {
  NAV_ENTRIES,
  NAV_SECTIONS,
  goShortcutsForModules,
  type GoShortcutItem,
} from "@/lib/nav-manifest";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import {
  SHORTCUT_TRIGGERED_EVENT,
  type ShortcutAction,
} from "@/lib/shortcuts";
import {
  normalizeSearchText,
  safeLocalUrl,
} from "@/lib/palette/search-kit";
import { cn } from "@/lib/utils";

type OsPref = "mac" | "other";
type PracticeStepId =
  | "slash"
  | "tabs"
  | "row-move"
  | "row-check"
  | "switcher"
  | "escape"
  | "help"
  | "palette";
type DemoTabId = "alle" | "planlagt" | "fullfort";
type ShortcutGroupId = "AI & søk" | "På siden" | "Navigasjon & skall";

interface ShortcutSpec {
  id: string;
  group: ShortcutGroupId;
  action: string;
  context: string;
  /** Each entry in `combos` is one alternative chord; tokens inside a chord are combined (e.g. ["MOD", "K"]). */
  combos: readonly (readonly string[])[];
  /** Optional range display such as 1–9 */
  rangeDisplay?: [string, string];
  synonyms: readonly string[];
}

interface PracticeStepDef {
  id: PracticeStepId;
  order: number;
  title: string;
  hint: string;
  combos: readonly (readonly string[])[];
  rangeDisplay?: [string, string];
}

interface DemoRow {
  id: string;
  name: string;
  category: "Drift" | "Minne" | "Dokumentasjon" | "Sikkerhet";
  cadence: string;
  status: "planlagt" | "fullfort";
  durationMin: number;
}

const OS_PREF_STORAGE_KEY = "shell-os-pref";

const PAGE_SECTIONS = [
  { id: "sok", label: "Søk & OS" },
  { id: "oving", label: "Øvingssone" },
  { id: "katalog", label: "Snarveiskatalog" },
  { id: "ga-til", label: "Gå til (g + tast)" },
] as const;

const QUICK_SYNONYMS = [
  "søk",
  "palett",
  "ai",
  "spør",
  "meny",
  "fane",
  "rad",
  "gå til",
  "lukk",
] as const;

const SHORTCUT_CATALOG: readonly ShortcutSpec[] = [
  {
    id: "palette",
    group: "AI & søk",
    action: "Åpne søkepalett",
    context: "Global",
    combos: [["MOD", "K"]],
    synonyms: [
      "søk",
      "sok",
      "palett",
      "kommando",
      "kommandopalett",
      "search",
      "palette",
      "command",
      "find",
      "finn",
      "hopp",
      "naviger",
    ],
  },
  {
    id: "ask",
    group: "AI & søk",
    action: "Åpne Spør-panel (overfører søketekst)",
    context: "Global",
    combos: [["MOD", "J"]],
    synonyms: [
      "ai",
      "spør",
      "spor",
      "ask",
      "assistent",
      "chat",
      "prompt",
      "hjelp",
      "søk",
      "palett",
    ],
  },
  {
    id: "ask-context",
    group: "AI & søk",
    action: "Spør AI med aktiv side eller valgt rad",
    context: "Global / rad",
    combos: [["MOD", "SHIFT", "J"]],
    synonyms: [
      "ai",
      "spør",
      "spor",
      "ask",
      "kontekst",
      "context",
      "rad",
      "row",
      "side",
    ],
  },
  {
    id: "smart-slash",
    group: "AI & søk",
    action: "Smart søk (fokuserer sidesøk først, ellers palett)",
    context: "Global / side",
    combos: [["/"]],
    synonyms: [
      "søk",
      "sok",
      "sidesøk",
      "filter",
      "filtrer",
      "palett",
      "search",
      "find",
      "slash",
      "skråstrek",
    ],
  },
  {
    id: "palette-source",
    group: "AI & søk",
    action: "Bytt mellom kun denne siden og alle kilder i søkepalett",
    context: "I søkepalett",
    combos: [["MOD", "S"], ["ALT", "S"]],
    synonyms: [
      "søk",
      "palett",
      "kilde",
      "scope",
      "område",
      "source",
      "filter",
    ],
  },
  {
    id: "tab-index",
    group: "På siden",
    action: "Bytt direkte til fane 1–9",
    context: "Sider med faner",
    combos: [],
    rangeDisplay: ["1", "9"],
    synonyms: [
      "fane",
      "faner",
      "tab",
      "tabs",
      "bytt",
      "velg",
      "nummer",
      "tall",
    ],
  },
  {
    id: "tab-step",
    group: "På siden",
    action: "Forrige / neste fane",
    context: "Sider med faner",
    combos: [["h"], ["l"]],
    synonyms: [
      "fane",
      "faner",
      "tab",
      "tabs",
      "forrige",
      "neste",
      "venstre",
      "høyre",
      "prev",
      "next",
    ],
  },
  {
    id: "row-move",
    group: "På siden",
    action: "Flytt radmarkering ned / opp",
    context: "Tabeller & lister",
    combos: [["j"], ["k"]],
    synonyms: [
      "rad",
      "rader",
      "tabell",
      "liste",
      "row",
      "rows",
      "table",
      "list",
      "opp",
      "ned",
      "naviger",
      "flytt",
    ],
  },
  {
    id: "row-open",
    group: "På siden",
    action: "Åpne markert rad",
    context: "Når rad er markert",
    combos: [["Enter"], ["o"]],
    synonyms: [
      "rad",
      "row",
      "åpne",
      "apne",
      "open",
      "detaljer",
      "velg",
      "enter",
    ],
  },
  {
    id: "row-open-new-tab",
    group: "På siden",
    action: "Åpne markert rad i ny fane",
    context: "Når rad er markert",
    combos: [["MOD", "Enter"]],
    synonyms: [
      "rad",
      "row",
      "fane",
      "ny fane",
      "new tab",
      "åpne",
      "open",
    ],
  },
  {
    id: "row-check",
    group: "På siden",
    action: "Kryss av eller fjern avkrysning på markert rad",
    context: "Rader med avkrysningsboks",
    combos: [["x"]],
    synonyms: [
      "rad",
      "row",
      "kryss",
      "avkrysning",
      "merk",
      "velg",
      "checkbox",
      "check",
      "select",
      "toggle",
    ],
  },
  {
    id: "row-ask",
    group: "På siden",
    action: "Spør AI om markert rad",
    context: "Når rad er markert",
    combos: [["a"]],
    synonyms: [
      "ai",
      "spør",
      "spor",
      "ask",
      "rad",
      "row",
      "kontekst",
    ],
  },
  {
    id: "switcher",
    group: "På siden",
    action: "Fokuser velger eller nedtrekksliste på siden",
    context: "Sider med velger",
    combos: [["s"]],
    synonyms: [
      "velger",
      "nedtrekk",
      "filter",
      "kategori",
      "select",
      "switcher",
      "dropdown",
      "bytt",
    ],
  },
  {
    id: "new-item",
    group: "På siden",
    action: "Opprett nytt element på aktiv side",
    context: "Sider med Ny-knapp",
    combos: [["n"]],
    synonyms: [
      "ny",
      "nytt",
      "opprett",
      "legg til",
      "new",
      "create",
      "add",
    ],
  },
  {
    id: "period-step",
    group: "På siden",
    action: "Forrige / neste periode",
    context: "Sider med periodevelger",
    combos: [["ALT", "←"], ["ALT", "→"]],
    synonyms: [
      "periode",
      "dato",
      "måned",
      "uke",
      "forrige",
      "neste",
      "period",
      "date",
      "prev",
      "next",
    ],
  },
  {
    id: "sidebar-toggle",
    group: "Navigasjon & skall",
    action: "Skjul eller vis venstremeny",
    context: "Global",
    combos: [["MOD", "B"], ["["]],
    synonyms: [
      "meny",
      "sidemeny",
      "venstremeny",
      "sidebar",
      "menu",
      "skjul",
      "vis",
      "kollaps",
      "lukk",
      "toggle",
    ],
  },
  {
    id: "shortcuts-modal",
    group: "Navigasjon & skall",
    action: "Vis eller skjul snarveisoversikt (modal)",
    context: "Global",
    combos: [["?"], ["MOD", "/"]],
    synonyms: [
      "hjelp",
      "snarvei",
      "snarveier",
      "hurtigtast",
      "hurtigtaster",
      "modal",
      "lukk",
      "help",
      "shortcuts",
      "hotkeys",
      "keys",
    ],
  },
  {
    id: "go-chord",
    group: "Navigasjon & skall",
    action: "Start «Gå til»-akkord (2 sek vindu + bokstav)",
    context: "Global",
    combos: [["g"]],
    synonyms: [
      "gå til",
      "ga til",
      "naviger",
      "hopp",
      "side",
      "rute",
      "meny",
      "go",
      "goto",
      "jump",
      "navigate",
    ],
  },
  {
    id: "escape-chain",
    group: "Navigasjon & skall",
    action: "4-stegs Esc: lukk dialog → avbryt g → forlat søk → tøm radmarkering",
    context: "Global",
    combos: [["Esc"]],
    synonyms: [
      "lukk",
      "avbryt",
      "tøm",
      "fjern",
      "markering",
      "rad",
      "søk",
      "dialog",
      "modal",
      "close",
      "cancel",
      "clear",
      "dismiss",
      "escape",
    ],
  },
];

const PRACTICE_STEPS: readonly PracticeStepDef[] = [
  {
    id: "slash",
    order: 1,
    title: "Fokuser søkefelt",
    hint: "Trykk / (og Esc for å gå ut igjen)",
    combos: [["/"]],
  },
  {
    id: "tabs",
    order: 2,
    title: "Bytt fane i demo-tabellen",
    hint: "Trykk 1–3, h eller l",
    combos: [["h"], ["l"]],
    rangeDisplay: ["1", "3"],
  },
  {
    id: "row-move",
    order: 3,
    title: "Flytt radmarkering",
    hint: "Trykk j eller k for å markere en øvingsrad",
    combos: [["j"], ["k"]],
  },
  {
    id: "row-check",
    order: 4,
    title: "Kryss av markert rad",
    hint: "Trykk x mens en øvingsrad er markert",
    combos: [["x"]],
  },
  {
    id: "switcher",
    order: 5,
    title: "Fokuser velger",
    hint: "Trykk s for å hoppe til kategorivelgeren",
    combos: [["s"]],
  },
  {
    id: "escape",
    order: 6,
    title: "Tøm radmarkering",
    hint: "Trykk Esc når en rad er markert",
    combos: [["Esc"]],
  },
  {
    id: "help",
    order: 7,
    title: "Åpne snarveismodal",
    hint: "Trykk ? (lukk igjen med Esc eller ?)",
    combos: [["?"]],
  },
  {
    id: "palette",
    order: 8,
    title: "Åpne søkepalett",
    hint: "Trykk hurtigtasten for palett (lukk med Esc)",
    combos: [["MOD", "K"]],
  },
];

const DEMO_ROWS: readonly DemoRow[] = [
  {
    id: "demo-healthcheck",
    name: "Daglig helsesjekk",
    category: "Drift",
    cadence: "Daglig 07:00",
    status: "fullfort",
    durationMin: 2,
  },
  {
    id: "demo-memory",
    name: "Minne-konsolidering",
    category: "Minne",
    cadence: "Søndag 20:00",
    status: "planlagt",
    durationMin: 8,
  },
  {
    id: "demo-docs",
    name: "Dokumentasjonskontroll",
    category: "Dokumentasjon",
    cadence: "Ved bygg",
    status: "fullfort",
    durationMin: 4,
  },
  {
    id: "demo-backup",
    name: "Sikkerhetskopi",
    category: "Sikkerhet",
    cadence: "Daglig 03:00",
    status: "planlagt",
    durationMin: 5,
  },
];

const SECTION_LABELS: Record<string, string> = Object.fromEntries(
  NAV_SECTIONS.map((s) => [s.id, s.label]),
);

const KEYWORDS_BY_HREF: ReadonlyMap<string, readonly string[]> = new Map(
  NAV_ENTRIES.map((e) => [e.href, e.keywords]),
);

function detectPlatformOs(): OsPref {
  if (typeof navigator === "undefined") return "mac";
  const platform = navigator.platform || navigator.userAgent || "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "mac" : "other";
}

function readStoredOsPref(): OsPref {
  if (typeof window === "undefined") return "mac";
  try {
    const raw = window.localStorage.getItem(OS_PREF_STORAGE_KEY)?.trim().toLowerCase();
    if (raw === "mac") return "mac";
    if (raw === "other" || raw === "win" || raw === "windows" || raw === "linux") {
      return "other";
    }
  } catch {
    // Ignore storage access failures
  }
  return detectPlatformOs();
}

function formatKeyToken(token: string, os: OsPref): string {
  if (token === "MOD") return os === "mac" ? "⌘" : "Ctrl";
  if (token === "SHIFT") return os === "mac" ? "⇧" : "Shift";
  if (token === "ALT") return os === "mac" ? "⌥" : "Alt";
  return token;
}

function formatCombo(tokens: readonly string[], os: OsPref): string {
  const mapped = tokens.map((t) => formatKeyToken(t, os));
  if (os === "mac") {
    return mapped.join("");
  }
  return mapped.join("+");
}

function KeyCap({ children }: { children: React.ReactNode }) {
  return <kbd className="shortcut-kbd">{children}</kbd>;
}

function ShortcutKeycaps({
  combos,
  rangeDisplay,
  os,
}: {
  combos: readonly (readonly string[])[];
  rangeDisplay?: [string, string];
  os: OsPref;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {rangeDisplay && (
        <span className="inline-flex items-center gap-1">
          <KeyCap>{rangeDisplay[0]}</KeyCap>
          <span className="mono text-[12px] text-ink-3">–</span>
          <KeyCap>{rangeDisplay[1]}</KeyCap>
        </span>
      )}
      {rangeDisplay && combos.length > 0 && (
        <span className="mono text-[12px] text-ink-3">/</span>
      )}
      {combos.map((combo, idx) => (
        <span key={idx} className="inline-flex items-center gap-1">
          {idx > 0 && <span className="mono text-[12px] text-ink-3">/</span>}
          <KeyCap>{formatCombo(combo, os)}</KeyCap>
        </span>
      ))}
    </span>
  );
}

function matchesMultiWordQuery(query: string, fields: readonly string[]): boolean {
  const normQuery = normalizeSearchText(query).trim();
  if (!normQuery) return true;
  const terms = normQuery.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = fields.map((f) => normalizeSearchText(f)).join(" ");
  return terms.every((term) => haystack.includes(term));
}

function mapActionToPracticeStep(action: ShortcutAction): PracticeStepId | null {
  switch (action.type) {
    case "focus-page-search":
    case "open-palette-from-slash":
      return "slash";
    case "select-tab-index":
    case "step-tab":
      return "tabs";
    case "move-row":
      return "row-move";
    case "toggle-row-checkbox":
      return "row-check";
    case "focus-switcher":
      return "switcher";
    case "escape":
      return action.step === "clear-row" ? "escape" : null;
    case "toggle-shortcuts":
      return "help";
    case "open-palette":
      return "palette";
    default:
      return null;
  }
}

export default function ShortcutsPage() {
  usePageSections(PAGE_SECTIONS);
  const isEnabled = useEnabledModules();

  const [osPref, setOsPref] = useState<OsPref>("mac");
  const [filterQuery, setFilterQuery] = useState("");
  const [demoTab, setDemoTab] = useState<DemoTabId>("alle");
  const [demoSearch, setDemoSearch] = useState("");
  const [demoCategory, setDemoCategory] = useState<string>("alle");
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [triedSteps, setTriedSteps] = useState<ReadonlySet<PracticeStepId>>(() => new Set());
  const [liveStatus, setLiveStatus] = useState<string>("0 av 8 prøvd.");

  const macBtnRef = useRef<HTMLButtonElement>(null);
  const otherBtnRef = useRef<HTMLButtonElement>(null);
  const switcherRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    setOsPref(readStoredOsPref());
  }, []);

  const updateOsPref = useCallback((next: OsPref) => {
    setOsPref(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(OS_PREF_STORAGE_KEY, next);
      } catch {
        // Ignore restricted storage contexts
      }
    }
  }, []);

  const handleOsKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      const next: OsPref = osPref === "mac" ? "other" : "mac";
      updateOsPref(next);
      if (next === "mac") macBtnRef.current?.focus();
      else otherBtnRef.current?.focus();
    }
  };

  // Track real keyboard shortcuts triggered via KeyboardProvider
  useEffect(() => {
    const onTriggered = (event: Event) => {
      const detail = (event as CustomEvent<{ action?: ShortcutAction }>).detail;
      const action = detail?.action;
      if (!action) return;
      if (action.type === "escape" && document.activeElement === switcherRef.current) {
        switcherRef.current?.blur();
      }
      const stepId = mapActionToPracticeStep(action);
      if (!stepId) return;

      setTriedSteps((prev) => {
        if (prev.has(stepId)) return prev;
        const next = new Set(prev);
        next.add(stepId);
        const stepDef = PRACTICE_STEPS.find((s) => s.id === stepId);
        const count = next.size;
        if (count >= PRACTICE_STEPS.length) {
          setLiveStatus(`Alle ${PRACTICE_STEPS.length} av ${PRACTICE_STEPS.length} snarveier prøvd.`);
        } else if (stepDef) {
          setLiveStatus(`Prøvde «${stepDef.title}». ${count} av ${PRACTICE_STEPS.length} prøvd.`);
        }
        return next;
      });
    };

    window.addEventListener(SHORTCUT_TRIGGERED_EVENT, onTriggered);
    return () => window.removeEventListener(SHORTCUT_TRIGGERED_EVENT, onTriggered);
  }, []);

  const resetPractice = useCallback(() => {
    setTriedSteps(new Set());
    setDemoTab("alle");
    setDemoSearch("");
    setDemoCategory("alle");
    setCheckedIds(new Set());
    setLiveStatus(`Øvingssone nullstilt. 0 av ${PRACTICE_STEPS.length} prøvd.`);
  }, []);

  const toggleDemoRow = useCallback((id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const goItems = useMemo(() => goShortcutsForModules(isEnabled), [isEnabled]);

  const filteredCatalog = useMemo(() => {
    return SHORTCUT_CATALOG.filter((item) =>
      matchesMultiWordQuery(filterQuery, [
        item.action,
        item.group,
        item.context,
        ...item.synonyms,
        ...item.combos.map((c) => formatCombo(c, "mac")),
        ...item.combos.map((c) => formatCombo(c, "other")),
        ...(item.rangeDisplay ? [item.rangeDisplay.join("-"), ...item.rangeDisplay] : []),
      ]),
    );
  }, [filterQuery]);

  const filteredGoItems = useMemo(() => {
    return goItems.filter((item) => {
      const manifestKeywords = KEYWORDS_BY_HREF.get(item.href) ?? [];
      return matchesMultiWordQuery(filterQuery, [
        item.label,
        item.href,
        `g ${item.key}`,
        `g+${item.key}`,
        "gå til",
        "ga til",
        "goto",
        "naviger",
        "meny",
        SECTION_LABELS[item.section] ?? item.section,
        item.subgroup ?? "",
        ...manifestKeywords,
      ]);
    });
  }, [goItems, filterQuery]);

  const demoTabs = useMemo<TabSpec<DemoTabId>[]>(() => {
    const planlagtCount = DEMO_ROWS.filter((r) => r.status === "planlagt").length;
    const fullfortCount = DEMO_ROWS.filter((r) => r.status === "fullfort").length;
    return [
      { id: "alle", label: "Alle", badge: DEMO_ROWS.length },
      { id: "planlagt", label: "Planlagt", badge: planlagtCount },
      { id: "fullfort", label: "Fullført", badge: fullfortCount },
    ];
  }, []);

  const visibleDemoRows = useMemo(() => {
    return DEMO_ROWS.filter((row) => {
      if (demoTab !== "alle" && row.status !== demoTab) return false;
      if (demoCategory !== "alle" && row.category !== demoCategory) return false;
      if (
        demoSearch.trim() &&
        !matchesMultiWordQuery(demoSearch, [row.name, row.category, row.cadence, row.status])
      ) {
        return false;
      }
      return true;
    });
  }, [demoTab, demoCategory, demoSearch]);

  const demoColumns = useMemo<DataTableColumn<DemoRow>[]>(
    () => [
      {
        id: "checked",
        label: "Merk",
        sortType: false,
        render: (row) => (
          <label className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] cursor-pointer">
            <input
              type="checkbox"
              checked={checkedIds.has(row.id)}
              onChange={() => toggleDemoRow(row.id)}
              aria-label={`Merk ${row.name}`}
              className="w-4 h-4 accent-[color:var(--primary)] cursor-pointer"
            />
          </label>
        ),
      },
      {
        id: "name",
        label: "Oppgave",
        sortType: "text",
        accessor: (row) => row.name,
        render: (row) => (
          <span className="text-[13px] font-medium text-ink-1 break-words min-w-0">
            {row.name}
          </span>
        ),
      },
      {
        id: "category",
        label: "Kategori",
        sortType: "text",
        accessor: (row) => row.category,
        render: (row) => <Pill dim="neutral">{row.category}</Pill>,
      },
      {
        id: "cadence",
        label: "Frekvens",
        sortType: "text",
        accessor: (row) => row.cadence,
        render: (row) => (
          <span className="mono text-[12px] text-ink-2">{row.cadence}</span>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "text",
        accessor: (row) => (row.status === "fullfort" ? "Fullført" : "Planlagt"),
        render: (row) => (
          <StatusBadge dim={row.status === "fullfort" ? "ok" : "blue"}>
            {row.status === "fullfort" ? "Fullført" : "Planlagt"}
          </StatusBadge>
        ),
      },
      {
        id: "durationMin",
        label: "Tid",
        align: "right",
        sortType: "number",
        accessor: (row) => row.durationMin,
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 tabular-nums">
            {row.durationMin} min
          </span>
        ),
      },
    ],
    [checkedIds, toggleDemoRow],
  );

  const catalogColumns = useMemo<DataTableColumn<ShortcutSpec>[]>(
    () => [
      {
        id: "keys",
        label: "Tast",
        sortType: false,
        render: (row) => (
          <ShortcutKeycaps
            combos={row.combos}
            rangeDisplay={row.rangeDisplay}
            os={osPref}
          />
        ),
        exportValue: (row) =>
          [
            ...(row.rangeDisplay ? [`${row.rangeDisplay[0]}–${row.rangeDisplay[1]}`] : []),
            ...row.combos.map((c) => formatCombo(c, osPref)),
          ].join(" / "),
      },
      {
        id: "action",
        label: "Handling",
        sortType: "text",
        accessor: (row) => row.action,
        render: (row) => (
          <span className="text-[13px] text-ink-1 break-words min-w-0">
            {row.action}
          </span>
        ),
      },
      {
        id: "group",
        label: "Kategori",
        sortType: "text",
        accessor: (row) => row.group,
        render: (row) => <Pill dim="neutral">{row.group}</Pill>,
      },
      {
        id: "context",
        label: "Kontekst",
        sortType: "text",
        accessor: (row) => row.context,
        render: (row) => (
          <span className="mono text-[12px] text-ink-2 break-words min-w-0">
            {row.context}
          </span>
        ),
      },
    ],
    [osPref],
  );

  const triedCount = triedSteps.size;
  const totalSteps = PRACTICE_STEPS.length;
  const progressPct = Math.round((triedCount / totalSteps) * 100);
  const hasFilter = filterQuery.trim().length > 0;
  const totalMatches = filteredCatalog.length + filteredGoItems.length;

  const renderGoGrid = (items: readonly GoShortcutItem[]) => {
    if (items.length === 0) {
      return (
        <EmptyState
          inline
          title="Ingen aktive Gå til-mål treffer filteret"
          hint="Tøm filteret for å se alle aktive sider."
          action={
            hasFilter ? (
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                className="min-h-[40px] px-3 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
              >
                Nullstill filter
              </button>
            ) : undefined
          }
        />
      );
    }

    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
        {items.map((item) => (
          <Link
            key={`${item.key}-${item.href}`}
            href={safeLocalUrl(item.href, "/")}
            className="flex items-center justify-between gap-3 min-h-[44px] px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 no-underline min-w-0"
          >
            <span className="flex flex-col gap-0.5 min-w-0">
              <span className="text-[14px] font-medium text-ink-1 break-words min-w-0">
                {item.label}
              </span>
              <span className="mono text-[12px] text-ink-3 break-words min-w-0">
                {item.href}
                {item.subgroup ? ` · ${item.subgroup}` : ""}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5 shrink-0">
              <KeyCap>g</KeyCap>
              <KeyCap>{item.key}</KeyCap>
              <ArrowRight className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} aria-hidden="true" />
            </span>
          </Link>
        ))}
      </div>
    );
  };

  return (
    <PageShell>
      <PageHeader
        title="Tastatursnarveier"
        subtitle="Full oversikt, sanntids synonymfilter og interaktiv øvingssone for hele tastaturmotoren i Pulse."
        actions={
          <div
            role="radiogroup"
            aria-label="Operativsystem for tastatursnarveier"
            onKeyDown={handleOsKeyDown}
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
          >
            <button
              ref={macBtnRef}
              type="button"
              role="radio"
              aria-checked={osPref === "mac"}
              tabIndex={osPref === "mac" ? 0 : -1}
              onClick={() => updateOsPref("mac")}
              className={cn(
                "min-h-[40px] px-3 py-1.5 rounded-[8px] border mono text-[12px] font-normal cursor-pointer",
                osPref === "mac"
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                  : "border-transparent bg-transparent text-ink-2 hover:text-ink-1",
              )}
            >
              Mac (⌘)
            </button>
            <button
              ref={otherBtnRef}
              type="button"
              role="radio"
              aria-checked={osPref === "other"}
              tabIndex={osPref === "other" ? 0 : -1}
              onClick={() => updateOsPref("other")}
              className={cn(
                "min-h-[40px] px-3 py-1.5 rounded-[8px] border mono text-[12px] font-normal cursor-pointer",
                osPref === "other"
                  ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                  : "border-transparent bg-transparent text-ink-2 hover:text-ink-1",
              )}
            >
              Windows / Linux (Ctrl)
            </button>
          </div>
        }
      />

      {/* Section 1: Real-time synonym filter */}
      <section id="sok" className="scroll-mt-6">
        <Panel>
          <PanelHeader
            title="Finn snarvei"
            meta={
              hasFilter
                ? `${totalMatches} treff`
                : `${SHORTCUT_CATALOG.length} snarveier · ${goItems.length} Gå til-mål`
            }
          />
          <div className="flex flex-col gap-3">
            <div className="relative flex items-center">
              <Search
                className="w-4 h-4 text-ink-3 absolute left-3.5 pointer-events-none"
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <input
                type="search"
                data-page-search=""
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                aria-label="Filtrer snarveier med norske eller engelske synonymer"
                placeholder="Søk etter snarvei eller handling (f.eks. søk, palett, ai, spør, meny, fane, rad, gå til, lukk)…"
                className="w-full min-h-[44px] pl-10 pr-24 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
              />
              <div className="absolute right-1.5 flex items-center gap-1.5">
                {hasFilter ? (
                  <button
                    type="button"
                    onClick={() => setFilterQuery("")}
                    aria-label="Tøm filter"
                    className="inline-flex items-center gap-1 min-h-[40px] px-2.5 rounded-[8px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
                    <span>Tøm</span>
                  </button>
                ) : (
                  <span className="pr-1.5">
                    <KeyCap>/</KeyCap>
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mono text-[12px] text-ink-3 mr-1">Hurtigfilter:</span>
              {QUICK_SYNONYMS.map((word) => {
                const active =
                  normalizeSearchText(filterQuery).trim() === normalizeSearchText(word);
                return (
                  <button
                    key={word}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilterQuery(active ? "" : word)}
                    className={cn(
                      "min-h-[40px] px-3 py-1.5 rounded-[10px] border mono text-[12px] cursor-pointer",
                      active
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
                    )}
                  >
                    {word}
                  </button>
                );
              })}
            </div>

            <div className="sr-only" aria-live="polite">
              {hasFilter
                ? `${totalMatches} snarveier treffer «${filterQuery}».`
                : `Viser alle ${SHORTCUT_CATALOG.length} snarveier og ${goItems.length} Gå til-mål.`}
            </div>
          </div>

          {/* Immediate filtered preview when query is active so user sees results without scrolling */}
          {hasFilter && (
            <div className="mt-5 pt-5 border-t border-line-1 flex flex-col gap-4">
              {totalMatches === 0 ? (
                <EmptyState
                  inline
                  title={`Ingen treff for «${filterQuery}»`}
                  hint="Prøv et annet norsk eller engelsk nøkkelord, som «søk», «ai», «fane», «rad» eller «lukk»."
                  action={
                    <button
                      type="button"
                      onClick={() => setFilterQuery("")}
                      className="min-h-[40px] px-3 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                    >
                      Nullstill filter
                    </button>
                  }
                />
              ) : (
                <>
                  {filteredCatalog.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <div className="label-caps">Treff i snarveier ({filteredCatalog.length})</div>
                      <ul className="list-none m-0 p-0 flex flex-col gap-1.5">
                        {filteredCatalog.map((item) => (
                          <li
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
                          >
                            <div className="flex flex-col gap-0.5 min-w-0">
                              <span className="text-[14px] text-ink-1 break-words min-w-0">
                                {item.action}
                              </span>
                              <span className="mono text-[12px] text-ink-3 break-words min-w-0">
                                {item.group} · {item.context}
                              </span>
                            </div>
                            <ShortcutKeycaps
                              combos={item.combos}
                              rangeDisplay={item.rangeDisplay}
                              os={osPref}
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {filteredGoItems.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <div className="label-caps">Treff i Gå til ({filteredGoItems.length})</div>
                      {renderGoGrid(filteredGoItems)}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </Panel>
      </section>

      {/* Section 2: Live 8-point interactive practice zone (placed before reference DataTable so j/k/x hit practice rows first) */}
      <section id="oving" className="scroll-mt-6">
        <Panel dim={triedCount === totalSteps ? "ok" : "blue"}>
          <PanelHeader
            title="Øvingssone — prøv snarveiene live"
            meta={`${triedCount} av ${totalSteps} prøvd`}
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge dim={triedCount === totalSteps ? "ok" : "blue"}>
                  {triedCount} av {totalSteps} prøvd
                </StatusBadge>
                <button
                  type="button"
                  onClick={resetPractice}
                  className="inline-flex items-center gap-1.5 min-h-[40px] px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] bg-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.5} aria-hidden="true" />
                  <span>Nullstill</span>
                </button>
              </div>
            }
          />

          <p className="text-[14px] text-ink-2 leading-relaxed mb-4">
            Bruk tastaturet direkte mot demo-tabellen under. Hver snarvei krysses av automatisk i
            sanntid når du faktisk utfører den.
          </p>

          {/* Hairline progress indicator + polite live region */}
          <div className="flex flex-col gap-2 mb-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mono text-[12px] text-ink-2">
              <span aria-live="polite">{liveStatus}</span>
              <span className="tabular-nums">{progressPct}%</span>
            </div>
            <div
              className="progress-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={totalSteps}
              aria-valuenow={triedCount}
              aria-label="Fremdrift i øvingssonen"
            >
              <div
                className="progress-bar-fill"
                style={{
                  width: `${progressPct}%`,
                  background: triedCount === totalSteps ? "var(--ok)" : "var(--primary)",
                }}
              />
            </div>
          </div>

          {/* 8-point live checklist */}
          <ol className="list-none m-0 p-0 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 mb-6">
            {PRACTICE_STEPS.map((step) => {
              const done = triedSteps.has(step.id);
              const markerDim: Dim = done ? "ok" : "neutral";
              return (
                <li
                  key={step.id}
                  data-practice-step={step.id}
                  data-practice-done={done ? "true" : "false"}
                  className={cn(
                    "flex flex-col justify-between gap-2.5 p-3 rounded-[10px] border",
                    done
                      ? "border-[color:var(--border-strong)] bg-[color:var(--surface-subtle)]"
                      : "border-[color:var(--border)] bg-[color:var(--surface)]",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <Marker dim={markerDim} filled={done} shape="circle" />
                      <span className="mono text-[12px] text-ink-3 tabular-nums">
                        {step.order}.
                      </span>
                      <span className="text-[13px] font-medium text-ink-1 break-words min-w-0">
                        {step.title}
                      </span>
                    </span>
                    {done && (
                      <Check
                        className="w-4 h-4 text-ink-1 shrink-0"
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                    )}
                  </div>

                  <p className="text-[12px] text-ink-2 leading-relaxed m-0">
                    {step.hint}
                  </p>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-1">
                    <ShortcutKeycaps
                      combos={step.combos}
                      rangeDisplay={step.rangeDisplay}
                      os={osPref}
                    />
                    <span className="mono text-[12px] text-ink-3">
                      {done ? "Prøvd" : "Ikke prøvd"}
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>

          {/* Interactive 3-tab demo table with local [data-page-search], [data-shortcut-switcher], and 4 generic LifeOS rows */}
          <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="label-caps text-ink-1">Interaktiv demo-tabell</div>
              <span className="mono text-[12px] text-ink-3 tabular-nums">
                {checkedIds.size} av {DEMO_ROWS.length} avkrysset
              </span>
            </div>

            <TabBar
              tabs={demoTabs}
              active={demoTab}
              onChange={(nextTab) => setDemoTab(nextTab)}
            />

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5 min-w-0">
                <span className="mono text-[12px] text-ink-2">
                  Lokalt søk i demo-tabell (<KeyCap>/</KeyCap>)
                </span>
                <input
                  type="search"
                  data-page-search=""
                  value={demoSearch}
                  onChange={(e) => setDemoSearch(e.target.value)}
                  placeholder="Filtrer øvingsrader (f.eks. minne, sikkerhet)…"
                  className="w-full min-h-[42px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
                />
              </label>

              <label className="flex flex-col gap-1.5 min-w-0">
                <span className="mono text-[12px] text-ink-2">
                  Kategorivelger (<KeyCap>s</KeyCap>)
                </span>
                <select
                  ref={switcherRef}
                  data-shortcut-switcher=""
                  data-shortcut-label="Kategorivelger i øvingssone"
                  aria-label="Filtrer øvingsrader etter kategori"
                  value={demoCategory}
                  onChange={(e) => setDemoCategory(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.currentTarget.blur();
                    }
                  }}
                  className="w-full min-h-[42px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)] cursor-pointer"
                >
                  <option value="alle">Alle kategorier</option>
                  <option value="Drift">Drift</option>
                  <option value="Minne">Minne</option>
                  <option value="Dokumentasjon">Dokumentasjon</option>
                  <option value="Sikkerhet">Sikkerhet</option>
                </select>
              </label>
            </div>

            <DataTable
              columns={demoColumns}
              rows={visibleDemoRows}
              rowKey={(row) => row.id}
              getRowLabel={(row) => row.name}
              ariaLabel="Øvingstabell for tastatursnarveier"
              emptyLabel="Ingen øvingsrader passer med filteret. Trykk Nullstill for å gjenopprette."
            />
          </div>
        </Panel>
      </section>

      {/* Section 3: Complete sortable shortcut catalog */}
      <section id="katalog" className="scroll-mt-6">
        <Panel>
          <PanelHeader
            title="Snarveiskatalog"
            meta={`${filteredCatalog.length} av ${SHORTCUT_CATALOG.length} · ${osPref === "mac" ? "Mac (⌘)" : "Windows / Linux (Ctrl)"}`}
          />
          <DataTable
            columns={catalogColumns}
            rows={filteredCatalog}
            rowKey={(row) => row.id}
            getRowLabel={(row) => row.action}
            exportFilename="lifeos-tastatursnarveier"
            exportLabel="CSV"
            ariaLabel="Oversikt over tastatursnarveier i LifeOS Pulse"
            emptyLabel="Ingen snarveier passer med søket."
          />
        </Panel>
      </section>

      {/* Section 4: Dynamic clickable g + key list from nav-manifest */}
      <section id="ga-til" className="scroll-mt-6">
        <Panel>
          <PanelHeader
            title="Gå til (g + tast)"
            meta={`${filteredGoItems.length} aktive sider`}
          />
          <p className="text-[14px] text-ink-2 leading-relaxed mb-4">
            Trykk <KeyCap>g</KeyCap> etterfulgt av bokstaven innen 2 sekunder, eller klikk direkte
            på et mål under. Moduler som er slått av i <span className="mono text-[13px]">PULSE.toml</span>{" "}
            skjules automatisk.
          </p>
          {renderGoGrid(filteredGoItems)}
        </Panel>
      </section>
    </PageShell>
  );
}
