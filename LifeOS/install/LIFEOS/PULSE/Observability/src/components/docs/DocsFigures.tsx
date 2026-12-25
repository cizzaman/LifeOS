"use client";

import {
  FigureBars,
  FigureDaySchedule,
  FigureFlow,
  FigureLevels,
  FigureMatrix,
  FigureSteps,
  FigureTrack,
  splitDaySheets,
  type DayScheduleRow,
  type DayWindowBand,
  type FigureBarItem,
  type FigureFlowProps,
  type FigureLevelRow,
  type FigureMatrixProps,
  type FigureStepItem,
  type FigureTrackProps,
  type FlowEdge,
  type FlowLane,
  type FlowNode,
  type StepState,
} from "@/components/figures";
import type { FigureTone } from "@/lib/viz-types";

/* ── Shared API contract types matching GET /api/docs/portal (F-105 - F-112) ── */

export type PortalFigureKind =
  | "flow"
  | "day"
  | "steps"
  | "bars"
  | "levels"
  | "matrix"
  | "track";

export interface PortalPart {
  id: string;
  number: string;
  title: string;
  summary: string;
  chapters: string[];
}

export interface PortalManifest {
  version: number;
  title: string;
  subtitle: string;
  parts: PortalPart[];
}

export interface PortalSection {
  id: string;
  heading: string;
  body: string;
}

export interface PortalRule {
  id: string;
  title: string;
  detail: string;
}

export interface PortalCodeRef {
  label: string;
  path: string;
  note: string;
}

export interface PortalFigureSpec {
  kind: PortalFigureKind;
  id: string;
  caption: string;
}

export interface PortalChapter {
  id: string;
  number: string;
  partId: string;
  title: string;
  summary: string;
  sources: string[];
  pages: string[];
  sections: PortalSection[];
  rules: PortalRule[];
  code: PortalCodeRef[];
  docs: string[];
  terms: string[];
  figure?: PortalFigureSpec;
}

export interface GlossaryEntry {
  id: string;
  term: string;
  definition: string;
  chapterId?: string;
  related?: string[];
}

export interface PortalGlossary {
  version: number;
  entries: GlossaryEntry[];
}

export type ChapterDriftStatus = "fresh" | "drifted" | "missing_source";

export interface ChapterDriftEntry {
  id: string;
  number: string;
  title: string;
  status: ChapterDriftStatus;
  currentHash: string;
  stampedHash: string | null;
  missingSources: string[];
  sourceFileCount: number;
}

export interface PortalStateRepoStats {
  chapters: number;
  sourceFiles: number;
  testFiles?: number;
  docFiles?: number;
  toolsCount?: number;
  commits?: number;
}

export interface PortalDriftReport {
  rootDir: string;
  portalDir: string;
  stampedAt: string | null;
  commit: string | null;
  totalChapters: number;
  freshChapters: number;
  driftedChapters: number;
  missingSourceChapters: number;
  summaryText: string;
  chapters: ChapterDriftEntry[];
  repository?: PortalStateRepoStats;
}

export interface AppendixPageRow {
  href: string;
  label: string;
  section: string;
  subgroup: string | null;
  module: string | null;
  enabled: boolean;
  goKey: string | null;
  searchArea: string;
  observerScope: string;
  hidden: boolean;
}

export interface AppendixOperationRow {
  id: string;
  module: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  scope: "read" | "write";
  confirm: boolean;
  summary: string;
  paramsSchema?: Record<string, unknown>;
}

export interface AppendixSurfaces {
  letter: "A";
  title: string;
  pages: AppendixPageRow[];
  modules: Array<{ name: string; enabled: boolean }>;
  operations: AppendixOperationRow[];
  counts: {
    totalPages: number;
    enabledPages: number;
    hiddenPages: number;
    shortcuts: number;
    totalModules: number;
    enabledModules: number;
    operations: number;
  };
}

export interface AppendixJobRow {
  id: string;
  title: string;
  executor: string;
  cadence: string;
  schedule: string | null;
  state: string;
  enabled: boolean;
  source: string | null;
  category: string | null;
  lastRun: string | null;
  lastResult: "ok" | "error" | null;
  consecutiveFailures: number;
  nextRun: string | null;
  scheduleError: string | null;
}

export interface AppendixDayScheduleRow {
  id: string;
  name: string;
  title: string;
  executor: string;
  cadence: string;
  schedule: string;
  minutes: number[];
  runsPerDay: number;
  dense: boolean;
  status: "ok" | "warn" | "bad" | "paused";
}

export interface AppendixJobs {
  letter: "B";
  title: string;
  jobs: AppendixJobRow[];
  daySchedule: AppendixDayScheduleRow[];
  counts: {
    totalJobs: number;
    activeJobs: number;
    scheduledOnDayLine: number;
    failingJobs: number;
  };
}

export interface AppendixToolRow {
  name: string;
  file: string;
  description: string;
}

export interface AppendixMakeTargetRow {
  target: string;
  description: string;
}

export interface AppendixTools {
  letter: "C";
  title: string;
  tools: AppendixToolRow[];
  makeTargets: AppendixMakeTargetRow[];
  counts: {
    tools: number;
    makeTargets: number;
  };
}

export interface AppendixMcpToolRow {
  name: string;
  module: string;
  description: string;
  write?: boolean;
  inputSchema?: Record<string, unknown>;
}

export interface AppendixSkillRow {
  name: string;
  description: string;
}

export interface AppendixHookRow {
  name: string;
  file: string;
  description: string;
}

export interface AppendixExtensions {
  letter: "D";
  title: string;
  mcpTools: AppendixMcpToolRow[];
  remoteMcpAllowlist: string[];
  skills: AppendixSkillRow[];
  hooks: AppendixHookRow[];
  counts: {
    mcpTools: number;
    remoteMcpAllowlist: number;
    skills: number;
    hooks: number;
  };
}

