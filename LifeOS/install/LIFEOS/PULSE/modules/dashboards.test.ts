import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_CARDS_PER_PAGE,
  MAX_DASHBOARD_PAGES,
  MAX_OPERATIONS_PER_TX,
  type DashboardOperation,
} from "../lib/dashboard-editor";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  DASHBOARD_TEMPLATES,
  getDashboardsMcpTools,
  getDashboardsOperations,
  handleRequest,
  resetDashboardsModuleForTest,
  type DashboardsModuleOptions,
} from "./dashboards";

let stateDir = "";
let providerCalls = 0;

function makeOpts(extra?: Partial<DashboardsModuleOptions>): DashboardsModuleOptions {
  return {
    stateDir,
    sourceProviders: {
      "pulse.health": () => {
        providerCalls++;
        return {
          ok: true,
          available: true,
          metrics: { status: "healthy", uptimeSec: 4200 },
          rows: [{ label: "Pulse", status: "healthy", value: 1 }],
        };
      },
      "pulse.usage": () => {
        providerCalls++;
        return {
          ok: true,
          available: true,
          metrics: { maxPct: 37 },
          rows: [
            { label: "5h window", value: 24 },
            { label: "7d window", value: 37 },
          ],
        };
      },
      "pulse.work": () => {
        providerCalls++;
        return {
          ok: true,
          available: true,
          metrics: { items: 2 },
          rows: [
            { label: "Alpha", value: 4 },
            { label: "Beta", value: 7 },
          ],
        };
      },
    },
    ...extra,
  };
}

