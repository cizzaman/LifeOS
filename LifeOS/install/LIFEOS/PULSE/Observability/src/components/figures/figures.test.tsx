import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DayCalendar,
  DayCalendarShares,
  FigureBars,
  FigureDaySchedule,
  FigureFlow,
  FigureFrame,
  FigureLevels,
  FigureMatrix,
  FigureSteps,
  FigureTrack,
  RunBoard,
  WishFlowChart,
  formatLeadTime,
  isoWeekNumber,
  niceStep,
  splitDaySheets,
  validateFlowGeometry,
  type DayCalendarDay,
  type DayScheduleRow,
  type FigureBarItem,
  type FlowEdge,
  type FlowLane,
  type FlowNode,
  type RunBoardHistoryItem,
  type WishFlowWeek,
} from "./index";

function assertCleanRenderedHtml(html: string, label: string) {
  const checks: Array<[string, RegExp]> = [
    ["no heavy CSS font-weight", /font-weight\s*:\s*(?:600|700|800|900|bold|bolder)\b/i],
    ["no Tailwind heavy font class", /\bfont-(?:semibold|bold|extrabold|black)\b/],
    ["no <12px font-size", /font-size\s*[:=]\s*["']?(?:[0-9]|1[01])(?:\.\d+)?(?:px)?["']?\b/i],
    ["no hardcoded 6-digit hex color", /#[0-9a-fA-F]{6}\b/],
    ["no ellipsis or truncate", /text-overflow\s*:\s*ellipsis|\btruncate\b/i],
    ["no javascript: href", /href="javascript:/i],
  ];
  for (const [rule, pattern] of checks) {
    if (pattern.test(html)) {
      throw new Error(`${label} failed ${rule}`);
    }
  }
  expect(html.length).toBeGreaterThan(0);
}

describe("pure helpers", () => {
  test("niceStep returns clean steps yielding 3-5 intervals", () => {
    expect(niceStep(0)).toBe(1);
    expect(niceStep(-12)).toBe(1);
    expect(niceStep(Number.NaN)).toBe(1);

    for (const max of [4, 10, 15, 23, 45, 75, 100, 340, 1200]) {
      const step = niceStep(max, 4);
      expect(step).toBeGreaterThan(0);
      expect(Number.isInteger(step)).toBe(true);
      const intervals = Math.ceil(max / step);
      expect(intervals).toBeGreaterThanOrEqual(3);
      expect(intervals).toBeLessThanOrEqual(5);
    }

    expect(Math.abs(niceStep(0.8, 4) - 0.2)).toBeLessThan(1e-6);
  });

  test("splitDaySheets chunks rows deterministically", () => {
    expect(splitDaySheets([])).toEqual([]);
    const rows: DayScheduleRow[] = Array.from({ length: 90 }, (_, i) => ({
      id: `job-${i + 1}`,
      name: `Jobb ${i + 1}`,
      schedule: "06:00",
      minutes: [360],
    }));
    const sheets = splitDaySheets(rows, 44);
    expect(sheets).toHaveLength(3);
    expect(sheets[0]).toHaveLength(44);
    expect(sheets[1]).toHaveLength(44);
    expect(sheets[2]).toHaveLength(2);

    expect(splitDaySheets(rows.slice(0, 10), 44)).toHaveLength(1);
  });

  test("validateFlowGeometry detects overlaps, out-of-bounds, and missing edges", () => {
    const validNodes: FlowNode[] = [
      { id: "a", label: "Kilde", x: 30, y: 40, w: 180, h: 64 },
      { id: "b", label: "Indeks", x: 280, y: 40, w: 180, h: 64 },
      { id: "c", label: "Visning", x: 530, y: 40, w: 180, h: 64 },
    ];
    const validLanes: FlowLane[] = [
      { id: "l1", label: "Inn", x: 16, y: 12, w: 220, h: 120 },
      { id: "l2", label: "Kjerne", x: 260, y: 12, w: 220, h: 120 },
    ];
    const validEdges: FlowEdge[] = [
      { from: "a", to: "b", label: "synk" },
      { from: "b", to: "c" },
    ];

    expect(
      validateFlowGeometry({
        width: 960,
        height: 180,
        lanes: validLanes,
        nodes: validNodes,
        edges: validEdges,
      })
    ).toEqual({ ok: true, issues: [] });

    const broken = validateFlowGeometry({
      width: 400,
      height: 120,
      lanes: [{ id: "bad-lane", label: "For bred", x: 10, y: 10, w: 500, h: 90 }],
      nodes: [
        { id: "n1", label: "A", x: 20, y: 20, w: 120, h: 60 },
        { id: "n2", label: "B", x: 100, y: 40, w: 120, h: 60 },
        { id: "n3", label: "C", x: 350, y: 20, w: 100, h: 60 },
      ],
      edges: [{ from: "n1", to: "missing" }],
    });
    expect(broken.ok).toBe(false);
    const kinds = broken.issues.map((i) => i.kind);
    expect(kinds).toContain("node-overlap");
    expect(kinds).toContain("out-of-bounds");
    expect(kinds).toContain("lane-out-of-bounds");
    expect(kinds).toContain("missing-edge-node");
  });

  test("isoWeekNumber and formatLeadTime produce expected Norwegian formats", () => {
    expect(isoWeekNumber("2026-01-01")).toBe(1);
    expect(isoWeekNumber("2026-12-16")).toBe(51);
    expect(isoWeekNumber("invalid")).toBe(0);

    expect(formatLeadTime(null)).toBeNull();
    expect(formatLeadTime(-5)).toBeNull();
    expect(formatLeadTime(0.4)).toBe("< 1 t");
    expect(formatLeadTime(6.5)).toBe("6,5 t");
    expect(formatLeadTime(18)).toBe("18 t");
    expect(formatLeadTime(24)).toBe("1 døgn");
    expect(formatLeadTime(84)).toBe("3,5 døgn");
    expect(formatLeadTime(300)).toBe("13 døgn");
  });
});

describe("FigureFrame & FigureBars", () => {
  test("FigureFrame renders semantic figure and optional caption", () => {
    const html = renderToStaticMarkup(
      <FigureFrame id="fig-1" ariaLabel="Testfigur" caption="Forklarende tekst">
        <div>Innhold</div>
      </FigureFrame>
    );
    expect(html).toContain('id="fig-1"');
    expect(html).toContain('class="doc-figure"');
    expect(html).toContain("Forklarende tekst");
    assertCleanRenderedHtml(html, "FigureFrame");
  });

  test("FigureBars renders empty, single, and dense multi-bar datasets", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureBars items={[]} ariaLabel="Tomt stolpediagram" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureBars empty");

    const oneHtml = renderToStaticMarkup(
      <FigureBars
        items={[{ label: "Uke 1", value: 12, tone: "primary" }]}
        unit="hendelser"
        threshold={{ value: 10, label: "Grense" }}
        ariaLabel="Én søyle"
        caption="Enkel verdi"
      />
    );
    expect(oneHtml).toContain('viewBox="0 0 960 220"');
    expect(oneHtml).toContain("doc-threshold-line");
    expect(oneHtml).toContain("Grense");
    assertCleanRenderedHtml(oneHtml, "FigureBars single");

    const manyItems: FigureBarItem[] = Array.from({ length: 36 }, (_, i) => ({
      label: `D${i + 1}`,
      value: (i * 7) % 42,
      tone: i % 2 === 0 ? "1" : "2",
      tip: { title: `Dag ${i + 1}`, rows: [{ label: "Antall", value: String((i * 7) % 42) }] },
    }));
    const manyHtml = renderToStaticMarkup(
      <FigureBars items={manyItems} ariaLabel="Mange søyler" />
    );
    // Adaptive label thinning drops intermediate labels when 36 bars share 960px
    expect(manyHtml).toContain(">D1<");
    expect(manyHtml).not.toContain(">D2<");
    expect(manyHtml).toContain('tabindex="0"');
    assertCleanRenderedHtml(manyHtml, "FigureBars many");
  });
});

describe("FigureDaySchedule", () => {
  test("renders empty, single, and dense multi-row schedules in screen and print densities", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureDaySchedule rows={[]} ariaLabel="Tom døgnplan" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureDaySchedule empty");

    const singleHtml = renderToStaticMarkup(
      <FigureDaySchedule
        rows={[
          {
            id: "backup",
            name: "Nattlig sikkerhetskopi",
            schedule: "03:30",
            minutes: [210],
            status: "ok",
            href: "javascript:alert(1)",
          },
        ]}
        windows={[{ startMin: 1260, endMin: 360, label: "Stilletid", tone: "3" }]}
        nowMinute={570}
        ariaLabel="Én jobb"
      />
    );
    expect(singleHtml).toContain("doc-day-window-band");
    expect(singleHtml).toContain("Stilletid");
    expect(singleHtml).toContain("Nå 09:30");
    expect(singleHtml).toContain("doc-day-tick");
    assertCleanRenderedHtml(singleHtml, "FigureDaySchedule single");

    const denseMinutes = Array.from({ length: 96 }, (_, i) => i * 15);
    const manyRows: DayScheduleRow[] = Array.from({ length: 24 }, (_, i) => ({
      id: `svc-${i}`,
      name: `Planlagt synkroniseringsjobb nummer ${i + 1} med langt navn`,
      schedule: i % 3 === 0 ? "Hver 15. min" : "06:00",
      minutes: i % 3 === 0 ? denseMinutes : [360, 720, 1080],
      status: i === 2 ? "paused" : i === 4 ? "bad" : "ok",
      href: `/jobs#svc-${i}`,
      tip: { title: `Jobb ${i + 1}` },
    }));
    const printHtml = renderToStaticMarkup(
      <FigureDaySchedule
        rows={manyRows}
        density="print"
        nowMinute={800}
        ariaLabel="Utskriftsplan"
      />
    );
    expect(printHtml).toContain('viewBox="0 0 1400 ');
    expect(printHtml).toContain("doc-day-dense-band");
    expect(printHtml).toContain("is-paused");
    assertCleanRenderedHtml(printHtml, "FigureDaySchedule print");
  });
});

describe("FigureFlow", () => {
  test("renders empty, single, and layered multi-node flow with tags drawn last", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureFlow height={200} nodes={[]} ariaLabel="Tom flyt" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureFlow empty");

    const oneHtml = renderToStaticMarkup(
      <FigureFlow
        height={140}
        nodes={[{ id: "only", label: "Kjerne", value: "12 moduler", x: 40, y: 30, w: 200, h: 64, tone: "primary" }]}
        ariaLabel="Én node"
      />
    );
    expect(oneHtml).toContain("doc-flow-svg");
    expect(oneHtml).toContain("doc-flow-list");
    assertCleanRenderedHtml(oneHtml, "FigureFlow single");

    const lanes: FlowLane[] = [
      { id: "in", label: "Innkommende", x: 16, y: 12, w: 280, h: 180 },
      { id: "core", label: "Behandling", x: 330, y: 12, w: 280, h: 180 },
      { id: "out", label: "Lagring", x: 644, y: 12, w: 280, h: 180 },
    ];
    const nodes: FlowNode[] = [
      { id: "api", label: "HTTP-lag", sub: ["Host-guard", "Tailnet"], x: 40, y: 54, w: 220, h: 72, tone: "1", laneId: "in", href: "/docs#api" },
      { id: "router", label: "Modulruter", sub: "Aktive moduler", value: "38", x: 356, y: 54, w: 220, h: 72, tone: "primary", laneId: "core" },
      { id: "db", label: "SQLite WAL", sub: "Kryptert tilstand", x: 670, y: 54, w: 220, h: 72, tone: "good", laneId: "out", mono: true },
    ];
    const edges: FlowEdge[] = [
      { from: "api", to: "router", label: "JSON" },
      { from: "router", to: "db", label: "WAL", dashed: true, tone: "good" },
    ];

    expect(validateFlowGeometry({ width: 960, height: 220, lanes, nodes, edges }).ok).toBe(true);

    const html = renderToStaticMarkup(
      <FigureFlow
        width={960}
        height={220}
        lanes={lanes}
        nodes={nodes}
        edges={edges}
        paths={[{ d: "M 780 126 L 780 170 L 150 170 L 150 126", dashed: true, label: "Svar", lx: 465, ly: 170 }]}
        mobileSummary="Data flyter fra HTTP-lag til SQLite WAL."
        ariaLabel="Systemflyt"
      />
    );
    // Verify 4 explicit Z-layers appear in strict order (tags last!)
    const lanesPos = html.indexOf("doc-flow-layer-lanes");
    const edgesPos = html.indexOf("doc-flow-layer-edges");
    const nodesPos = html.indexOf("doc-flow-layer-nodes");
    const tagsPos = html.indexOf("doc-flow-layer-tags");
    expect(lanesPos).toBeGreaterThan(-1);
    expect(edgesPos).toBeGreaterThan(lanesPos);
    expect(nodesPos).toBeGreaterThan(edgesPos);
    expect(tagsPos).toBeGreaterThan(nodesPos);
    expect(html).toContain("Data flyter fra HTTP-lag til SQLite WAL.");
    assertCleanRenderedHtml(html, "FigureFlow many");
  });
});

describe("FigureLevels", () => {
  test("renders empty, single, and mixed share/null rows", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureLevels rows={[]} ariaLabel="Tomme nivåer" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureLevels empty");

    const oneHtml = renderToStaticMarkup(
      <FigureLevels
        rows={[{ id: "a", label: "Dokumentasjon", rule: "DOCUMENTATION/", count: 42, unit: "filer", share: 64 }]}
        ariaLabel="Ett nivå"
      />
    );
    expect(oneHtml).toContain('role="list"');
    expect(oneHtml).toContain("doc-level-bar");
    expect(oneHtml).toContain("width:64%");
    assertCleanRenderedHtml(oneHtml, "FigureLevels single");

    const manyHtml = renderToStaticMarkup(
      <FigureLevels
        rows={[
          { id: "r1", label: "Moduler", count: 38, share: 80, tone: "1" },
          { id: "r2", label: "Verktøy", count: 14, share: 30, tone: "2" },
          { id: "r3", label: "Uten andel", rule: "referanse", count: "—", share: null, tone: "muted" },
        ]}
        ariaLabel="Flere nivåer"
      />
    );
    expect(manyHtml).toContain("doc-level-bar");
    expect(manyHtml).toContain("doc-level-dashed");
    assertCleanRenderedHtml(manyHtml, "FigureLevels many");
  });
});