export interface DocsPortalAppendices {
  surfaces: AppendixSurfaces;
  jobs: AppendixJobs;
  tools: AppendixTools;
  extensions: AppendixExtensions;
}

export interface DocsPortalLiveCounts {
  parts: number;
  chapters: number;
  freshChapters: number;
  driftedChapters: number;
  missingSourceChapters: number;
  glossaryTerms: number;
  pages: number;
  enabledPages: number;
  modules: number;
  enabledModules: number;
  operations: number;
  mcpTools: number;
  scheduledJobs: number;
  cliTools: number;
  makeTargets: number;
  skills: number;
  hooks: number;
  bySection: Record<string, number>;
}

export type DocsWishStatus =
  | "new"
  | "needs_answer"
  | "in_progress"
  | "done"
  | "declined";

export interface DocsUpdateProgressItem {
  id: number;
  publicId: string;
  status: DocsWishStatus;
  createdAt: string;
  updatedAt: string;
  href: string;
  step: number;
  stepLabel: string;
}

export interface DocsUpdateHistoryItem {
  id: number;
  publicId: string;
  status: DocsWishStatus;
  createdAt: string;
  closedAt: string | null;
  href: string;
}

export interface DocsPortalUpdateStatus {
  openWish: DocsUpdateProgressItem | null;
  history: DocsUpdateHistoryItem[];
}

export interface DocsPortalPayload {
  generatedAt: string;
  manifest: PortalManifest;
  chapters: PortalChapter[];
  glossary: PortalGlossary;
  drift: PortalDriftReport;
  appendices: DocsPortalAppendices;
  liveCounts: DocsPortalLiveCounts;
  updateStatus: DocsPortalUpdateStatus;
  pdfAvailable: boolean;
}

export interface RequestUpdateApiResponse {
  created: boolean;
  idempotent: boolean;
  wish: {
    id: number;
    publicId: string;
    status: DocsWishStatus;
    purpose: "documentation";
    placeKey: string;
    link: string;
    createdAt: string;
    updatedAt: string;
    href: string;
  };
  drift: {
    totalChapters: number;
    freshChapters: number;
    driftedChapters: number;
    missingSourceChapters: number;
    summaryText: string;
  };
}

/* ── Shared constants & helpers ── */

export const DAY_SCHEDULE_WINDOWS: readonly DayWindowBand[] = [
  {
    startMin: 21 * 60,
    endMin: 6 * 60,
    label: "Stilletid 21:00 til 06:00",
    tone: "3",
  },
];

function executorTone(executor: string): FigureTone {
  switch (executor.toLowerCase()) {
    case "pulse":
      return "primary";
    case "systemd":
      return "2";
    case "launchd":
      return "3";
    case "arbol":
      return "4";
    case "hermes":
      return "6";
    default:
      return "1";
  }
}

function dayStatusText(status: AppendixDayScheduleRow["status"]): string {
  switch (status) {
    case "ok":
      return "OK";
    case "warn":
      return "Advarsel";
    case "bad":
      return "Feilet";
    case "paused":
      return "Pauset";
  }
}

/* ── 1. System Architecture Flow builder (`flow`) ── */

