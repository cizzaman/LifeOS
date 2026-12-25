import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AiBadge,
  AiMark,
  AiUse,
  Breadcrumbs,
  DataTable,
  DatePicker,
  DocumentLink,
  FileInput,
  GoLink,
  MonthPicker,
  PeriodStep,
  ReportIssueLink,
  SearchableSelect,
  SecretReveal,
  SideGroup,
  SideSubnav,
  TreeTable,
  buildDataTableCsv,
  buildMonthGrid,
  buildReportIssueHref,
  filterSelectOptions,
  formatYearMonth,
  getIsoWeek,
  inferDocumentType,
  nextSortState,
  normalizeNorwegianSearch,
  parseYearMonth,
  sortTableRows,
  type DataTableColumn,
  type SelectOption,
  type TreeTableNode,
} from "./index";
import {
  Breadcrumbs as ChromeBreadcrumbs,
  EmptyState,
  TabBar,
  mergeCarriedParams,
} from "@/components/ui/chrome";
import { TechDetailsModal } from "@/components/ui/tooltip-modal";

describe("DataTable — 3-step sort, pinned rows, help sibling rule, and formula-safe CSV", () => {
  interface Row {
    id: string;
    name: string;
    score: number | null;
    updated: string;
    trend: Array<number | null>;
    pin?: "top" | "bottom";
  }

  const columns: DataTableColumn<Row>[] = [
    { id: "name", label: "Navn", sortType: "text", helpTip: "Forklaring av navn" },
    {
      id: "score",
      label: "Poeng",
      align: "right",
      sortType: "number",
      bar: { value: (r) => r.score, tone: "1" },
    },
    { id: "updated", label: "Dato", sortType: "date" },
    {
      id: "trend",
      label: "Trend",
      sortType: false,
      sparkline: { values: (r) => r.trend },
    },
  ];

  test("3-step sort cycles desc -> asc -> none for numbers/dates and asc -> desc -> none for text", () => {
    const n1 = nextSortState(null, "score", "number");
    expect(n1).toEqual({ columnId: "score", direction: "desc" });
    const n2 = nextSortState(n1, "score", "number");
    expect(n2).toEqual({ columnId: "score", direction: "asc" });
    expect(nextSortState(n2, "score", "number")).toBeNull();

    const d1 = nextSortState(null, "updated", "date");
    expect(d1).toEqual({ columnId: "updated", direction: "desc" });

    const t1 = nextSortState(null, "name", "text");
    expect(t1).toEqual({ columnId: "name", direction: "asc" });
    const t2 = nextSortState(t1, "name", "text");
    expect(t2).toEqual({ columnId: "name", direction: "desc" });
    expect(nextSortState(t2, "name", "text")).toBeNull();
  });

  test("sorts Norwegian æ/ø/å via Intl.Collator('nb'), sinks nulls, and keeps pinned rows anchored", () => {
    const sample: Row[] = [
      { id: "p-bot", name: "Totalt", score: 999, updated: "2026-12-01", trend: [1], pin: "bottom" },
      { id: "aa", name: "Ås", score: 5, updated: "2026-01-10", trend: [1, 2] },
      { id: "ae", name: "Ærø", score: null, updated: "2026-03-01", trend: [1, null] },
      { id: "oe", name: "Øst", score: 20, updated: "2026-02-01", trend: [2, 3] },
      { id: "p-top", name: "Festet topp", score: 1, updated: "2026-12-16", trend: [3], pin: "top" },
    ];

    const byName = sortTableRows(sample, columns, { columnId: "name", direction: "asc" }, (r) => r.pin ?? null);
    expect(byName.map((r) => r.id)).toEqual(["p-top", "ae", "oe", "aa", "p-bot"]);

    const byScoreDesc = sortTableRows(sample, columns, { columnId: "score", direction: "desc" }, (r) => r.pin ?? null);
    expect(byScoreDesc.map((r) => r.id)).toEqual(["p-top", "oe", "aa", "ae", "p-bot"]);

    const byScoreAsc = sortTableRows(sample, columns, { columnId: "score", direction: "asc" }, (r) => r.pin ?? null);
    // Null still sinks below real values in ascending mode
    expect(byScoreAsc.map((r) => r.id)).toEqual(["p-top", "aa", "oe", "ae", "p-bot"]);
  });

  test("renders empty, 1 row, >20 rows, shortcut attributes, and places help button OUTSIDE sort button", () => {
    const emptyHtml = renderToStaticMarkup(<DataTable columns={columns} rows={[]} />);
    expect(emptyHtml).toContain("Ingen rader å vise");

    const oneRow: Row[] = [
      { id: "r1", name: "En rad", score: 42, updated: "2026-12-16", trend: [1, 3, 2] },
    ];
    const oneHtml = renderToStaticMarkup(
      <DataTable columns={columns} rows={oneRow} exportFilename="rapport" />
    );
    expect(oneHtml).toContain('data-shortcut-row=""');
    expect(oneHtml).toContain('data-shortcut-label="En rad"');
    expect(oneHtml).toContain('aria-sort="none"');
    expect(oneHtml).toContain("data-table-bar-fill");
    expect(oneHtml).toContain("viz-sparkline");

    // Verify help icon button is never nested inside `.table-sort-button`
    const sortBtnMatch = oneHtml.match(/<button[^>]*class="[^"]*table-sort-button[^"]*"[^>]*>.*?<\/button>/);
    expect(sortBtnMatch).not.toBeNull();
    expect(sortBtnMatch![0]).not.toContain("help-tip");
    expect(oneHtml).toContain("help-tip");

    const manyRows: Row[] = Array.from({ length: 24 }, (_, i) => ({
      id: `r-${i}`,
      name: `Rad ${i + 1}`,
      score: i * 4,
      updated: "2026-12-16",
      trend: [i, i + 1],
    }));
    const manyHtml = renderToStaticMarkup(<DataTable columns={columns} rows={manyRows} />);
    expect(manyHtml).toContain("Rad 24");
  });

  test("CSV export applies UTF-8 BOM, semicolon delimiter, and formula injection guard", () => {
    const csv = buildDataTableCsv(
      [
        { id: "1", name: "=CMD|' /C calc'!A0", score: -5, updated: "+2026", trend: [] },
        { id: "2", name: "\uFF1DSUM(A1:A2)", score: 10, updated: "@evil", trend: [] },
      ],
      columns.slice(0, 3)
    );
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("'=CMD|' /C calc'!A0");
    expect(csv).toContain("'-5");
    expect(csv).toContain("'+2026");
    expect(csv).toContain("'\uFF1DSUM(A1:A2)");
    expect(csv).toContain("'@evil");
  });
});