describe("FigureMatrix", () => {
  test("renders empty, single, and interactive multi-column matrix with side column", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureMatrix columns={[]} rows={[]} ariaLabel="Tom matrise" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureMatrix empty");

    const oneHtml = renderToStaticMarkup(
      <FigureMatrix
        columns={[{ id: "c1", label: "Sjekk" }]}
        rows={[
          {
            id: "r1",
            label: "Forespørsel",
            cells: { c1: { colId: "c1", order: 1, summary: "Tillatt", state: "hit" } },
          },
        ]}
        ariaLabel="Enkel matrise"
      />
    );
    expect(oneHtml).toContain("doc-matrix-cell is-hit");
    assertCleanRenderedHtml(oneHtml, "FigureMatrix single");

    const manyHtml = renderToStaticMarkup(
      <FigureMatrix
        columns={[
          { id: "local", label: "Loopback", sub: "127.0.0.1" },
          { id: "tailnet", label: "Tailnet", sub: "Header-sjekk" },
          { id: "ro", label: "Lesemodus", sub: "Overstyring", side: true },
        ]}
        rows={[
          {
            id: "read",
            label: "Lesing (GET)",
            cells: {
              local: { colId: "local", order: 1, summary: "Passerer direkte" },
              tailnet: {
                colId: "tailnet",
                order: 2,
                ruleCountLabel: "2 regler",
                rules: [
                  { id: "rule-login", label: "Tillatt bruker", meta: "Header" },
                  { id: "rule-ip", label: "Ikke blokkert IP" },
                ],
              },
              ro: { colId: "ro", order: 3, summary: "Tillatt i lesemodus" },
            },
          },
          {
            id: "write",
            label: "Skriving (POST)",
            cells: {
              local: { colId: "local", order: 1, summary: "Kontrolleres" },
              tailnet: { colId: "tailnet", order: 2, summary: "Krever sesjon" },
              ro: { colId: "ro", order: 3, summary: "Blokkert 403" },
            },
          },
        ]}
        examples={{
          headers: ["Kilde", "Handling"],
          defaultActiveId: "ex-ro",
          items: [
            {
              id: "ex-ro",
              columns: ["Tailnet", "POST /api/wishes i lesemodus"],
              announcement: "Stoppes av lesemodus i steg 3.",
              cellStates: {
                "write:local": "before",
                "write:tailnet": "before",
                "write:ro": "hit",
                "read:ro": "after",
              },
              ruleStates: { "rule-login": "hit", "rule-ip": "later" },
            },
          ],
        }}
        notes={[{ term: "Lesemodus", text: "Serverhåndhevet sperre mot skrivekall." }]}
        ariaLabel="Tilgangsmatrise"
      />
    );
    expect(manyHtml).toContain("is-side");
    expect(manyHtml).toContain('aria-pressed="true"');
    expect(manyHtml).toContain('aria-live="polite"');
    expect(manyHtml).toContain("Stoppes av lesemodus i steg 3.");
    expect(manyHtml).toContain("<dl");
    assertCleanRenderedHtml(manyHtml, "FigureMatrix many");
  });
});