export function buildSystemArchitectureFlow(
  portal: DocsPortalPayload,
  caption?: string,
): FigureFlowProps {
  const { liveCounts, appendices, drift } = portal;
  const allFresh =
    drift.driftedChapters === 0 && drift.missingSourceChapters === 0 && drift.totalChapters > 0;

  const lanes: FlowLane[] = [
    { id: "surfaces", label: "Brukerflate", x: 12, y: 12, w: 204, h: 356 },
    { id: "guards", label: "Sikkerhetsvakter", x: 236, y: 12, w: 204, h: 356 },
    { id: "daemon", label: "Pulse-daemon", x: 460, y: 12, w: 224, h: 356 },
    { id: "storage", label: "Lagring og kilder", x: 704, y: 12, w: 244, h: 356 },
  ];

  const nodes: FlowNode[] = [
    {
      id: "ui-shell",
      label: "Observability UI",
      sub: "6 temaer, statisk",
      value: `${liveCounts.enabledPages} aktive sider`,
      x: 24,
      y: 48,
      w: 180,
      h: 86,
      tone: "primary",
      laneId: "surfaces",
      href: "#chapter-01-overview",
      tip: {
        title: "Observability UI",
        subtitle: "Kapittel 01: Systemoversikt",
        rows: [
          { label: "Aktive sider", value: String(liveCounts.enabledPages), color: "primary" },
          { label: "Totalt i manifest", value: String(liveCounts.pages) },
          { label: "Snarveier (g)", value: String(appendices.surfaces.counts.shortcuts) },
        ],
        hint: "Klikk for å hoppe til kapittel 01",
      },
    },
    {
      id: "search-ask",
      label: "Søk og Spør",
      sub: "POST søk og AI-panel",
      value: `${appendices.surfaces.counts.shortcuts} snarveier`,
      x: 24,
      y: 158,
      w: 180,
      h: 86,
      tone: "2",
      laneId: "surfaces",
      href: "#chapter-04-search-shortcuts-ai",
      tip: {
        title: "Kommandopalett og Spør",
        subtitle: "Kapittel 04: Søk, snarveier og AI",
        rows: [
          { label: "Søk", value: "POST /api/search (350ms)", color: "2" },
          { label: "AI-vern", value: "Billing Guard aktiv" },
          { label: "Snarveier", value: `${appendices.surfaces.counts.shortcuts} g-mål` },
        ],
        hint: "Klikk for å hoppe til kapittel 04",
      },
    },
    {
      id: "wishes-ui",
      label: "Ønsker og varsler",
      sub: "Kryptert arbeidsflyt",
      value: "3 arbeidsflater",
      x: 24,
      y: 268,
      w: 180,
      h: 86,
      tone: "4",
      laneId: "surfaces",
      href: "#chapter-05-wishes-worklist-notifications",
      tip: {
        title: "Endringsønsker, arbeidsliste og varsler",
        subtitle: "Kapittel 05",
        rows: [
          { label: "Kryptering", value: "AES-256-GCM på disk", color: "4" },
          { label: "Vedlegg", value: "Magiske bytes + SHA-256" },
          { label: "E-post", value: "Stilletid + at-most-once" },
        ],
        hint: "Klikk for å hoppe til kapittel 05",
      },
    },
    {
      id: "edge-guards",
      label: "Vert og Tailnet",
      sub: "host, tailnet og CSP",
      value: "127.0.0.1:31337",
      x: 248,
      y: 76,
      w: 180,
      h: 92,
      tone: "3",
      laneId: "guards",
      href: "#chapter-03-security-privacy",
      tip: {
        title: "Nettverks- og header-vakt",
        subtitle: "Kapittel 03: Sikkerhetsmodell",
        rows: [
          { label: "Binding", value: "127.0.0.1:31337", color: "3" },
          { label: "Tilgang", value: "Loopback + Tailscale Serve" },
          { label: "Headere", value: "CSP, nosniff, no-store" },
        ],
        hint: "Klikk for å hoppe til kapittel 03",
      },
    },
    {
      id: "readonly-gate",
      label: "Lesemodus og kvote",
      sub: "Rate-limit og 403",
      value: "AES-256-GCM",
      x: 248,
      y: 212,
      w: 180,
      h: 92,
      tone: "5",
      laneId: "guards",
      href: "#chapter-03-security-privacy",
      tip: {
        title: "Lesemodus, rate-limit og kryptering",
        subtitle: "Kapittel 03: Sikkerhetsmodell",
        rows: [
          { label: "Lesemodus", value: "Server 403 på mutasjoner", color: "5" },
          { label: "Rate-limit", value: "Token-bucket per gruppe" },
          { label: "Nøkler", value: "Utenfor repoet + rotasjon" },
        ],
        hint: "Klikk for å hoppe til kapittel 03",
      },
    },
    {
      id: "pulse-core",
      label: "Pulse kjøretid",
      sub: "Modulbrytere og API",
      value: `${liveCounts.enabledModules}/${liveCounts.modules} moduler`,
      x: 472,
      y: 48,
      w: 200,
      h: 86,
      tone: "primary",
      laneId: "daemon",
      href: "#chapter-02-pulse-runtime",
      tip: {
        title: "Pulse kjøretid",
        subtitle: "Kapittel 02: Kjøretid og lagring",
        rows: [
          {
            label: "Aktive moduler",
            value: `${liveCounts.enabledModules} av ${liveCounts.modules}`,
            color: "primary",
          },
          { label: "Operasjoner", value: String(liveCounts.operations) },
          { label: "Konfig", value: "PULSE.toml + PULSE.user.toml" },
        ],
        hint: "Klikk for å hoppe til kapittel 02",
      },
    },
    {
      id: "ext-mcp",
      label: "MCP og Workshop",
      sub: "Operasjoner, sandkasse",
      value: `${liveCounts.operations} ops · ${liveCounts.mcpTools} MCP`,
      x: 472,
      y: 158,
      w: 200,
      h: 86,
      tone: "6",
      laneId: "daemon",
      href: "#chapter-06-dashboards-workshop-mcp",
      tip: {
        title: "Dashbord, Workshop og MCP",
        subtitle: "Kapittel 06: Utvidbarhet",
        rows: [
          { label: "Operasjoner", value: String(liveCounts.operations), color: "6" },
          { label: "MCP-verktøy", value: String(liveCounts.mcpTools) },
          { label: "Sandkasse", value: "Opphavsløs iframe + CSP" },
        ],
        hint: "Klikk for å hoppe til kapittel 06",
      },
    },
    {
      id: "jobs-ops",
      label: "Jobber og drift",
      sub: "Cron, trafikk og CI",
      value: `${liveCounts.scheduledJobs} jobber · ${liveCounts.cliTools} CLI`,
      x: 472,
      y: 268,
      w: 200,
      h: 86,
      tone: "1",
      laneId: "daemon",
      href: "#chapter-07-operations-backup-ci",
      tip: {
        title: "Drift, planlagte jobber og CLI",
        subtitle: "Kapittel 07: Drift og kvalitet",
        rows: [
          { label: "Planlagte jobber", value: String(liveCounts.scheduledJobs), color: "1" },
          { label: "CLI-verktøy", value: String(liveCounts.cliTools) },
          { label: "Makefile-mål", value: String(liveCounts.makeTargets) },
        ],
        hint: "Klikk for å hoppe til kapittel 07",
      },
    },
    {
      id: "sqlite-wal",
      label: "SQLite WAL",
      sub: "wishes, ops, ai-studio",
      value: "3 lokale databaser",
      x: 716,
      y: 48,
      w: 220,
      h: 86,
      tone: "good",
      laneId: "storage",
      href: "#chapter-02-pulse-runtime",
      tip: {
        title: "Lokal SQLite WAL-lagring",
        subtitle: "Kapittel 02: Lokal lagring",
        rows: [
          { label: "Databaser", value: "wishes, ops, ai-studio", color: "good" },
          { label: "Modus", value: "WAL + BEGIN IMMEDIATE" },
          { label: "Verifikasjon", value: "Lokalt filsystem + integrity" },
        ],
        hint: "Klikk for å hoppe til kapittel 02",
      },
    },
    {
      id: "user-layer",
      label: "Privat brukerlag",
      sub: "TELOS, USER og MEMORY",
      value: `${liveCounts.skills} skills · ${liveCounts.hooks} hooks`,
      x: 716,
      y: 158,
      w: 220,
      h: 86,
      tone: "3",
      laneId: "storage",
      href: "#chapter-01-overview",
      tip: {
        title: "Privat brukerlag og utvidelser",
        subtitle: "Kapittel 01 og Vedlegg D",
        rows: [
          { label: "Skills", value: String(liveCounts.skills), color: "3" },
          { label: "Hooks", value: String(liveCounts.hooks) },
          { label: "Isolasjon", value: "Utenfor offentlig git-repo" },
        ],
        hint: "Klikk for å hoppe til kapittel 01",
      },
    },
    {
      id: "docs-portal",
      label: "Dokumentasjonsportal",
      sub: "SHA-256 og 4 vedlegg",
      value: `${drift.freshChapters}/${drift.totalChapters} stemmer`,
      x: 716,
      y: 268,
      w: 220,
      h: 86,
      tone: allFresh ? "good" : "3",
      laneId: "storage",
      href: "#chapter-07-operations-backup-ci",
      tip: {
        title: "Levende dokumentasjonsportal",
        subtitle: drift.summaryText,
        rows: [
          {
            label: "Ferskhet",
            value: `${drift.freshChapters} av ${drift.totalChapters}`,
            color: allFresh ? "good" : "3",
          },
          { label: "Ordliste", value: `${liveCounts.glossaryTerms} begreper` },
          { label: "Vedlegg", value: "A, B, C og D (live)" },
        ],
        hint: "Klikk for å hoppe til kapittel 07",
      },
    },
  ];

  const edges: FlowEdge[] = [
    { from: "ui-shell", to: "edge-guards", fromSide: "right", toSide: "left", tone: "primary" },
    { from: "search-ask", to: "edge-guards", fromSide: "right", toSide: "left", tone: "2" },
    { from: "wishes-ui", to: "readonly-gate", fromSide: "right", toSide: "left", tone: "4" },
    {
      from: "edge-guards",
      to: "pulse-core",
      fromSide: "right",
      toSide: "left",
      label: "HTTP",
      tone: "primary",
    },
    { from: "edge-guards", to: "ext-mcp", fromSide: "right", toSide: "left", tone: "6" },
    {
      from: "readonly-gate",
      to: "pulse-core",
      fromSide: "right",
      toSide: "left",
      dashed: true,
      tone: "5",
    },
    {
      from: "readonly-gate",
      to: "jobs-ops",
      fromSide: "right",
      toSide: "left",
      dashed: true,
      tone: "3",
    },
    {
      from: "pulse-core",
      to: "sqlite-wal",
      fromSide: "right",
      toSide: "left",
      label: "WAL",
      tone: "good",
    },
    { from: "pulse-core", to: "user-layer", fromSide: "right", toSide: "left", tone: "3" },
    { from: "ext-mcp", to: "sqlite-wal", fromSide: "right", toSide: "left", tone: "6" },
    {
      from: "jobs-ops",
      to: "docs-portal",
      fromSide: "right",
      toSide: "left",
      label: "SHA-256",
      tone: "1",
    },
  ];

  return {
    id: "fig-system-architecture",
    width: 960,
    height: 380,
    lanes,
    nodes,
    edges,
    mobileSummary:
      "Alle forespørsler går fra brukerflaten gjennom verts- og tailnet-vakt til Pulse-daemonen og lokal lagring.",
    caption:
      caption ??
      "Arkitekturkart over brukerflate, sikkerhetsvakter, Pulse-daemon og lokal lagring med klikkbare noder til kapitlene.",
    ariaLabel: "Systemarkitektur for LifeOS med fire lag og klikkbare kapittelnoder",
  };
}