async function reqJson(
  method: string,
  path: string,
  body?: unknown,
  opts?: Partial<DashboardsModuleOptions>,
): Promise<{ status: number; data: Record<string, unknown>; headers: Headers }> {
  const req = new Request(`http://127.0.0.1:31337${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleRequest(req, new URL(req.url).pathname, makeOpts(opts));
  if (!res) throw new Error(`No response for ${method} ${path}`);
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data, headers: res.headers };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "lifeos-dashboards-test-"));
  providerCalls = 0;
  resetReadOnlyForTest();
  resetDashboardsModuleForTest();
});

afterEach(() => {
  resetReadOnlyForTest();
  resetDashboardsModuleForTest();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
});

describe("Dashboards Module (F-113 – F-117, F-119)", () => {
  test("lists 5 clean LifeOS templates and serves dashboard signatures with 0 live queries", async () => {
    const tplRes = await reqJson("GET", "/api/dashboards/templates");
    expect(tplRes.status).toBe(200);
    const templates = tplRes.data.templates as Array<{ id: string; signature: { cardCount: number } }>;
    expect(templates.map((t) => t.id)).toEqual([
      "daily-pulse",
      "ai-usage",
      "work-projects",
      "system-security",
      "blank",
    ]);
    expect(DASHBOARD_TEMPLATES.length).toBe(5);

    const created = await reqJson("POST", "/api/dashboards", {
      templateId: "daily-pulse",
      title: "Morgenpuls",
    });
    expect(created.status).toBe(201);

    providerCalls = 0;
    const listed = await reqJson("GET", "/api/dashboards");
    expect(listed.status).toBe(200);
    // Zero live queries when listing dashboards!
    expect(providerCalls).toBe(0);
    const dashboards = listed.data.dashboards as Array<{
      id: string;
      title: string;
      signature: { pageCount: number; cardCount: number; cards: unknown[] };
    }>;
    expect(dashboards.length).toBe(1);
    expect(dashboards[0]!.title).toBe("Morgenpuls");
    expect(dashboards[0]!.signature.pageCount).toBe(1);
    expect(dashboards[0]!.signature.cardCount).toBe(5);
  });

  test("rejects disallowed data sources and hardcoded static metric blobs on live sources", async () => {
    const badSource = await reqJson("POST", "/api/dashboards", {
      spec: {
        title: "Invalid source",
        layout: "grid",
        filters: { period: "7d" },
        pages: [
          {
            id: "p1",
            title: "Main",
            cards: [
              {
                id: "c1",
                title: "Bad",
                kind: "stat",
                source: { type: "external.sql" },
              },
            ],
          },
        ],
      },
    });
    expect(badSource.status).toBe(400);
    expect(badSource.data.code).toBe("disallowed_source");

    const hardcoded = await reqJson("POST", "/api/dashboards", {
      spec: {
        title: "Hardcoded",
        layout: "grid",
        filters: { period: "7d" },
        pages: [
          {
            id: "p1",
            title: "Main",
            cards: [
              {
                id: "c1",
                title: "Fake",
                kind: "stat",
                source: { type: "pulse.health", metrics: { score: 999 } },
              },
            ],
          },
        ],
      },
    });
    expect(hardcoded.status).toBe(400);
    expect(hardcoded.data.code).toBe("hardcoded_data_forbidden");
  });

  test("applies atomic operations (all op types), enforces max 24 ops / 6 pages / 12 cards, and rolls back on partial failure", async () => {
    const created = await reqJson("POST", "/api/dashboards", { templateId: "blank", title: "Base" });
    const dashId = (created.data.dashboard as { id: string }).id;

    // Apply multi-op transaction covering page/card/title/layout/filters
    const batch: DashboardOperation[] = [
      { op: "set_title", title: "Driftsoversikt", description: "Samlet bilde" },
      { op: "set_layout", layout: "story" },
      { op: "set_filters", filters: { period: "90d" } },
      { op: "rename_page", pageId: "page-1", title: "Hovedside" },
      { op: "add_page", pageId: "page-2", title: "Detaljer" },
      {
        op: "add_card",
        pageId: "page-1",
        card: {
          id: "card-health",
          title: "Pulse helse",
          kind: "stat",
          span: 6,
          source: { type: "pulse.health" },
        },
      },
      {
        op: "update_card",
        cardId: "card-health",
        patch: { title: "Pulse helse (live)", span: 4 },
      },
      { op: "move_card", cardId: "card-health", toPageId: "page-2", toIndex: 0 },
    ];

    const res = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: batch,
      author: "user",
    });
    expect(res.status).toBe(200);
    const dash = res.data.dashboard as {
      title: string;
      layout: string;
      version: number;
      spec: { pages: Array<{ id: string; title: string; cards: Array<{ id: string; title: string }> }> };
    };
    expect(dash.title).toBe("Driftsoversikt");
    expect(dash.layout).toBe("story");
    expect(dash.version).toBe(2);
    expect(dash.spec.pages.length).toBe(2);
    expect(dash.spec.pages[0]!.cards.length).toBe(0);
    expect(dash.spec.pages[1]!.cards[0]!.id).toBe("card-health");
    expect(dash.spec.pages[1]!.cards[0]!.title).toBe("Pulse helse (live)");

    // Reject > 24 operations in one transaction
    const tooManyOps: DashboardOperation[] = Array.from({ length: MAX_OPERATIONS_PER_TX + 1 }, (_, i) => ({
      op: "set_title",
      title: `Title ${i}`,
    }));
    const tooManyRes = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: tooManyOps,
    });
    expect(tooManyRes.status).toBe(400);
    expect(tooManyRes.data.code).toBe("too_many_operations");

    // Partial failure in batch rolls back completely
    const failingBatch: DashboardOperation[] = [
      { op: "set_title", title: "Should Not Persist" },
      { op: "remove_card", cardId: "non-existent-card" },
    ];
    const failRes = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: failingBatch,
    });
    expect(failRes.status).toBe(404);
    const afterFail = await reqJson("GET", `/api/dashboards/${dashId}`);
    expect((afterFail.data.dashboard as { title: string }).title).toBe("Driftsoversikt");

    // Enforce max 6 pages
    const addFourMore: DashboardOperation[] = [
      { op: "add_page", pageId: "p3", title: "P3" },
      { op: "add_page", pageId: "p4", title: "P4" },
      { op: "add_page", pageId: "p5", title: "P5" },
      { op: "add_page", pageId: "p6", title: "P6" },
    ];
    const sixPages = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: addFourMore,
    });
    expect(sixPages.status).toBe(200);
    expect((sixPages.data.dashboard as { spec: { pages: unknown[] } }).spec.pages.length).toBe(
      MAX_DASHBOARD_PAGES,
    );

    const seventhPage = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: [{ op: "add_page", pageId: "p7", title: "P7" }],
    });
    expect(seventhPage.status).toBe(400);
    expect(seventhPage.data.code).toBe("max_pages_exceeded");

    // Enforce max 12 cards on page-1
    const twelveCards: DashboardOperation[] = Array.from({ length: MAX_CARDS_PER_PAGE }, (_, idx) => ({
      op: "add_card",
      pageId: "page-1",
      card: {
        id: `c-${idx + 1}`,
        title: `Card ${idx + 1}`,
        kind: "stat",
        source: { type: "pulse.health" },
      },
    }));
    const added12 = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: twelveCards,
    });
    expect(added12.status).toBe(200);

    const thirteenthCard = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: [
        {
          op: "add_card",
          pageId: "page-1",
          card: { id: "c-13", title: "Overflow", kind: "stat", source: { type: "pulse.health" } },
        },
      ],
    });
    expect(thirteenthCard.status).toBe(400);
    expect(thirteenthCard.data.code).toBe("max_cards_exceeded");
  });

  test("supports draft pinning, publish, verification stamp, version history & restore", async () => {
    const created = await reqJson("POST", "/api/dashboards", { templateId: "blank", title: "Versjonert" });
    const dashId = (created.data.dashboard as { id: string }).id;

    // Verify v1
    const verified = await reqJson("POST", `/api/dashboards/${dashId}/verify`, { verified: true });
    expect(verified.status).toBe(200);
    expect((verified.data.dashboard as { verifiedAt: string | null }).verifiedAt).toBeTruthy();

    // Write draft (published spec must remain unchanged!)
    const draftRes = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      asDraft: true,
      author: "ai",
      operations: [{ op: "set_title", title: "Utkast-tittel" }],
    });
    expect(draftRes.status).toBe(200);
    const afterDraft = draftRes.data.dashboard as {
      title: string;
      hasDraft: boolean;
      spec: { title: string };
      draftSpec: { title: string } | null;
    };
    expect(afterDraft.hasDraft).toBe(true);
    expect(afterDraft.spec.title).toBe("Versjonert");
    expect(afterDraft.draftSpec?.title).toBe("Utkast-tittel");

    // Publish draft
    const pub = await reqJson("POST", `/api/dashboards/${dashId}/publish`);
    expect(pub.status).toBe(200);
    expect(pub.data.promotedDraft).toBe(true);
    const afterPub = pub.data.dashboard as {
      title: string;
      hasDraft: boolean;
      verifiedAt: string | null;
      version: number;
    };
    expect(afterPub.title).toBe("Utkast-tittel");
    expect(afterPub.hasDraft).toBe(false);
    // Publishing new content invalidates prior verification stamp
    expect(afterPub.verifiedAt).toBeNull();

    // Check versions and restore version 1
    const vers = await reqJson("GET", `/api/dashboards/${dashId}/versions`);
    expect(vers.status).toBe(200);
    const verList = vers.data.versions as Array<{ version: number; author: string }>;
    expect(verList.length).toBeGreaterThanOrEqual(3);

    const restored = await reqJson("POST", `/api/dashboards/${dashId}/versions/1/restore`);
    expect(restored.status).toBe(200);
    expect(restored.data.restoredFromVersion).toBe(1);
    const restoredDash = restored.data.dashboard as { title: string; version: number };
    expect(restoredDash.title).toBe("Versjonert");
    expect(restoredDash.version).toBe(afterPub.version + 1);
  });

  test("supports duplication, per-card history, source dry-run testing, live query, and JSON template export/import", async () => {
    const created = await reqJson("POST", "/api/dashboards", { templateId: "ai-usage" });
    const dashId = (created.data.dashboard as { id: string }).id;

    // Update & move a card to generate rich card-level history
    await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      operations: [
        { op: "update_card", cardId: "au-limits", patch: { title: "Vinduer oppdatert", span: 8 } },
        { op: "set_filters", filters: { period: "custom", crossFilters: { secretFilter: "private-tag" } } },
        {
          op: "add_card",
          pageId: "usage",
          card: {
            id: "priv-note",
            title: "Privat notat",
            kind: "markdown",
            sensitive: true,
            source: { type: "markdown.note", content: "Sensitivt personlig notat" },
          },
        },
      ],
    });

    // Per-card history (F-116)
    const hist = await reqJson("GET", `/api/dashboards/${dashId}/cards/au-limits/history`);
    expect(hist.status).toBe(200);
    const entries = hist.data.history as Array<{ opType: string; before: { title: string } | null; after: { title: string } | null }>;
    expect(entries.length).toBe(2); // update_card + initial create_card
    expect(entries[0]!.opType).toBe("update_card");
    expect(entries[0]!.before?.title).toBe("Gjeldende bruksvinduer");
    expect(entries[0]!.after?.title).toBe("Vinduer oppdatert");

    // Duplicate (F-116)
    const dup = await reqJson("POST", `/api/dashboards/${dashId}/duplicate`, {
      title: "AI-bruk eksperiment",
    });
    expect(dup.status).toBe(201);
    const dupDash = dup.data.dashboard as { id: string; title: string; version: number };
    expect(dupDash.id).not.toBe(dashId);
    expect(dupDash.title).toBe("AI-bruk eksperiment");
    expect(dupDash.version).toBe(1);

    // Dry-run source test (F-116)
    const testOk = await reqJson("POST", `/api/dashboards/${dashId}/sources/test`, {
      source: { type: "pulse.usage", query: { view: "windows" } },
    });
    expect(testOk.status).toBe(200);
    const testResult = testOk.data.test as { ok: boolean; rowCount: number; columns: string[]; metrics: { maxPct: number } };
    expect(testResult.ok).toBe(true);
    expect(testResult.rowCount).toBe(2);
    expect(testResult.columns).toContain("label");
    expect(testResult.metrics.maxPct).toBe(37);

    const testBad = await reqJson("POST", `/api/dashboards/${dashId}/sources/test`, {
      source: { type: "unknown.source" },
    });
    expect(testBad.status).toBe(400);

    // Live query execution
    const queried = await reqJson("POST", `/api/dashboards/${dashId}/query`, {});
    expect(queried.status).toBe(200);
    const cardsData = queried.data.cards as Record<string, { ok: boolean; metrics?: { maxPct?: number } }>;
    expect(cardsData["au-limits"]?.ok).toBe(true);
    expect(cardsData["au-limits"]?.metrics?.maxPct).toBe(37);

    // Export JSON template without personal data (strips crossFilters and sensitive markdown content)
    const exp = await reqJson("GET", `/api/dashboards/${dashId}/export`);
    expect(exp.status).toBe(200);
    const exportedTpl = exp.data.template as {
      format: string;
      spec: {
        filters: { period?: string; crossFilters?: unknown };
        pages: Array<{ cards: Array<{ id: string; source: { content?: string } }> }>;
      };
    };
    expect(exportedTpl.format).toBe("lifeos-dashboard-template-v1");
    expect(exportedTpl.spec.filters.crossFilters).toBeUndefined();
    expect(exportedTpl.spec.filters.period).toBe("30d");
    const sensitiveCard = exportedTpl.spec.pages[0]!.cards.find((c) => c.id === "priv-note");
    expect(sensitiveCard?.source.content).toBe("");

    // Re-import exported template cleanly
    const imp = await reqJson("POST", "/api/dashboards", {
      importJson: exportedTpl,
      title: "Importert kopi",
    });
    expect(imp.status).toBe(201);
    expect((imp.data.dashboard as { title: string }).title).toBe("Importert kopi");
  });

  test("records render telemetry reports (14d pruning), exposes check_dashboard MCP tool, and enforces read-only mode", async () => {
    let fakeNow = Date.parse("2026-12-01T10:00:00.000Z");
    const created = await reqJson("POST", "/api/dashboards", { templateId: "daily-pulse" }, { nowFn: () => fakeNow });
    const dashId = (created.data.dashboard as { id: string }).id;

    // Submit old report (will be pruned after > 14 days)
    const oldRep = await reqJson(
      "POST",
      `/api/dashboards/${dashId}/reports`,
      { issues: [{ cardId: "dp-health", kind: "nan", message: "NaN in metric" }] },
      { nowFn: () => fakeNow },
    );
    expect(oldRep.status).toBe(201);
    expect((oldRep.data.report as { status: string }).status).toBe("issues");

    // Advance 16 days and submit a clean report -> old report pruned
    fakeNow += 16 * 86_400_000;
    const cleanRep = await reqJson(
      "POST",
      `/api/dashboards/${dashId}/reports`,
      { issues: [{ cardId: "dp-health", kind: "drawn" }] },
      { nowFn: () => fakeNow },
    );
    expect(cleanRep.status).toBe(201);
    expect((cleanRep.data.report as { status: string }).status).toBe("ok");

    const reportsList = await reqJson("GET", `/api/dashboards/${dashId}/reports`, undefined, { nowFn: () => fakeNow });
    expect((reportsList.data.reports as unknown[]).length).toBe(1);

    // Inline rename + starred toggle
    const patched = await reqJson("PATCH", `/api/dashboards/${dashId}`, {
      title: "Stjernemerket puls",
      starred: true,
    });
    expect(patched.status).toBe(200);
    expect((patched.data.dashboard as { starred: boolean; title: string }).starred).toBe(true);
    expect((patched.data.dashboard as { title: string }).title).toBe("Stjernemerket puls");

    // MCP tools & operation catalog
    const tools = getDashboardsMcpTools(makeOpts({ nowFn: () => fakeNow }));
    expect(tools.map((t) => t.name)).toEqual([
      "dashboards_list",
      "dashboards_get",
      "dashboards_apply_ops",
      "check_dashboard",
    ]);
    const checkTool = tools.find((t) => t.name === "check_dashboard")!;
    const checkRes = await checkTool.handler({ id: dashId }, { actor: "mcp", interactive: false, via: "mcp" });
    expect(checkRes.isError).toBeUndefined();
    expect((checkRes.structuredContent as { ok: boolean }).ok).toBe(true);

    const ops = getDashboardsOperations(makeOpts());
    expect(ops.find((o) => o.id === "dashboards.publish")?.confirm).toBe(true);

    // Read-only mode blocks mutating calls and template export, but allows querying published dashboards
    const roRes = await reqJson(
      "POST",
      `/api/dashboards/${dashId}/operations`,
      { operations: [{ op: "set_title", title: "Blocked" }] },
      { readOnlyFn: () => true },
    );
    expect(roRes.status).toBe(403);
    expect(roRes.data.code).toBe("read_only_mode");

    const roExport = await reqJson("GET", `/api/dashboards/${dashId}/export`, undefined, {
      readOnlyFn: () => true,
    });
    expect(roExport.status).toBe(403);
    expect(roExport.data.code).toBe("read_only_mode");

    // Create a draft with an extra card, then verify read-only query serves published spec (ignoring useDraft)
    const firstPageId = (
      created.data.dashboard as { spec: { pages: Array<{ id: string }> } }
    ).spec.pages[0]!.id;
    const draftOp = await reqJson("POST", `/api/dashboards/${dashId}/operations`, {
      asDraft: true,
      operations: [
        {
          op: "add_card",
          pageId: firstPageId,
          card: {
            id: "draft-only-card",
            title: "Draft only",
            kind: "stat",
            span: 4,
            source: { type: "pulse.work" },
          },
        },
      ],
    });
    expect(draftOp.status).toBe(200);

    // Server-enforced read-only mode blocks GET/HEAD export and allows POST query on published spec
    enableReadOnly(15, "tester");
    const roGlobalExport = await reqJson("GET", `/api/dashboards/${dashId}/export`);
    expect(roGlobalExport.status).toBe(403);
    expect(roGlobalExport.data.code).toBe("read_only_mode");

    const roQuery = await reqJson("POST", `/api/dashboards/${dashId}/query`, { useDraft: true });
    expect(roQuery.status).toBe(200);
    expect(roQuery.data.useDraft).toBe(false);
    const roCards = roQuery.data.cards as Record<string, unknown>;
    expect(roCards["draft-only-card"]).toBeUndefined();
    resetReadOnlyForTest();

    // Observer-header (X-LifeOS-Observer: 1) also blocks GET/HEAD /export with 403 read_only_mode
    const obsExportRes = await handleRequest(
      new Request(`http://127.0.0.1:31337/api/dashboards/${dashId}/export`, {
        method: "GET",
        headers: { "x-lifeos-observer": "1" },
      }),
      `/api/dashboards/${dashId}/export`,
      makeOpts(),
    );
    expect(obsExportRes?.status).toBe(403);
    expect(((await obsExportRes!.json()) as { code: string }).code).toBe("read_only_mode");

    const obsHeadExportRes = await handleRequest(
      new Request(`http://127.0.0.1:31337/api/dashboards/${dashId}/export`, {
        method: "HEAD",
        headers: { "x-lifeos-observer": "1" },
      }),
      `/api/dashboards/${dashId}/export`,
      makeOpts(),
    );
    expect(obsHeadExportRes?.status).toBe(403);
  });

  test("queries local wishes.sqlite aggregates only (never decrypted text) and cascades delete cleanly", async () => {
    const wishesDb = new Database(join(stateDir, "wishes.sqlite"));
    wishesDb.exec(`
      CREATE TABLE wishes (id INTEGER PRIMARY KEY, status TEXT NOT NULL, title_enc TEXT NOT NULL);
      INSERT INTO wishes (status, title_enc) VALUES ('new', 'v1:secret-encrypted-blob-1');
      INSERT INTO wishes (status, title_enc) VALUES ('in_progress', 'v1:secret-encrypted-blob-2');
      INSERT INTO wishes (status, title_enc) VALUES ('done', 'v1:secret-encrypted-blob-3');
    `);
    wishesDb.close();

    const created = await reqJson("POST", "/api/dashboards", { templateId: "daily-pulse" });
    const dashId = (created.data.dashboard as { id: string }).id;

    // Use real local fallback for pulse.wishes (no mock provider for wishes)
    const tested = await reqJson("POST", `/api/dashboards/${dashId}/sources/test`, {
      source: { type: "pulse.wishes" },
    });
    expect(tested.status).toBe(200);
    const bodyText = JSON.stringify(tested.data);
    expect(bodyText).not.toContain("secret-encrypted-blob");
    const testResult = tested.data.test as { ok: boolean; metrics: { openCount: number; totalCount: number } };
    expect(testResult.ok).toBe(true);
    expect(testResult.metrics.openCount).toBe(2);
    expect(testResult.metrics.totalCount).toBe(3);

    // Delete dashboard cleans up cleanly
    const del = await reqJson("DELETE", `/api/dashboards/${dashId}`);
    expect(del.status).toBe(200);
    const missing = await reqJson("GET", `/api/dashboards/${dashId}`);
    expect(missing.status).toBe(404);
  });
});