describe("FigureSteps", () => {
  test("renders empty, single, and all 5 step states with sr-only labels", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureSteps steps={[]} ariaLabel="Tom stegliste" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureSteps empty");

    const oneHtml = renderToStaticMarkup(
      <FigureSteps
        steps={[{ id: "s1", label: "Valider", state: "done" }]}
        ariaLabel="Ett steg"
      />
    );
    expect(oneHtml).toContain("<ol");
    expect(oneHtml).toContain("Ferdig");
    assertCleanRenderedHtml(oneHtml, "FigureSteps single");

    const allHtml = renderToStaticMarkup(
      <FigureSteps
        steps={[
          { id: "s1", label: "Opprettet", code: "step:1", state: "done" },
          { id: "s2", label: "Kjører", detail: "Analyserer endringer", state: "current" },
          { id: "s3", label: "Avbrutt", state: "stopped" },
          { id: "s4", label: "Publiser", state: "todo" },
          { id: "s5", label: "Arkiv", state: "plain", href: "/docs#arkiv" },
        ]}
        ariaLabel="Alle tilstander"
      />
    );
    expect(allHtml).toContain("is-done");
    expect(allHtml).toContain("is-current");
    expect(allHtml).toContain('aria-current="step"');
    expect(allHtml).toContain("is-stopped");
    expect(allHtml).toContain("is-todo");
    expect(allHtml).toContain("is-plain");
    expect(allHtml).toContain("sr-only");
    assertCleanRenderedHtml(allHtml, "FigureSteps all");
  });
});