/* ── 2. 24-hour Day Schedule builder (`day`) ── */

export function buildDayScheduleRows(portal: DocsPortalPayload): DayScheduleRow[] {
  return portal.appendices.jobs.daySchedule.map((row) => ({
    id: row.id,
    name: row.title || row.name,
    schedule: row.cadence || row.schedule,
    minutes: row.minutes,
    dense: row.dense,
    runsPerDay: row.runsPerDay,
    tone: executorTone(row.executor),
    status: row.status,
    href: "/jobs",
    tip: {
      title: row.title || row.name,
      subtitle: `${row.executor} · ${row.schedule}`,
      rows: [
        { label: "Frekvens", value: row.cadence, color: executorTone(row.executor) },
        { label: "Kjøringer per døgn", value: String(row.runsPerDay) },
        { label: "Status", value: dayStatusText(row.status) },
      ],
      hint: "Åpne planlagte jobber i /jobs",
    },
  }));
}

/* ── 3. 4-step documentation update flow builder (`steps`) ── */

export function buildUpdateProgressSteps(portal: DocsPortalPayload): FigureStepItem[] {
  const { drift, updateStatus } = portal;
  const openWish = updateStatus.openWish;
  const hasDrift = drift.driftedChapters > 0 || drift.missingSourceChapters > 0;
  const allFresh = !hasDrift && drift.totalChapters > 0;
  const shortCommit = drift.commit ? drift.commit.slice(0, 12) : null;

  let step1State: StepState = "done";
  let step2State: StepState = "todo";
  let step3State: StepState = "todo";
  let step4State: StepState = "todo";

  if (openWish) {
    step1State = "done";
    if (openWish.status === "declined") {
      step2State = "done";
      step3State = "stopped";
      step4State = "todo";
    } else if (openWish.step <= 1) {
      step2State = "current";
      step3State = "todo";
      step4State = "todo";
    } else if (openWish.step === 2) {
      step2State = "done";
      step3State = "current";
      step4State = "todo";
    } else if (openWish.step === 3) {
      step2State = "done";
      step3State = "current";
      step4State = "todo";
    } else {
      step2State = "done";
      step3State = "done";
      step4State = allFresh ? "done" : "current";
    }
  } else if (allFresh) {
    step1State = "done";
    step2State = "done";
    step3State = "done";
    step4State = drift.commit ? "done" : "current";
  } else {
    step1State = "done";
    step2State = "current";
    step3State = "todo";
    step4State = "todo";
  }

  return [
    {
      id: "detect-drift",
      label: "1. Sjekk kildefingeravtrykk",
      code: "POST /api/docs/refresh",
      detail: drift.summaryText,
      state: step1State,
      tip: {
        title: "SHA-256 kontroll uten AI",
        rows: [
          { label: "Stemmer", value: String(drift.freshChapters), color: "good" },
          { label: "Endret", value: String(drift.driftedChapters), color: "3" },
          { label: "Mangler kilde", value: String(drift.missingSourceChapters), color: "bad" },
        ],
      },
    },
    {
      id: "request-update",
      label: "2. Bestill oppdatering",
      code: "POST /api/docs/request-update",
      detail: openWish
        ? `Åpen oppgave ${openWish.publicId}: ${openWish.stepLabel}`
        : hasDrift
          ? "Klar for idempotent bestilling i /wishes"
          : "Ingen åpen oppdateringsoppgave nødvendig",
      state: step2State,
      href: openWish ? openWish.href : undefined,
      tip: {
        title: "Idempotent oppgavebestilling",
        rows: [
          { label: "Maks åpne oppgaver", value: "1 med purpose = documentation" },
          { label: "Aktiv oppgave", value: openWish ? openWish.publicId : "Ingen" },
        ],
      },
    },
    {
      id: "verify-changes",
      label: "3. Oppdater og verifiser",
      code: "make ci",
      detail: "Tester kapitler, figurer, PublicRepoGuard og TypeScript",
      state: step3State,
      tip: {
        title: "Lokal kvalitetsport",
        rows: [
          { label: "Sjekker", value: "bun test, tsc, remap-palette, PublicRepoGuard" },
          { label: "Pris", value: "0 kr på egen runner" },
        ],
      },
    },
    {
      id: "stamp-commit",
      label: "4. Stemple mot git",
      code: "DocsPortal.ts stamp",
      detail: shortCommit
        ? `Sist stemplet mot commit ${shortCommit}`
        : "Ikke stemplet mot git-commit ennå",
      state: step4State,
      tip: {
        title: "Stempling av state.json",
        rows: [
          { label: "Commit", value: shortCommit ?? "Ikke satt" },
          { label: "Krav", value: "Krever gyldig git-repo" },
        ],
      },
    },
  ];
}