describe("TreeTable", () => {
  const nodes: TreeTableNode<{ sum: number }>[] = [
    {
      id: "g1",
      label: "Inntekter",
      kind: "group",
      data: { sum: 150 },
      children: [
        { id: "c1", label: "Post A", kind: "item", data: { sum: 100 } },
        { id: "c2", label: "Post B", kind: "subtotal", data: { sum: 50 } },
      ],
    },
    { id: "tot", label: "Totalt", kind: "total", data: { sum: 150 } },
    { id: "chk", label: "Avvikskontroll", kind: "check", data: { sum: 0 } },
  ];

  test("renders empty, collapsible groups, aria-expanded/controls, and hidden print rows", () => {
    expect(
      renderToStaticMarkup(
        <TreeTable columns={[{ id: "sum", label: "Beløp", render: () => "0" }]} nodes={[]} />
      )
    ).toContain("Ingen rader");

    const html = renderToStaticMarkup(
      <TreeTable
        columns={[{ id: "sum", label: "Beløp", align: "right", render: (n) => n.data?.sum ?? 0 }]}
        nodes={nodes}
      />
    );
    expect(html).toContain("Utvid alle");
    expect(html).toContain("Lukk alle");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("aria-controls=");
    // Hidden children stay in DOM with `.tree-row` + `hidden` so @media print expands them
    expect(html).toMatch(/<tr[^>]*hidden=""[^>]*class="tree-row is-kind-item"[^>]*style="--level:1"/);
    expect(html).toContain("is-kind-total");
    expect(html).toContain("is-kind-check");
  });
});