describe("FigureTrack", () => {
  test("renders empty, single, and full 5-row lifecycle track", () => {
    const emptyHtml = renderToStaticMarkup(
      <FigureTrack steps={[]} ariaLabel="Tomt spor" />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "FigureTrack empty");

    const oneHtml = renderToStaticMarkup(
      <FigureTrack
        steps={[{ id: "st1", label: "Registrert", kind: "acting" }]}
        ariaLabel="Ett sporsteg"
      />
    );
    expect(oneHtml).toContain("doc-track-step is-acting");
    assertCleanRenderedHtml(oneHtml, "FigureTrack single");

    const fullHtml = renderToStaticMarkup(
      <FigureTrack
        groups={[
          { id: "g1", label: "Inntak", from: 1, to: 2 },
          { id: "g2", label: "Gjennomføring", from: 3, to: 5, quiet: true },
        ]}
        steps={[
          { id: "s1", label: "Meldt", code: "new", kind: "acting" },
          { id: "s2", label: "Avklaring", code: "needs_answer", kind: "check" },
          { id: "s3", label: "Under arbeid", code: "in_progress", action: "Agent kjører", kind: "acting" },
          { id: "s4", label: "Kontroll", code: "verify", kind: "check" },
          { id: "s5", label: "Avsluttet", code: "done", kind: "passive" },
        ]}
        joins={[{ from: 2, to: 1, label: "Redigering tilbakestiller godkjenning" }]}
        asides={[
          {
            from: 3,
            to: 5,
            title: "Utfall",
            outcomes: [
              { label: "Ferdig", value: "14", tone: "good" },
              { label: "Avvist", value: "2", tone: "bad" },
            ],
          },
        ]}
        planned={[
          { from: 1, to: 3, label: "Planlagt: automatisk vedleggssjekk" },
          { from: 4, to: 5, label: "Planlagt: ukentlig oppsummering" },
        ]}
        ariaLabel="Livssyklusspor"
      />
    );
    expect(fullHtml).toContain("doc-track-group is-quiet");
    expect(fullHtml).toContain("↷");
    expect(fullHtml).toContain("doc-track-aside");
    expect(fullHtml).toContain("grid-row:5");
    expect(fullHtml).toContain("grid-row:6");
    assertCleanRenderedHtml(fullHtml, "FigureTrack full");
  });
});