/* ── 4. Domain distribution bars builder (`bars`) ── */

export function buildDomainDistributionBars(portal: DocsPortalPayload): FigureBarItem[] {
  const { liveCounts } = portal;
  const sectionRows = Object.entries(liveCounts.bySection)
    .sort((a, b) => b[1] - a[1])
    .map(([section, count]) => ({ label: section, value: String(count) }));

  return [
    {
      label: "Sider",
      value: liveCounts.enabledPages,
      tone: "1",
      tip: {
        title: "Aktive sider i nav-manifest",
        subtitle: `${liveCounts.enabledPages} av ${liveCounts.pages} sider aktive`,
        rows: sectionRows.length > 0 ? sectionRows : [{ label: "Aktive", value: String(liveCounts.enabledPages) }],
      },
    },
    {
      label: "Moduler",
      value: liveCounts.enabledModules,
      tone: "2",
      tip: {
        title: "Aktive Pulse-moduler",
        rows: [
          { label: "Påslått", value: String(liveCounts.enabledModules), color: "2" },
          { label: "Totalt registrert", value: String(liveCounts.modules) },
        ],
      },
    },
    {
      label: "Operasjoner",
      value: liveCounts.operations,
      tone: "3",
      tip: {
        title: "Registrerte API-operasjoner",
        rows: [{ label: "Antall i katalog", value: String(liveCounts.operations), color: "3" }],
      },
    },
    {
      label: "MCP",
      value: liveCounts.mcpTools,
      tone: "4",
      tip: {
        title: "MCP-verktøy",
        rows: [
          { label: "Tilgjengelige verktøy", value: String(liveCounts.mcpTools), color: "4" },
          {
            label: "Eksterne verter",
            value: String(portal.appendices.extensions.counts.remoteMcpAllowlist),
          },
        ],
      },
    },
    {
      label: "Jobber",
      value: liveCounts.scheduledJobs,
      tone: "6",
      tip: {
        title: "Planlagte jobber (Vedlegg B)",
        rows: [
          { label: "Totalt", value: String(liveCounts.scheduledJobs), color: "6" },
          { label: "På døgnlinje", value: String(portal.appendices.jobs.counts.scheduledOnDayLine) },
        ],
      },
    },
    {
      label: "CLI",
      value: liveCounts.cliTools,
      tone: "1",
      tip: {
        title: "CLI-verktøy (TOOLS/*.ts)",
        rows: [{ label: "Verktøy", value: String(liveCounts.cliTools), color: "1" }],
      },
    },
    {
      label: "Make",
      value: liveCounts.makeTargets,
      tone: "2",
      tip: {
        title: "Makefile-mål",
        rows: [{ label: "Mål", value: String(liveCounts.makeTargets), color: "2" }],
      },
    },
    {
      label: "Skills",
      value: liveCounts.skills,
      tone: "4",
      tip: {
        title: "Installerte skills",
        rows: [{ label: "Skills", value: String(liveCounts.skills), color: "4" }],
      },
    },
    {
      label: "Hooks",
      value: liveCounts.hooks,
      tone: "3",
      tip: {
        title: "Aktive hooks",
        rows: [{ label: "Hooks", value: String(liveCounts.hooks), color: "3" }],
      },
    },
  ];
}