describe("SearchableSelect — Norwegian æ/ø/å search", () => {
  const opts: SelectOption[] = [
    { value: "aas", label: "Ålesund", group: "Møre", hint: "Kystby" },
    { value: "oslo", label: "Oslo", group: "Østlandet" },
    { value: "oest", label: "Østfold", group: "Østlandet" },
    { value: "aero", label: "Ærlig analyse", group: "Notater" },
    { value: "cafe", label: "Café crème", group: "Notater", keywords: ["kaffe"] },
  ];

  test("preserves æ, ø, å distinctly while folding non-Norwegian diacritics", () => {
    expect(normalizeNorwegianSearch("Ålesund")).toBe("ålesund");
    expect(normalizeNorwegianSearch("A\u030alesund")).toBe("ålesund");
    expect(normalizeNorwegianSearch("Østfold")).toBe("østfold");
    expect(normalizeNorwegianSearch("Ærlig")).toBe("ærlig");
    expect(normalizeNorwegianSearch("Café crème")).toBe("cafe creme");

    // Searching "a" must NOT match "Ålesund" because å stays distinct from a
    const onlyA = filterSelectOptions([{ value: "1", label: "Ås" }, { value: "2", label: "Asker" }], "a");
    expect(onlyA.map((o) => o.value)).toEqual(["2"]);

    // Searching "å" matches Ålesund
    expect(filterSelectOptions(opts, "ålesund").map((o) => o.value)).toEqual(["aas"]);
    // Searching "ø" matches Østfold and Østlandet group items, not Oslo alone unless in group
    expect(filterSelectOptions(opts, "østfold").map((o) => o.value)).toEqual(["oest"]);
    // Searching "æ" matches Ærlig
    expect(filterSelectOptions(opts, "ærlig").map((o) => o.value)).toEqual(["aero"]);
    // Multi-word + folded diacritics
    expect(filterSelectOptions(opts, "cafe kaffe").map((o) => o.value)).toEqual(["cafe"]);
  });

  test("renders combobox trigger markup", () => {
    const html = renderToStaticMarkup(
      <SearchableSelect options={opts} value="aas" onChange={() => {}} label="Sted" />
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain("Ålesund");
  });
});

describe("DatePicker & MonthPicker — ISO week numbers & 6-week grid", () => {
  test("computes accurate ISO 8601 week numbers across year boundaries", () => {
    expect(getIsoWeek(new Date(2026, 0, 1, 12))).toBe(1);   // Thu 1 Jan 2026 -> W1
    expect(getIsoWeek(new Date(2025, 11, 29, 12))).toBe(1); // Mon 29 Dec 2025 -> W1 of 2026
    expect(getIsoWeek(new Date(2026, 11, 31, 12))).toBe(53); // Thu 31 Dec 2026 -> W53
    expect(getIsoWeek(new Date(2023, 0, 1, 12))).toBe(52);  // Sun 1 Jan 2023 -> W52 of 2022
    expect(getIsoWeek(new Date(2024, 0, 1, 12))).toBe(1);   // Mon 1 Jan 2024 -> W1
  });

  test("buildMonthGrid always produces 42 Monday-first cells", () => {
    for (let m = 0; m < 12; m++) {
      const grid = buildMonthGrid(2026, m, "2026-12-16");
      expect(grid).toHaveLength(42);
      // First cell must always be Monday (getDay() === 1)
      const [y, mo, d] = grid[0].iso.split("-").map(Number);
      expect(new Date(y, mo - 1, d, 12).getDay()).toBe(1);
    }
    const dec = buildMonthGrid(2026, 11, "2026-12-16");
    expect(dec.find((c) => c.iso === "2026-12-16")?.isToday).toBe(true);
  });

  test("renders DatePicker and MonthPicker triggers and parses YYYY-MM", () => {
    expect(formatYearMonth(2026, 11)).toBe("2026-12");
    expect(parseYearMonth("2026-12")).toEqual({ year: 2026, month: 11 });
    expect(parseYearMonth("2026-13")).toBeNull();

    const dp = renderToStaticMarkup(
      <DatePicker value="2026-12-16" onChange={() => {}} label="Dato" />
    );
    expect(dp).toContain("2026-12-16");
    expect(dp).toContain('aria-haspopup="dialog"');

    const mp = renderToStaticMarkup(
      <MonthPicker value="2026-12" onChange={() => {}} label="Måned" />
    );
    expect(mp).toContain("2026-12");
  });
});

describe("PeriodStep, DocumentLink, AiMark, Breadcrumbs", () => {
  test("PeriodStep renders data-period-steps, disabled bounds, and print-hidden buttons", () => {
    const html = renderToStaticMarkup(
      <PeriodStep label="Desember 2026" onPrev={() => {}} onNext={() => {}} canPrev={false} canNext />
    );
    expect(html).toContain("data-period-steps");
    expect(html).toContain("period-step-btn print-hidden");
    expect(html).toContain("disabled");
    expect(html).toContain("Desember 2026");
  });

  test("DocumentLink, GoLink, and FileInput render variants, unavailable state, and aria-live", () => {
    expect(inferDocumentType(undefined, "/docs/rapport.pdf")).toBe("PDF");
    expect(inferDocumentType(undefined, "/img/skjerm.png")).toBe("IMG");
    expect(inferDocumentType(undefined, "/data/tall.csv")).toBe("CSV");
    expect(inferDocumentType(undefined, "/docs/plan.md")).toBe("MD");

    const linkHtml = renderToStaticMarkup(
      <DocumentLink href="/docs/rapport.pdf" label="Årsrapport" variant="card" meta="124 KB" />
    );
    expect(linkHtml).toContain("is-card");
    expect(linkHtml).toContain('data-file-type="PDF"');

    const unavailHtml = renderToStaticMarkup(
      <DocumentLink label="Manglende fil" fileType="SQL" unavailable />
    );
    expect(unavailHtml).toContain('aria-disabled="true"');
    expect(unavailHtml).toContain("is-unavailable");

    const goHtml = renderToStaticMarkup(
      <GoLink href="https://example.com" direction="away">
        Åpne ekstern
      </GoLink>
    );
    expect(goHtml).toContain("go-link-away");

    const fileHtml = renderToStaticMarkup(<FileInput onFilesChange={() => {}} />);
    expect(fileHtml).toContain('aria-live="polite"');
    expect(fileHtml).toContain("Ingen fil valgt");
  });

  test("AiUse, AiMark, and AiBadge distinguish AI vs non-AI and statuses", () => {
    const aiTrue = renderToStaticMarkup(<AiUse usesAi />);
    expect(aiTrue).toContain("Bruker AI");
    expect(aiTrue).toContain("is-filled");

    const aiFalse = renderToStaticMarkup(<AiUse usesAi={false} />);
    expect(aiFalse).toContain("Uten AI");
    expect(aiFalse).toContain("is-hollow");

    const mark = renderToStaticMarkup(
      <AiMark status="approved" by="Bruker" at="2026-12-16" />
    );
    expect(mark).toContain("Godkjent");
    expect(mark).toContain("Bruker · 2026-12-16");

    const badge = renderToStaticMarkup(<AiBadge status="draft" />);
    expect(badge).toContain("AI-utkast");
  });

  test("Breadcrumbs wraps items and re-exports from chrome.tsx", () => {
    expect(ChromeBreadcrumbs).toBe(Breadcrumbs);
    const html = renderToStaticMarkup(
      <Breadcrumbs items={[{ label: "Hjem", href: "/" }, { label: "System", href: "/system" }, { label: "Detaljer" }]} />
    );
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain(">/<");
  });
});

describe("SideGroup, SideSubnav, SecretReveal, ReportIssueLink, chrome v2 & TechDetailsModal v2", () => {
  test("SideGroup flattens <=1 item, shows nav-badge when closed, and locks open on active child", () => {
    const flat = renderToStaticMarkup(
      <SideGroup label="Enkel" items={[{ href: "/a", label: "Side A" }]} />
    );
    expect(flat).toContain('data-flattened="true"');
    expect(flat).not.toContain("side-group-trigger");

    const closedWithBadge = renderToStaticMarkup(
      <SideGroup
        label="Drift"
        defaultOpen={false}
        items={[
          { href: "/jobs", label: "Jobber", badge: 2 },
          { href: "/traffic", label: "Trafikk", badge: 3 },
        ]}
      />
    );
    expect(closedWithBadge).toContain('aria-expanded="false"');
    expect(closedWithBadge).toContain('data-collapsed-badge="true"');
    expect(closedWithBadge).toContain(">5<");

    const activeForcedOpen = renderToStaticMarkup(
      <SideGroup
        label="Drift"
        defaultOpen={false}
        items={[
          { href: "/jobs", label: "Jobber", active: true },
          { href: "/traffic", label: "Trafikk" },
        ]}
      />
    );
    expect(activeForcedOpen).toContain('aria-expanded="true"');
    expect(activeForcedOpen).toContain('data-active-locked="true"');
  });

  test("SideSubnav renders location marker and hides when collapsed", () => {
    const visible = renderToStaticMarkup(
      <SideSubnav
        activeId="oversikt"
        items={[
          { id: "oversikt", label: "Oversikt" },
          { id: "logg", label: "Logg" },
        ]}
      />
    );
    expect(visible).toContain('aria-current="location"');
    expect(visible).toContain("#oversikt");

    const hidden = renderToStaticMarkup(
      <SideSubnav collapsed items={[{ id: "oversikt", label: "Oversikt" }]} />
    );
    expect(hidden).toBe("");
  });

  test("SecretReveal starts masked with explicit one-time warning and strong sensitivity marker", () => {
    const html = renderToStaticMarkup(<SecretReveal approvalId="apr-42" />);
    expect(html).toContain('data-secret-phase="masked"');
    expect(html).toContain('data-sensitive="strong"');
    expect(html).toContain("Vis nøkkel én gang");
    expect(html).toContain('aria-live="polite"');
  });

  test("ReportIssueLink strips query strings, hosts, and control characters", () => {
    const href = buildReportIssueHref({
      fromPath: "https://example.local/jobs?token=secret123#frag\n",
      errorTitle: "Feil\x00 ved\tlasting\n av data",
    });
    expect(href).toBe("/wishes?fra=%2Fjobs&type=feil&title=Feil+ved+lasting+av+data");
    expect(href).not.toContain("secret123");
    expect(href).not.toContain("example.local");

    const html = renderToStaticMarkup(
      <ReportIssueLink fromPath="/jobs?secret=1" errorTitle="Timeout" />
    );
    expect(html).toContain('href="/wishes?fra=%2Fjobs&amp;type=feil&amp;title=Timeout"');
    expect(html).toContain("Meld fra");
  });

  test("TabBar v2 supports href, badges, >=6 mobile scroll, carried filters, and inline EmptyState", () => {
    const sixTabs = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`,
      label: `Fane ${i + 1}`,
      href: `/side/${i + 1}`,
      badge: i === 0 ? 4 : undefined,
    }));
    const html = renderToStaticMarkup(<TabBar tabs={sixTabs} active="t0" />);
    expect(html).toContain('data-scrollable-tabs="true"');
    expect(html).toContain('data-tab-badge="true"');
    expect(html).toContain('href="/side/1"');

    expect(
      mergeCarriedParams("/work?tab=open", { area: "ops", q: "hemmeligt", period: "30d" }, ["q"])
    ).toBe("/work?tab=open&area=ops&period=30d");

    const inlineEmpty = renderToStaticMarkup(
      <EmptyState inline title="Ingen treff" hint="Juster filteret." />
    );
    expect(inlineEmpty).toContain('data-empty-inline="true"');
  });

  test("TechDetailsModal v2 accepts wide, tabs, and terms props cleanly", () => {
    // Closed modal renders null on server (portal mounts on client)
    const closed = renderToStaticMarkup(
      <TechDetailsModal
        open={false}
        onClose={() => {}}
        title="Tekniske detaljer"
        wide
        tabs={[{ id: "a", label: "Kilde", content: <p>Tekst</p> }]}
        terms={[{ term: "P95", definition: "95. persentil" }]}
      />
    );
    expect(closed).toBe("");
  });
});