describe("DayCalendar & DayCalendarShares", () => {
  test("renders empty, single day, and full month calendar with shares aside", () => {
    const emptyHtml = renderToStaticMarkup(
      <DayCalendar monthLabel="Desember 2026" series={[]} days={[]} />
    );
    expect(emptyHtml).toContain("doc-figure-empty");
    assertCleanRenderedHtml(emptyHtml, "DayCalendar empty");

    const series = [
      { key: "ok", label: "Fullført", tone: "good" as const },
      { key: "warn", label: "Varsel", tone: "3" as const },
    ];

    const oneDay: DayCalendarDay[] = [
      {
        date: "2026-12-16",
        inMonth: true,
        isToday: true,
        values: { ok: 4, warn: 1 },
        total: 5,
      },
    ];
    const oneHtml = renderToStaticMarkup(
      <DayCalendar monthLabel="Desember 2026" series={series} days={oneDay} unit="kjøringer" />
    );
    expect(oneHtml).toContain("is-today");
    expect(oneHtml).toContain("day-cal-shares");
    assertCleanRenderedHtml(oneHtml, "DayCalendar single");

    const monthDays: DayCalendarDay[] = Array.from({ length: 28 }, (_, i) => {
      const dayNum = i + 1;
      const iso = `2026-11-${String(dayNum).padStart(2, "0")}`;
      const ok = (dayNum * 3) % 10;
      const warn = dayNum % 4 === 0 ? 2 : 0;
      return {
        date: iso,
        inMonth: true,
        isWeekend: i % 7 >= 5,
        values: { ok, warn },
        total: ok + warn,
      };
    });
    const fullHtml = renderToStaticMarkup(
      <DayCalendar
        monthLabel="November 2026"
        series={series}
        days={monthDays}
        selectedDate="2026-11-10"
        unit="hendelser"
      />
    );
    expect(fullHtml).toContain("day-cal-stack-seg");
    expect(fullHtml).toContain("is-selected");
    expect(fullHtml).toContain(">Man<");
    expect(fullHtml).toContain(">Søn<");
    assertCleanRenderedHtml(fullHtml, "DayCalendar full");

    const sharesOnly = renderToStaticMarkup(
      <DayCalendarShares series={series} totals={{ ok: 30, warn: 10 }} unit="stk" />
    );
    expect(sharesOnly).toContain("75%");
    expect(sharesOnly).toContain("25%");
    assertCleanRenderedHtml(sharesOnly, "DayCalendarShares");
  });
});

