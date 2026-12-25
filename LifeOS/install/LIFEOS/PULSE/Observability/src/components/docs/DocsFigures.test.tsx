import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { validateFlowGeometry, type FlowNode } from "@/components/figures";
import {
  DocsFigure,
  buildCoverageLevels,
  buildDayScheduleRows,
  buildDomainDistributionBars,
  buildSecurityMatrix,
  buildSystemArchitectureFlow,
  buildUpdateProgressSteps,
  buildWishLifecycleTrack,
  type DocsPortalPayload,
  type PortalChapter,
  type PortalFigureKind,
} from "./DocsFigures";
import {
  buildDocsSearchIndex,
  buildSearchExcerpt,
  driftStatusMeta,
  formatWikiQuality,
  searchDocsPortal,
  type WikiIndexPayload,
} from "./DocsPortalView";

function createRealisticPortalPayload(overrides?: Partial<DocsPortalPayload>): DocsPortalPayload {
  const chapters: PortalChapter[] = [
    {
      id: "01-overview",
      number: "01",
      partId: "oversikt",
      title: "Systemoversikt og designkontrakt",
      summary: "Skillet mellom offentlig kjerne og privat brukerlag.",
      sources: ["LifeOS/install/LIFEOS/PULSE/lib/nav-manifest.ts"],
      pages: ["/", "/docs", "/docs/print"],
      sections: [{ id: "s1", heading: "Offentlig kjerne", body: "Ren kjerne uten private data." }],
      rules: [{ id: "r1", title: "Ingen persondata", detail: "Brukerlag ligger utenfor repoet." }],
      code: [{ label: "Manifest", path: "PULSE/lib/nav-manifest.ts", note: "Sider og snarveier." }],
      docs: ["LifeosSystemArchitecture"],
      terms: ["pulse", "nav-manifest"],
      figure: {
        kind: "flow",
        id: "system-architecture",
        caption: "Arkitekturkart over alle fire lag i LifeOS.",
      },
    },
    {
      id: "02-pulse-runtime",
      number: "02",
      partId: "kjerne-sikkerhet",
      title: "Pulse-kjøretid, modulbrytere og lokal lagring",
      summary: "Én lokal Bun-prosess og tre SQLite WAL-databaser.",
      sources: ["LifeOS/install/LIFEOS/PULSE/PULSE.toml"],
      pages: ["/ledger", "/performance"],
      sections: [{ id: "s2", heading: "Loopback", body: "Lytter på 127.0.0.1:31337." }],
      rules: [{ id: "r2", title: "Kun lokal disk", detail: "Aldri SQLite på nettverksvolum." }],
      code: [{ label: "Konfig", path: "PULSE/PULSE.toml", note: "Modulbrytere og cron." }],
      docs: ["Pulse__PulseSystem"],
      terms: ["pulse", "sqlite-wal"],
      figure: {
        kind: "bars",
        id: "domain-distribution",
        caption: "Fordeling av aktive sider, moduler og verktøy.",
      },
    },
    {
      id: "03-security-privacy",
      number: "03",
      partId: "kjerne-sikkerhet",
      title: "Sikkerhetsmodell, kryptering og personvern",
      summary: "Vertsvakt, tailnet-vakt, lesemodus og AES-256-GCM.",
      sources: ["LifeOS/install/LIFEOS/PULSE/lib/read-only.ts"],
      pages: ["/security", "/privacy"],
      sections: [{ id: "s3", heading: "Lagvis vern", body: "Alle svar får strenge headere." }],
      rules: [{ id: "r3", title: "Fail-closed", detail: "Ukjente verter avvises med 403." }],
      code: [{ label: "Lesemodus", path: "PULSE/lib/read-only.ts", note: "Serverhåndhevet lås." }],
      docs: ["Security__SecurityModel"],
      terms: ["read-only-mode", "aes-gcm"],
      figure: {
        kind: "matrix",
        id: "request-security-matrix",
        caption: "Beslutningsmatrise for forespørselsflyt.",
      },
    },
    {
      id: "04-search-shortcuts-ai",
      number: "04",
      partId: "arbeidsflater-ai",
      title: "Søk, snarveier og Spør-panel med Billing Guard",
      summary: "POST-søk og regel-først AI med Billing Guard.",
      sources: ["LifeOS/install/LIFEOS/PULSE/modules/ask.ts"],
      pages: ["/shortcuts", "/harness"],
      sections: [{ id: "s4", heading: "POST-søk", body: "Ingen søkeord i URL." }],
      rules: [{ id: "r4", title: "Billing Guard", detail: "Sletter API-nøkler i underprosesser." }],
      code: [{ label: "Spør-API", path: "PULSE/modules/ask.ts", note: "SSE og regel-først svar." }],
      docs: ["Algorithm__AlgorithmSystem"],
      terms: ["billing-guard", "ask-panel"],
      figure: {
        kind: "levels",
        id: "search-coverage-levels",
        caption: "Ferskhet og kildekobling per dokumentasjonskapittel.",
      },
    },
    {
      id: "05-wishes-worklist-notifications",
      number: "05",
      partId: "arbeidsflater-ai",
      title: "Endringsønsker, arbeidsliste og varsler",
      summary: "Krypterte ønsker, magisk-byte vedlegg og stilletidskø.",
      sources: ["LifeOS/install/LIFEOS/PULSE/lib/wishes-db.ts"],
      pages: ["/wishes", "/wishes/access", "/worklist"],
      sections: [{ id: "s5", heading: "Kryptert flyt", body: "Vedlegg valideres på magiske bytes." }],
      rules: [{ id: "r5", title: "Null brukertekst i logg", detail: "Kun hendelsestype logges." }],
      code: [{ label: "Ønskedatabase", path: "PULSE/lib/wishes-db.ts", note: "WAL og kryptering." }],
      docs: ["Notifications__NotificationSystem"],
      terms: ["change-wishes", "quiet-hours-queue"],
      figure: {
        kind: "track",
        id: "wish-lifecycle-track",
        caption: "Livssyklusspor for et endringsønske.",
      },
    },
    {
      id: "06-dashboards-workshop-mcp",
      number: "06",
      partId: "utvidbarhet-mcp",
      title: "Dashbord, Workshop, MCP og isolert PDF-eksport",
      summary: "Sandkasser, operasjonskatalog og godkjenningsport.",
      sources: ["LifeOS/install/LIFEOS/PULSE/lib/operation-catalog.ts"],
      pages: ["/dashboards", "/automations", "/workshop", "/approvals"],
      sections: [{ id: "s6", heading: "Godkjenning", body: "Kun interaktiv nettleser godkjenner." }],
      rules: [{ id: "r6", title: "Idempotent dok-oppgave", detail: "Maks én åpen dok-oppgave." }],
      code: [{ label: "Katalog", path: "PULSE/lib/operation-catalog.ts", note: "API og MCP." }],
      docs: ["Skills__SkillSystem"],
      terms: ["mcp", "approval-gate"],
      figure: {
        kind: "steps",
        id: "approval-and-update-steps",
        caption: "Firestegs prosess for dokumentasjonsoppdatering.",
      },
    },
    {
      id: "07-operations-backup-ci",
      number: "07",
      partId: "drift-kvalitet",
      title: "Drift, planlagte jobber, fingeravtrykk og CI",
      summary: "Samlet døgnplan, sanert telemetri og SHA-256 kontroll.",
      sources: ["LifeOS/install/LIFEOS/PULSE/modules/jobs.ts"],
      pages: ["/jobs", "/traffic", "/services"],
      sections: [{ id: "s7", heading: "Døgnplan", body: "Samler Pulse cron og systemd timers." }],
      rules: [{ id: "r7", title: "Stempling i git", detail: "Krever gyldig git-commit." }],
      code: [{ label: "Jobber", path: "PULSE/modules/jobs.ts", note: "Døgnminutter og historikk." }],
      docs: ["Services__BackgroundServices"],
      terms: ["sha256-fingerprint", "public-repo-guard"],
      figure: {
        kind: "day",
        id: "scheduled-day-line",
        caption: "24-timers døgnlinje for planlagte jobber.",
      },
    },
  ];

  const base: DocsPortalPayload = {
    generatedAt: "2026-12-16T08:00:00.000Z",
    manifest: {
      version: 1,
      title: "LifeOS Dokumentasjonsportal",
      subtitle: "Levende arkitektur, sikkerhetsmodell, arbeidsflater, utvidbarhet og drift.",
      parts: [
        { id: "oversikt", number: "Del 1", title: "Oversikt", summary: "Helhetsbildet.", chapters: ["01-overview"] },
        {
          id: "kjerne-sikkerhet",
          number: "Del 2",
          title: "Kjerne og sikkerhet",
          summary: "Daemon og vakter.",
          chapters: ["02-pulse-runtime", "03-security-privacy"],
        },
        {
          id: "arbeidsflater-ai",
          number: "Del 3",
          title: "Arbeidsflater og AI",
          summary: "Søk, AI og ønsker.",
          chapters: ["04-search-shortcuts-ai", "05-wishes-worklist-notifications"],
        },
        {
          id: "utvidbarhet-mcp",
          number: "Del 4",
          title: "Utvidbarhet og MCP",
          summary: "Dashbord og sandkasse.",
          chapters: ["06-dashboards-workshop-mcp"],
        },
        {
          id: "drift-kvalitet",
          number: "Del 5",
          title: "Drift og kvalitet",
          summary: "Jobber og CI.",
          chapters: ["07-operations-backup-ci"],
        },
      ],
    },
    chapters,
    glossary: {
      version: 1,
      entries: [
        {
          id: "pulse",
          term: "Pulse",
          definition: "Lokal Bun-daemon på 127.0.0.1:31337.",
          chapterId: "02-pulse-runtime",
          related: ["sqlite-wal"],
        },
        {
          id: "sqlite-wal",
          term: "SQLite WAL",
          definition: "Lokal database med write-ahead log.",
          chapterId: "02-pulse-runtime",
          related: ["pulse"],
        },
      ],
    },
    drift: {
      rootDir: "/workspace/LifeOS",
      portalDir: "/workspace/LifeOS/LifeOS/install/LIFEOS/DOCUMENTATION/portal",
      stampedAt: "2026-12-16T06:33:21.817Z",
      commit: "a6ff509c64347e66f8d2e8c9d15d3fb7108d0e27",
      totalChapters: 7,
      freshChapters: 6,
      driftedChapters: 1,
      missingSourceChapters: 0,
      summaryText: "6 av 7 kapitler stemmer med koden",
      chapters: chapters.map((ch, idx) => ({
        id: ch.id,
        number: ch.number,
        title: ch.title,
        status: idx === 1 ? "drifted" : "fresh",
        currentHash: `abc000${idx}1234567890abcdef1234567890abcdef1234567890abcdef123456`,
        stampedHash:
          idx === 1
            ? "oldhash00000000000000000000000000000000000000000000000000000000"
            : `abc000${idx}1234567890abcdef1234567890abcdef1234567890abcdef123456`,
        missingSources: [],
        sourceFileCount: 4 + idx,
      })),
    },
    appendices: {
      surfaces: {
        letter: "A",
        title: "Vedlegg A: Sider, moduler, snarveier og API-ruter",
        pages: [
          {
            href: "/docs",
            label: "Docs",
            section: "system",
            subgroup: null,
            module: "docs",
            enabled: true,
            goKey: "d",
            searchArea: "wiki",
            observerScope: "open",
            hidden: false,
          },
          {
            href: "/wishes",
            label: "Endringsønsker",
            section: "operations",
            subgroup: null,
            module: "wishes",
            enabled: true,
            goKey: "w",
            searchArea: "wishes",
            observerScope: "full",
            hidden: false,
          },
        ],
        modules: [
          { name: "docs", enabled: true },
          { name: "wishes", enabled: true },
          { name: "export_pdf", enabled: false },
        ],
        operations: [
          {
            id: "docs.portal",
            module: "docs",
            method: "GET",
            path: "/api/docs/portal",
            scope: "read",
            confirm: false,
            summary: "Read Living Documentation Portal payload.",
          },
        ],
        counts: {
          totalPages: 58,
          enabledPages: 54,
          hiddenPages: 6,
          shortcuts: 22,
          totalModules: 50,
          enabledModules: 44,
          operations: 32,
        },
      },
      jobs: {
        letter: "B",
        title: "Vedlegg B: Planlagte jobber og 24-timers døgnlinje",
        jobs: [
          {
            id: "docs-drift-check",
            title: "Ukentlig dokumentasjonssjekk",
            executor: "pulse",
            cadence: "Mandag 05:00",
            schedule: "0 5 * * 1",
            state: "active",
            enabled: true,
            source: "PULSE.toml",
            category: "docs",
            lastRun: "2026-12-16T05:00:00.000Z",
            lastResult: "ok",
            consecutiveFailures: 0,
            nextRun: "2026-12-23T05:00:00.000Z",
            scheduleError: null,
          },
          {
            id: "runtime-prune",
            title: "Nattlig opprydding",
            executor: "systemd",
            cadence: "Daglig 04:15",
            schedule: "15 4 * * *",
            state: "active",
            enabled: true,
            source: "systemd",
            category: "ops",
            lastRun: "2026-12-16T04:15:00.000Z",
            lastResult: "ok",
            consecutiveFailures: 0,
            nextRun: "2026-12-17T04:15:00.000Z",
            scheduleError: null,
          },
        ],
        daySchedule: [
          {
            id: "docs-drift-check",
            name: "Ukentlig dokumentasjonssjekk",
            title: "Ukentlig dokumentasjonssjekk",
            executor: "pulse",
            cadence: "05:00",
            schedule: "0 5 * * 1",
            minutes: [300],
            runsPerDay: 1,
            dense: false,
            status: "ok",
          },
          {
            id: "runtime-prune",
            name: "Nattlig opprydding",
            title: "Nattlig opprydding",
            executor: "systemd",
            cadence: "04:15",
            schedule: "15 4 * * *",
            minutes: [255],
            runsPerDay: 1,
            dense: false,
            status: "ok",
          },
          {
            id: "worklist-sync",
            name: "Arbeidsliste-synk",
            title: "Arbeidsliste-synk",
            executor: "pulse",
            cadence: "Hver 5. min",
            schedule: "*/5 * * * *",
            minutes: Array.from({ length: 288 }, (_, i) => i * 5),
            runsPerDay: 288,
            dense: true,
            status: "ok",
          },
        ],
        counts: {
          totalJobs: 3,
          activeJobs: 3,
          scheduledOnDayLine: 3,
          failingJobs: 0,
        },
      },
      tools: {
        letter: "C",
        title: "Vedlegg C: CLI-verktøy og Makefile-mål",
        tools: [
          {
            name: "DocsPortal",
            file: "TOOLS/DocsPortal.ts",
            description: "CLI for status, stempling og kontroll av dokumentasjonsportalen.",
          },
        ],
        makeTargets: [
          { target: "ci", description: "Kjør full lokal kvalitetsport." },
          { target: "docs-status", description: "Vis SHA-256 ferskhet for dokumentasjonen." },
        ],
        counts: { tools: 28, makeTargets: 14 },
      },
      extensions: {
        letter: "D",
        title: "Vedlegg D: MCP-verktøy, eksterne servere, skills og hooks",
        mcpTools: [
          {
            name: "docs_portal_status",
            module: "docs",
            description: "Read live SHA-256 drift and chapter counts.",
            write: false,
          },
        ],
        remoteMcpAllowlist: [],
        skills: [{ name: "Evals", description: "Evalueringsrammeverk for agenter." }],
        hooks: [{ name: "TextingGuard", file: "TextingGuard.hook.ts", description: "Godkjenningsvakt." }],
        counts: { mcpTools: 24, remoteMcpAllowlist: 0, skills: 18, hooks: 9 },
      },
    },
    liveCounts: {
      parts: 5,
      chapters: 7,
      freshChapters: 6,
      driftedChapters: 1,
      missingSourceChapters: 0,
      glossaryTerms: 27,
      pages: 58,
      enabledPages: 54,
      modules: 50,
      enabledModules: 44,
      operations: 32,
      mcpTools: 24,
      scheduledJobs: 12,
      cliTools: 28,
      makeTargets: 14,
      skills: 18,
      hooks: 9,
      bySection: {
        core: 8,
        operations: 16,
        domains: 14,
        memory: 8,
        system: 8,
      },
    },
    updateStatus: {
      openWish: null,
      history: [],
    },
    pdfAvailable: false,
  };

  return { ...base, ...overrides };
}