/* ── 5. Coverage and freshness levels builder (`levels`) ── */

export function buildCoverageLevels(portal: DocsPortalPayload): FigureLevelRow[] {
  const driftById = new Map(portal.drift.chapters.map((entry) => [entry.id, entry]));

  const chapterRows: FigureLevelRow[] = portal.chapters.map((chapter) => {
    const entry = driftById.get(chapter.id);
    const status = entry?.status ?? "drifted";
    const fileCount = entry?.sourceFileCount ?? chapter.sources.length;
    const statusLabel =
      status === "fresh"
        ? "Stemmer"
        : status === "missing_source"
          ? "Mangler kilde"
          : "Endret";
    const share = status === "fresh" ? 100 : status === "drifted" ? 55 : null;
    const tone: FigureTone =
      status === "fresh" ? "good" : status === "missing_source" ? "bad" : "3";

    return {
      id: `level-${chapter.id}`,
      label: `${chapter.number} ${chapter.title}`,
      rule: `${chapter.sections.length} seksjoner · ${chapter.rules.length} regler · ${statusLabel}`,
      count: fileCount,
      unit: fileCount === 1 ? "fil" : "filer",
      share,
      tone,
      tip: {
        title: `Kapittel ${chapter.number}: ${chapter.title}`,
        subtitle: statusLabel,
        rows: [
          { label: "Kildefiler", value: String(fileCount), color: tone },
          { label: "Seksjoner", value: String(chapter.sections.length) },
          { label: "Regler", value: String(chapter.rules.length) },
          {
            label: "SHA-256",
            value: entry ? entry.currentHash.slice(0, 12) : "Ukjent",
          },
        ],
      },
    };
  });

  chapterRows.push({
    id: "level-glossary",
    label: "Global ordliste",
    rule: "Begreper koblet til kapitler i glossary.json",
    count: portal.glossary.entries.length,
    unit: "begreper",
    share: portal.glossary.entries.length > 0 ? 100 : null,
    tone: "primary",
    tip: {
      title: "Ordliste",
      rows: [
        { label: "Begreper", value: String(portal.glossary.entries.length), color: "primary" },
        { label: "Kapitler dekket", value: String(portal.chapters.length) },
      ],
    },
  });

  return chapterRows;
}

/* ── 6. Security decision matrix builder (`matrix`) ── */