describe("RunBoard", () => {
  test("renders empty, single active run, and >8 history rows with expand toggle", () => {
    const emptyHtml = renderToStaticMarkup(<RunBoard history={[]} />);
    expect(emptyHtml).toContain("doc-figure-empty");
    expect(emptyHtml).toContain("Running");
    expect(emptyHtml).toContain("Queued");
    expect(emptyHtml).toContain("Done");
    expect(emptyHtml).toContain("Failed");
    assertCleanRenderedHtml(emptyHtml, "RunBoard empty");

    const activeHtml = renderToStaticMarkup(
      <RunBoard
        activeRun={{
          id: "run-live",
          name: "Indekser dokumentasjon",
          progress: 65,
          startedAt: "08:15",
          steps: [
            { id: "a", label: "Les filer", state: "done" },
            { id: "b", label: "Bygg indeks", state: "current" },
            { id: "c", label: "Lagre", state: "todo" },
          ],
        }}
        failures={[
          {
            id: "f1",
            name: "Ekstern kilde",
            message: "Tidsavbrudd etter 6 s",
            occurredAt: "07:40",
          },
        ]}
        history={[
          {
            id: "h1",
            name: "Ferskhetssjekk",
            status: "done",
            queueMs: 400,
            runMs: 1800,
            startedAt: "08:00",
          },
        ]}
      />
    );
    expect(activeHtml).toContain("fig-hub");
    expect(activeHtml).toContain("doc-steps");
    expect(activeHtml).toContain("run-failure-band");
    expect(activeHtml).toContain("run-bar-queue");
    expect(activeHtml).toContain("run-bar-exec");
    assertCleanRenderedHtml(activeHtml, "RunBoard active");

    const manyHistory: RunBoardHistoryItem[] = Array.from({ length: 12 }, (_, i) => ({
      id: `hist-${i + 1}`,
      name: `Jobb ${i + 1}`,
      status: i === 1 ? "failed" : "done",
      queueMs: i * 100,
      runMs: 500 + i * 250,
    }));
    const manyHtml = renderToStaticMarkup(<RunBoard history={manyHistory} />);
    expect(manyHtml).toContain("Vis alle 12");
    expect(manyHtml).toContain("Jobb 8");
    expect(manyHtml).not.toContain("Jobb 9");
    assertCleanRenderedHtml(manyHtml, "RunBoard many");
  });
});