function assertCleanRenderedHtml(html: string, label: string): void {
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

function estimateNodeTextWidth(text: string, pxPerChar: number): number {
  return text.length * pxPerChar;
}

describe("DocsFigures: all 7 figure kinds and geometry invariants (F-106)", () => {
  test("renders all 7 figure types cleanly from a realistic DocsPortalPayload", () => {
    const portal = createRealisticPortalPayload();
    const expectedKinds: PortalFigureKind[] = [
      "flow",
      "bars",
      "matrix",
      "levels",
      "track",
      "steps",
      "day",
    ];

    const seenKinds = new Set<PortalFigureKind>();
    for (const chapter of portal.chapters) {
      expect(chapter.figure).toBeDefined();
      const fig = chapter.figure!;
      seenKinds.add(fig.kind);

      const html = renderToStaticMarkup(
        <DocsFigure figure={fig} portal={portal} density="screen" nowMinute={540} />,
      );
      assertCleanRenderedHtml(html, `chapter ${chapter.id} (${fig.kind})`);
      expect(html).toContain(fig.caption);
    }

    for (const kind of expectedKinds) {
      expect(seenKinds.has(kind)).toBe(true);
    }
  });

  test("FigureFlow system architecture passes validateFlowGeometry() with 0 overlaps and no text clipping", () => {
    const portal = createRealisticPortalPayload();
    const flow = buildSystemArchitectureFlow(portal);
    const validation = validateFlowGeometry(flow);

    expect(validation).toEqual({ ok: true, issues: [] });
    expect(flow.nodes.length).toBeGreaterThanOrEqual(10);
    expect((flow.lanes ?? []).length).toBe(4);
    expect((flow.edges ?? []).length).toBeGreaterThanOrEqual(8);

    const viewW = flow.width ?? 960;
    const viewH = flow.height;
    const lanesById = new Map((flow.lanes ?? []).map((lane) => [lane.id, lane]));
    const chapterAnchors = new Set(portal.chapters.map((ch) => `#chapter-${ch.id}`));

    for (const node of flow.nodes) {
      // Every clickable node must jump to an existing chapter anchor
      expect(node.href).toBeDefined();
      expect(chapterAnchors.has(node.href!)).toBe(true);

      // Node stays inside its assigned lane (below lane title bar)
      if (node.laneId) {
        const lane = lanesById.get(node.laneId);
        expect(lane).toBeDefined();
        const laneY = lane!.y ?? 10;
        expect(node.x).toBeGreaterThanOrEqual(lane!.x + 4);
        expect(node.x + node.w).toBeLessThanOrEqual(lane!.x + lane!.w - 4);
        expect(node.y).toBeGreaterThanOrEqual(laneY + 24);
        expect(node.y + node.h).toBeLessThanOrEqual(laneY + lane!.h - 4);
      }

      // Text width guard: centered label, sub lines, and mono value stay inside node box and viewBox
      const innerWidth = node.w - 12;
      const checkLine = (text: string, pxPerChar: number, field: string) => {
        const est = estimateNodeTextWidth(text, pxPerChar);
        if (est > innerWidth) {
          throw new Error(`Node ${node.id}.${field} ("${text}") exceeds width ${innerWidth} (${est}px)`);
        }
        expect(est).toBeLessThanOrEqual(innerWidth);
        const cx = node.x + node.w / 2;
        expect(cx - est / 2).toBeGreaterThanOrEqual(0);
        expect(cx + est / 2).toBeLessThanOrEqual(viewW);
      };

      checkLine(node.label, 7.2, "label");
      const subs = node.sub ? (Array.isArray(node.sub) ? node.sub : [node.sub]) : [];
      for (const s of subs) {
        checkLine(s, 6.8, "sub");
      }
      if (node.value) {
        checkLine(node.value, 7.4, "value");
      }

      // Vertical text stack fits inside node height
      const lineCount = 1 + subs.length + (node.value ? 1 : 0);
      expect(lineCount * 16 + 16).toBeLessThanOrEqual(node.h);
      expect(node.y + node.h).toBeLessThanOrEqual(viewH);
    }

    // Live counts are reflected inside the rendered SVG
    const html = renderToStaticMarkup(
      <DocsFigure
        figure={portal.chapters[0]!.figure!}
        portal={portal}
        density="screen"
      />,
    );
    expect(html).toContain("54 aktive sider");
    expect(html).toContain("44/50 moduler");
    expect(html).toContain("6/7 stemmer");
    expect(html).toContain('href="#chapter-03-security-privacy"');
  });

  test("FigureDaySchedule renders print sheets cleanly when jobs exceed 44 rows", () => {
    const portal = createRealisticPortalPayload();
    const manyJobs = Array.from({ length: 50 }, (_, idx) => ({
      id: `job-${idx + 1}`,
      name: `Planlagt jobb ${idx + 1}`,
      title: `Planlagt jobb ${idx + 1}`,
      executor: idx % 2 === 0 ? "pulse" : "systemd",
      cadence: "Daglig",
      schedule: `${idx % 60} ${Math.floor(idx / 3) % 24} * * *`,
      minutes: [((idx * 23) % 1440)],
      runsPerDay: 1,
      dense: false,
      status: "ok" as const,
    }));

    portal.appendices.jobs.daySchedule = manyJobs;
    const rows = buildDayScheduleRows(portal);
    expect(rows).toHaveLength(50);

    const html = renderToStaticMarkup(
      <DocsFigure
        figure={portal.chapters[6]!.figure!}
        portal={portal}
        density="print"
      />,
    );
    assertCleanRenderedHtml(html, "day print split");
    expect(html).toContain("del 1 av 2");
    expect(html).toContain("del 2 av 2");
    expect(html).toContain("print-sheet print-wide");
  });

  test("FigureDaySchedule handles empty schedule gracefully", () => {
    const portal = createRealisticPortalPayload();
    portal.appendices.jobs.daySchedule = [];

    const html = renderToStaticMarkup(
      <DocsFigure figure={portal.chapters[6]!.figure!} portal={portal} density="screen" />,
    );
    assertCleanRenderedHtml(html, "day empty");
    expect(html).toContain("Ingen planlagte kjøringer å vise.");
  });

  test("builders produce deterministic data for bars, levels, matrix, track, and steps", () => {
    const portal = createRealisticPortalPayload();

    const bars = buildDomainDistributionBars(portal);
    expect(bars.length).toBeGreaterThanOrEqual(8);
    expect(bars.find((b) => b.label === "Sider")?.value).toBe(54);
    expect(bars.find((b) => b.label === "Moduler")?.value).toBe(44);

    const levels = buildCoverageLevels(portal);
    expect(levels).toHaveLength(portal.chapters.length + 1);
    expect(levels[1]?.tone).toBe("3"); // drifted chapter

    const matrix = buildSecurityMatrix(portal);
    expect(matrix.columns).toHaveLength(4);
    expect(matrix.rows).toHaveLength(4);
    expect(matrix.examples?.items).toHaveLength(4);

    const track = buildWishLifecycleTrack(portal);
    expect(track.steps).toHaveLength(6);
    expect(track.groups).toHaveLength(3);

    // Steps reflect live open wish progress
    const driftedSteps = buildUpdateProgressSteps(portal);
    expect(driftedSteps[1]?.state).toBe("current");

    const inProgressPortal = createRealisticPortalPayload({
      updateStatus: {
        openWish: {
          id: 42,
          publicId: "W-042",
          status: "in_progress",
          createdAt: "2026-12-16T07:00:00.000Z",
          updatedAt: "2026-12-16T07:10:00.000Z",
          href: "/wishes?id=42",
          step: 3,
          stepLabel: "Under oppdatering",
        },
        history: [],
      },
    });
    const inProgressSteps = buildUpdateProgressSteps(inProgressPortal);
    expect(inProgressSteps[1]?.state).toBe("done");
    expect(inProgressSteps[1]?.href).toBe("/wishes?id=42");
    expect(inProgressSteps[2]?.state).toBe("current");

    const allFreshPortal = createRealisticPortalPayload({
      drift: {
        ...portal.drift,
        freshChapters: 7,
        driftedChapters: 0,
        missingSourceChapters: 0,
        summaryText: "7 av 7 kapitler stemmer med koden",
      },
    });
    const freshSteps = buildUpdateProgressSteps(allFreshPortal);
    expect(freshSteps.every((s) => s.state === "done")).toBe(true);
  });

  test("validates Node coordinate sanity even under large live counts", () => {
    const hugePortal = createRealisticPortalPayload({
      liveCounts: {
        parts: 5,
        chapters: 7,
        freshChapters: 7,
        driftedChapters: 0,
        missingSourceChapters: 0,
        glossaryTerms: 99,
        pages: 120,
        enabledPages: 112,
        modules: 99,
        enabledModules: 95,
        operations: 120,
        mcpTools: 48,
        scheduledJobs: 64,
        cliTools: 180,
        makeTargets: 25,
        skills: 99,
        hooks: 40,
        bySection: { core: 20, operations: 40, domains: 32, system: 20 },
      },
    });
    const flow = buildSystemArchitectureFlow(hugePortal);
    expect(validateFlowGeometry(flow)).toEqual({ ok: true, issues: [] });

    const checkNode = (node: FlowNode) => {
      if (node.value) {
        expect(estimateNodeTextWidth(node.value, 7.4)).toBeLessThanOrEqual(node.w - 10);
      }
    };
    flow.nodes.forEach(checkNode);
  });
});

describe("DocsPortalView search, quality harmonization, and drift helpers (F-007, F-108, F-109)", () => {
  test("indexes and searches chapters, rules, glossary, all 4 appendices, and wiki titles", () => {
    const portal = createRealisticPortalPayload();
    const wikiIndex: WikiIndexPayload = {
      tree: [
        {
          label: "Documentation",
          children: [
            {
              label: "Overview",
              children: [
                {
                  label: "LifeOS System Architecture",
                  slug: "LifeosSystemArchitecture",
                  category: "system-doc",
                },
              ],
            },
          ],
        },
      ],
      recentChanges: [],
      stats: { totalSystem: 1 },
    };

    const entries = buildDocsSearchIndex(portal, wikiIndex);

    // Chapter match
    const chHits = searchDocsPortal(entries, "Billing Guard");
    expect(chHits.some((h) => h.entry.kind === "chapter" || h.entry.kind === "rule")).toBe(true);

    // Glossary match
    const glossHits = searchDocsPortal(entries, "write-ahead");
    expect(glossHits.some((h) => h.entry.kind === "glossary" && h.entry.targetId === "term-sqlite-wal")).toBe(true);

    // Appendix A match (Norwegian ø preserved distinctly from o)
    const appAHits = searchDocsPortal(entries, "Endringsønsker");
    expect(appAHits.some((h) => h.entry.kind === "appendix-a")).toBe(true);
    expect(searchDocsPortal(entries, "Endringsonsker").some((h) => h.entry.title.includes("Endringsønsker"))).toBe(false);

    // Appendix B match
    const appBHits = searchDocsPortal(entries, "Nattlig opprydding");
    expect(appBHits.some((h) => h.entry.kind === "appendix-b")).toBe(true);

    // Appendix C match
    const appCHits = searchDocsPortal(entries, "docs-status");
    expect(appCHits.some((h) => h.entry.kind === "appendix-c")).toBe(true);

    // Appendix D match
    const appDHits = searchDocsPortal(entries, "TextingGuard");
    expect(appDHits.some((h) => h.entry.kind === "appendix-d")).toBe(true);

    // Wiki match
    const wikiHits = searchDocsPortal(entries, "System Architecture");
    expect(
      wikiHits.some(
        (h) => h.entry.kind === "wiki" && h.entry.href === "/docs?doc=LifeosSystemArchitecture",
      ),
    ).toBe(true);
  });

  test("buildSearchExcerpt enforces 180-char window centered around query hits", () => {
    const longText = `${"Innledende tekst om systemet. ".repeat(12)}Her står nøkkelordet sikkerhetsvakt midt i avsnittet. ${"Avsluttende forklaring om lokal drift. ".repeat(10)}`;
    const excerpt = buildSearchExcerpt(longText, "sikkerhetsvakt", 180);
    expect(excerpt.length).toBeLessThanOrEqual(182);
    expect(excerpt).toContain("sikkerhetsvakt");
  });

  test("formatWikiQuality harmonizes percentage (<= 1) and 0-10 scales", () => {
    expect(formatWikiQuality(0.87)).toBe("87%");
    expect(formatWikiQuality(1)).toBe("100%");
    expect(formatWikiQuality(8.5)).toBe("8.5/10");
    expect(formatWikiQuality(null)).toBe("kvalitet ikke oppgitt");
    expect(formatWikiQuality(undefined)).toBe("kvalitet ikke oppgitt");
  });

  test("driftStatusMeta returns canonical Norwegian labels and status dims", () => {
    expect(driftStatusMeta("fresh")).toEqual({ label: "Stemmer med koden", dim: "ok" });
    expect(driftStatusMeta("drifted")).toEqual({ label: "Endret siden stempling", dim: "warn" });
    expect(driftStatusMeta("missing_source")).toEqual({ label: "Kilde mangler", dim: "err" });
  });
});