export function buildSecurityMatrix(
  portal: DocsPortalPayload,
  caption?: string,
): FigureMatrixProps {
  const { liveCounts } = portal;

  return {
    id: "fig-security-matrix",
    columns: [
      { id: "edge", label: "Vert og nett", sub: "host + tailnet", tone: "primary" },
      { id: "auth", label: "Aktør og rett", sub: "økt / Bearer", tone: "2" },
      { id: "policy", label: "Modus og policy", sub: "lesemodus + modul", tone: "3" },
      { id: "audit", label: "Svar og logg", sub: "headere + ops", tone: "4", side: true },
    ],
    rows: [
      {
        id: "loopback",
        label: "Loopback",
        sub: "127.0.0.1:31337",
        cells: {
          edge: {
            colId: "edge",
            order: 1,
            summary: "Direkte lokal tilkobling passerer host-guard uten ekstern eksponering.",
          },
          auth: {
            colId: "auth",
            order: 2,
            summary: "Aktør utledes som local-principal for lokale hooks og nettleser.",
          },
          policy: {
            colId: "policy",
            order: 3,
            summary: `${liveCounts.enabledModules} aktive moduler og rate-limit håndheves.`,
          },
          audit: {
            colId: "audit",
            order: 4,
            summary: "CSP, nosniff og private, no-store på alle API-svar.",
          },
        },
      },
      {
        id: "tailscale",
        label: "Tailscale Serve",
        sub: "MagicDNS HTTPS",
        cells: {
          edge: {
            colId: "edge",
            order: 1,
            summary: "Krever godkjent Tailscale-User-Login og IP utenfor blokkliste.",
            rules: [
              { id: "ts-login", label: "LIFEOS_PULSE_ALLOWED_LOGINS", meta: "403 ved avvik" },
            ],
          },
          auth: {
            colId: "auth",
            order: 2,
            summary: "Innlogget bruker blir aktør-ID for ønsker, godkjenning og sporbarhet.",
          },
          policy: {
            colId: "policy",
            order: 3,
            summary: "Brukerdata krypteres med AES-256-GCM på disk uten brukertekst i logg.",
          },
          audit: {
            colId: "audit",
            order: 4,
            summary: "403-avvisninger telles som sikkerhetssignaler i ops.sqlite.",
          },
        },
      },
      {
        id: "mcp",
        label: "MCP-klient",
        sub: `POST /mcp (${liveCounts.mcpTools} verktøy)`,
        cells: {
          edge: {
            colId: "edge",
            order: 1,
            summary: "Passerer vert- og tailnet-vakt før JSON-RPC 2.0 tolkning.",
          },
          auth: {
            colId: "auth",
            order: 2,
            summary: "Valgfri timing-safe SHA-256 Bearer-nøkkel og merket via = mcp.",
            rules: [
              { id: "mcp-confirm", label: "Ingen selvgodkjenning", meta: "confirm: true -> kø" },
            ],
          },
          policy: {
            colId: "policy",
            order: 3,
            summary: `Kun aktive moduler og ${liveCounts.operations} operasjoner eksponeres.`,
          },
          audit: {
            colId: "audit",
            order: 4,
            summary: "Ubetrodd tekst siteres som data; maks 65 536 byte per svar.",
          },
        },
      },
      {
        id: "readonly",
        label: "Lesemodus / Observer",
        sub: "Demo Lock + skjermdeling",
        cells: {
          edge: {
            colId: "edge",
            order: 1,
            summary: "Lese-GET og trygg POST /api/search forblir tilgjengelig.",
          },
          auth: {
            colId: "auth",
            order: 2,
            summary: "Observer-scope skjuler sensitive felt og lukker tilgang til ønsker.",
          },
          policy: {
            colId: "policy",
            order: 3,
            summary: "Alle mutasjoner, AI-skriving og PDF-eksport stanses på server.",
            rules: [
              { id: "ro-block", label: "403 read_only_mode", meta: "Unntak: /api/search" },
            ],
          },
          audit: {
            colId: "audit",
            order: 4,
            summary: "Start og slutt for lesemodus logges i driftshendelser.",
          },
        },
      },
    ],
    examples: {
      headers: ["Kall", "Kanal", "Utfall"],
      defaultActiveId: "ex-readonly-block",
      items: [
        {
          id: "ex-loopback-read",
          columns: ["GET /api/docs/portal", "Loopback", "200 OK (no-store)"],
          announcement:
            "Loopback lesekall til dokumentasjonsportalen passerer vertsvakt, kjører mot aktiv docs-modul og svarer 200 OK med private, no-store.",
          cellStates: {
            "loopback:edge": "before",
            "loopback:auth": "before",
            "loopback:policy": "before",
            "loopback:audit": "hit",
            "tailscale:edge": "after",
            "mcp:edge": "after",
            "readonly:edge": "after",
          },
        },
        {
          id: "ex-tailscale-wish",
          columns: ["POST /api/wishes", "Tailscale Serve", "201 Kryptert"],
          announcement:
            "Endringsønske over Tailscale valideres mot tillatt login, krypteres med AES-256-GCM på disk og logges uten brukertekst.",
          cellStates: {
            "tailscale:edge": "before",
            "tailscale:auth": "before",
            "tailscale:policy": "hit",
            "tailscale:audit": "before",
          },
          ruleStates: {
            "ts-login": "hit",
          },
        },
        {
          id: "ex-mcp-confirm",
          columns: ["tools/call (write)", "MCP-klient", "Venter i /approvals"],
          announcement:
            "Skrivende MCP-verktøy med confirm: true oppretter en ventende godkjenning som bare en interaktiv nettleserøkt kan bekrefte.",
          cellStates: {
            "mcp:edge": "before",
            "mcp:auth": "hit",
            "mcp:policy": "before",
            "mcp:audit": "before",
          },
          ruleStates: {
            "mcp-confirm": "hit",
          },
        },
        {
          id: "ex-readonly-block",
          columns: ["POST /api/docs/request-update", "Lesemodus", "403 Blokkert"],
          announcement:
            "Muterende kall i aktiv lesemodus avvises deterministisk av serveren med 403 read_only_mode.",
          cellStates: {
            "readonly:edge": "before",
            "readonly:auth": "before",
            "readonly:policy": "hit",
            "readonly:audit": "after",
          },
          ruleStates: {
            "ro-block": "hit",
          },
        },
      ],
    },
    notes: [
      {
        term: "Fail-closed",
        text: "Ukjente verter, uautoriserte tailnet-brukere og uklassifiserte ruter avvises eller skjules som standard.",
      },
      {
        term: "Unntaksliste i lesemodus",
        text: "Bare skrivefrie POST-endepunkter som POST /api/search tillates når lesemodus er aktivert.",
      },
    ],
    caption:
      caption ??
      "Beslutningsmatrise for hvordan Loopback, Tailscale, MCP og lesemodus behandler forespørsler. Klikk et eksempel for å spore stien.",
    ariaLabel: "Sikkerhets- og beslutningsmatrise for forespørselsflyt i LifeOS",
  };
}

/* ── 7. Wish & automation lifecycle track builder (`track`) ── */