describe("WishFlowChart", () => {
  function makeWeeks(eventsPerWeek: number): WishFlowWeek[] {
    return Array.from({ length: 12 }, (_, i) => ({
      week: `2026-W${String(40 + i).padStart(2, "0")}`,
      opened: eventsPerWeek,
      closed: i % 2 === 0 ? eventsPerWeek : 0,
      openAtEnd: 4 + (i % 3),
      isCurrentWeek: i === 11,
    }));
  }

  test("returns null when totalEvents < 10", () => {
    expect(renderToStaticMarkup(<WishFlowChart weeks={[]} />)).toBe("");

    const underThreshold: WishFlowWeek[] = [
      { week: "2026-W50", opened: 3, closed: 2, openAtEnd: 1 },
      { week: "2026-W51", opened: 2, closed: 2, openAtEnd: 1, isCurrentWeek: true },
    ];
    // 3 + 2 + 2 + 2 = 9 < 10
    expect(renderToStaticMarkup(<WishFlowChart weeks={underThreshold} />)).toBe("");
  });

  test("renders mirrored bars, current week marker, lead time, and collapsible table when >= 10", () => {
    const weeks = makeWeeks(2); // 12*2 + 6*2 = 36 >= 10
    const htmlHours = renderToStaticMarkup(
      <WishFlowChart weeks={weeks} medianLeadTimeHours={14} />
    );
    expect(htmlHours).toContain("Inn og ut per uke");
    expect(htmlHours).toContain("14 t");
    expect(htmlHours).toContain("U51*");
    expect(htmlHours).toContain("<details");
    expect(htmlHours).toContain("Som tabell");
    expect(htmlHours).toContain("Åpne ved ukeslutt");
    expect(htmlHours).toContain("doc-wish-up");
    expect(htmlHours).toContain("doc-wish-down");
    assertCleanRenderedHtml(htmlHours, "WishFlowChart hours");

    const htmlDays = renderToStaticMarkup(
      <WishFlowChart weeks={weeks} medianLeadTimeHours={72} />
    );
    expect(htmlDays).toContain("3 døgn");
    assertCleanRenderedHtml(htmlDays, "WishFlowChart days");

    const backendWeeks: WishFlowWeek[] = Array.from({ length: 12 }, (_, i) => ({
      weekKey: `2026-W${String(40 + i).padStart(2, "0")}`,
      isoWeek: 40 + i,
      opened: 1,
      closed: 1,
      done: 1,
      declined: 0,
      openAtEnd: 2,
      isCurrentWeek: i === 11,
    }));
    const htmlBackend = renderToStaticMarkup(
      <WishFlowChart
        weeks={backendWeeks}
        totalEvents={24}
        scale={4}
        medianLeadTimeHours={18}
      />
    );
    expect(htmlBackend).toContain("2026-W51*");
    expect(htmlBackend).toContain("U51*");
    assertCleanRenderedHtml(htmlBackend, "WishFlowChart backend payload");
  });
});