export function buildWishLifecycleTrack(
  portal: DocsPortalPayload,
  caption?: string,
): FigureTrackProps {
  const openWish = portal.updateStatus.openWish;
  const historyCount = portal.updateStatus.history.length;

  return {
    id: "fig-wish-lifecycle",
    groups: [
      { id: "intake", label: "Innsending og vern", from: 0, to: 1 },
      { id: "execution", label: "Godkjenning og kjøring", from: 2, to: 3 },
      { id: "delivery", label: "Levering og stilletid", from: 4, to: 5, quiet: true },
    ],
    steps: [
      {
        id: "wish-create",
        label: "Registrer ønske",
        code: "POST /api/wishes",
        action: "Krypteres med AES-256-GCM",
        kind: "acting",
        tip: {
          title: "Registrering",
          rows: [
            { label: "Lagring", value: "wishes.sqlite (WAL)" },
            { label: "Tittel/beskrivelse", value: "Kryptert på disk" },
          ],
        },
      },
      {
        id: "wish-validate",
        label: "Vedleggskontroll",
        code: "attachment-validator",
        action: "Magiske bytes + SHA-256",
        kind: "check",
        tip: {
          title: "Magisk-byte validering",
          rows: [
            { label: "Avviser", value: "HTML, SVG, EXE, eldre .doc/.xls" },
            { label: "Duplikat", value: "SHA-256 sperre" },
          ],
        },
      },
      {
        id: "wish-approve",
        label: "Vurder og godkjenn",
        code: "needs_answer / approve",
        action: "Interaktiv økt kreves",
        kind: "check",
      },
      {
        id: "wish-claim",
        label: "Atomisk claim",
        code: "POST /api/wishes/claim",
        action: "Sitert agentbrief",
        kind: "acting",
      },
      {
        id: "wish-report",
        label: "Rapporter resultat",
        code: "commit-SHA / PR",
        action: "Verifisert avslutning",
        kind: "acting",
      },
      {
        id: "wish-notify",
        label: "Varsel og historikk",
        code: "bell + quiet-hours",
        action: "Uten brukertekst",
        kind: "passive",
      },
    ],
    joins: [
      {
        from: 2,
        to: 0,
        label: "Melder-redigering flytter ønsket tilbake til ny og nullstiller agentgodkjenning",
      },
      {
        from: 3,
        to: 5,
        label: "Avslått eller trukket tilbake lukker oppgaven uten dobbel e-post",
      },
    ],
    asides: [
      {
        from: 0,
        to: 2,
        title: "Sikkerhetsregler",
        body: "Alle vedlegg kontrolleres mot magiske bytes og kvoter i transaksjon.",
        outcomes: [
          { label: "Kryptering", value: "AES-256-GCM", tone: "good" },
          { label: "Filgrense", value: "10 MB / fil", tone: "muted" },
          { label: "Revisjonslogg", value: "0 brukertekst", tone: "good" },
        ],
      },
      {
        from: 3,
        to: 5,
        title: "Dokumentasjonsoppdatering",
        body: "Dokumentasjonsønsker varsler bare i bjellen og sender aldri e-post.",
        outcomes: [
          {
            label: "Åpen dok-oppgave",
            value: openWish ? openWish.publicId : "Ingen",
            tone: openWish ? "good" : "muted",
          },
          {
            label: "Tidligere kjøringer",
            value: String(historyCount),
            tone: "muted",
          },
          {
            label: "Stilletidskø",
            value: "21:00 til 06:00",
            tone: "muted",
          },
        ],
      },
    ],
    planned: [
      {
        from: 0,
        to: 5,
        label: "Føderert arbeidsliste synkroniserer ferdigstatus hvert 5. minutt",
      },
    ],
    caption:
      caption ??
      "Livssyklusspor for et endringsønske fra innsending og vedleggskontroll til godkjenning, kjøring og varsling.",
    ariaLabel: "Livssyklusspor for endringsønsker og varsler i LifeOS",
  };
}

/* ── Unified DocsFigure renderer (`F-106`) ── */

export interface DocsFigureProps {
  figure: PortalFigureSpec;
  portal: DocsPortalPayload;
  density?: "screen" | "print";
  nowMinute?: number | null;
  className?: string;
}

export function DocsFigure({
  figure,
  portal,
  density = "screen",
  nowMinute = null,
  className,
}: DocsFigureProps) {
  switch (figure.kind) {
    case "flow": {
      const flowProps = buildSystemArchitectureFlow(portal, figure.caption);
      return <FigureFlow {...flowProps} id={`fig-${figure.id}`} className={className} />;
    }

    case "day": {
      const rows = buildDayScheduleRows(portal);
      if (density === "print" && rows.length > 44) {
        const sheets = splitDaySheets(rows, 44);
        return (
          <div className={className}>
            {sheets.map((sheetRows, idx) => (
              <div key={idx} className={idx > 0 ? "print-sheet print-wide" : undefined}>
                <FigureDaySchedule
                  id={idx === 0 ? `fig-${figure.id}` : `fig-${figure.id}-part-${idx + 1}`}
                  rows={sheetRows}
                  windows={[...DAY_SCHEDULE_WINDOWS]}
                  nowMinute={null}
                  density="print"
                  caption={
                    sheets.length > 1
                      ? `${figure.caption} (del ${idx + 1} av ${sheets.length})`
                      : figure.caption
                  }
                  ariaLabel={`24-timers døgnplan for planlagte jobber, del ${idx + 1} av ${sheets.length}`}
                />
              </div>
            ))}
          </div>
        );
      }
      return (
        <FigureDaySchedule
          id={`fig-${figure.id}`}
          rows={rows}
          windows={[...DAY_SCHEDULE_WINDOWS]}
          nowMinute={density === "print" ? null : nowMinute}
          density={density}
          caption={figure.caption}
          ariaLabel="24-timers døgnplan for planlagte jobber i LifeOS"
          className={className}
        />
      );
    }

    case "steps": {
      const steps = buildUpdateProgressSteps(portal);
      return (
        <FigureSteps
          id={`fig-${figure.id}`}
          steps={steps}
          caption={figure.caption}
          ariaLabel="Firestegs oppdaterings- og verifiseringsflyt for dokumentasjonsportalen"
          className={className}
        />
      );
    }

    case "bars": {
      const items = buildDomainDistributionBars(portal);
      return (
        <FigureBars
          id={`fig-${figure.id}`}
          items={items}
          unit="stk"
          tone="1"
          caption={figure.caption}
          ariaLabel="Fordeling av aktive sider, moduler, operasjoner og verktøy i LifeOS"
          className={className}
        />
      );
    }

    case "levels": {
      const rows = buildCoverageLevels(portal);
      return (
        <FigureLevels
          id={`fig-${figure.id}`}
          rows={rows}
          caption={figure.caption}
          ariaLabel="Dekning og SHA-256 ferskhet per dokumentasjonskapittel"
          className={className}
        />
      );
    }

    case "matrix": {
      const matrixProps = buildSecurityMatrix(portal, figure.caption);
      return <FigureMatrix {...matrixProps} id={`fig-${figure.id}`} className={className} />;
    }

    case "track": {
      const trackProps = buildWishLifecycleTrack(portal, figure.caption);
      return <FigureTrack {...trackProps} id={`fig-${figure.id}`} className={className} />;
    }
  }
}

export default DocsFigure;
