import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearNotificationSinksForTest,
  registerNotificationSink,
  type NotificationEmitInput,
} from "../lib/ops-events";
import { getApproval, resetApprovalsModuleForTest } from "./approvals";
import {
  AUTO_PAUSE_FAILURE_THRESHOLD,
  MAX_ACTIVE_AUTOMATIONS,
  computeNextRunAt,
  getAutomationsMcpTools,
  handleRequest,
  resetAutomationsModuleForTest,
  runAutomationsTick,
  type AutomationsModuleOptions,
} from "./automations";
import {
  createDashboard,
  getDashboard,
  resetDashboardsModuleForTest,
} from "./dashboards";

let stateDir = "";
let dailyDirRoot = "";
let emittedNotifications: NotificationEmitInput[] = [];

function makeOpts(extra?: Partial<AutomationsModuleOptions>): AutomationsModuleOptions {
  return {
    stateDir,
    allowedDailyFileRoot: dailyDirRoot,
    ...extra,
  };
}

async function reqJson(
  method: string,
  path: string,
  body?: unknown,
  opts?: Partial<AutomationsModuleOptions>,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const req = new Request(`http://127.0.0.1:31337${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleRequest(req, new URL(req.url).pathname, makeOpts(opts));
  if (!res) throw new Error(`No response for ${method} ${path}`);
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "lifeos-automations-test-"));
  dailyDirRoot = mkdtempSync(join(tmpdir(), "lifeos-daily-files-test-"));
  emittedNotifications = [];
  clearNotificationSinksForTest();
  registerNotificationSink((n) => {
    emittedNotifications.push(n);
  });
  resetAutomationsModuleForTest();
  resetDashboardsModuleForTest();
  resetApprovalsModuleForTest();
});

afterEach(() => {
  clearNotificationSinksForTest();
  resetAutomationsModuleForTest();
  resetDashboardsModuleForTest();
  resetApprovalsModuleForTest();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
  if (dailyDirRoot) rmSync(dailyDirRoot, { recursive: true, force: true });
});

describe("Automations Module (F-120 – F-122)", () => {
  test("computes timezone-aware schedules and evaluates condition triggers (source_updated, metric_threshold, new_daily_file)", async () => {
    const baseMs = Date.parse("2026-12-16T07:30:00.000Z");
    const nextDaily = computeNextRunAt("daily", { hour: 9, minute: 0, timezone: "Europe/Oslo" }, baseMs);
    expect(nextDaily).toBe("2026-12-16T08:00:00.000Z");

    const nextInterval = computeNextRunAt("interval", { intervalMinutes: 30 }, baseMs);
    expect(nextInterval).toBe("2026-12-16T08:00:00.000Z");

    // 1. metric_threshold condition trigger
    const threshCreate = await reqJson("POST", "/api/automations", {
      name: "Varsle høy AI-bruk",
      triggerType: "metric_threshold",
      schedule: { source: "pulse.usage", metricPath: "maxPct", operator: "gte", threshold: 80 },
      actionType: "notify",
      actionConfig: { title: "Bruk over 80%" },
      deliveryMode: "auto_notify",
    });
    expect(threshCreate.status).toBe(201);
    const threshId = (threshCreate.data.automation as { id: string }).id;

    // Below threshold -> does not trigger
    const tickLow = await runAutomationsTick(
      makeOpts({
        nowFn: () => baseMs,
        dashboardsOpts: {
          stateDir,
          sourceProviders: {
            "pulse.usage": () => ({ ok: true, available: true, metrics: { maxPct: 50 } }),
          },
        },
      }),
    );
    expect(tickLow.triggered).toEqual([]);

    // Above threshold -> triggers and emits bell notification
    const tickHigh = await runAutomationsTick(
      makeOpts({
        nowFn: () => baseMs,
        dashboardsOpts: {
          stateDir,
          sourceProviders: {
            "pulse.usage": () => ({ ok: true, available: true, metrics: { maxPct: 86 } }),
          },
        },
      }),
    );
    expect(tickHigh.triggered).toContain(threshId);
    expect(emittedNotifications.some((n) => n.category === "system_notice")).toBe(true);

    // 2. new_daily_file condition trigger (and path traversal rejection)
    const badDir = await reqJson("POST", "/api/automations", {
      name: "Traversal",
      triggerType: "new_daily_file",
      schedule: { directory: "../../etc" },
      actionType: "custom_check",
      actionConfig: {},
    });
    expect(badDir.status).toBe(400);
    expect(badDir.data.code).toBe("invalid_directory");

    const logsDir = join(dailyDirRoot, "journal");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "2026-12-16.md"), "# Daily log\n");

    const fileAuto = await reqJson("POST", "/api/automations", {
      name: "Ny daglig fil",
      triggerType: "new_daily_file",
      schedule: { directory: "journal", pattern: ".md" },
      actionType: "custom_check",
      actionConfig: {},
    });
    expect(fileAuto.status).toBe(201);
    const fileAutoId = (fileAuto.data.automation as { id: string }).id;

    const tickFile1 = await runAutomationsTick(makeOpts({ nowFn: () => baseMs }));
    expect(tickFile1.triggered).toContain(fileAutoId);
    // Second tick without newer file does not re-trigger
    const tickFile2 = await runAutomationsTick(makeOpts({ nowFn: () => baseMs + 60_000 }));
    expect(tickFile2.triggered).not.toContain(fileAutoId);
  });

  test("enforces max 10 active automations on create and enable", async () => {
    for (let i = 1; i <= MAX_ACTIVE_AUTOMATIONS; i++) {
      const res = await reqJson("POST", "/api/automations", {
        name: `Auto ${i}`,
        triggerType: "daily",
        schedule: { hour: 8, minute: 0, timezone: "UTC" },
        actionType: "custom_check",
        actionConfig: {},
      });
      expect(res.status).toBe(201);
    }

    // 11th enabled automation is rejected with 409
    const eleventh = await reqJson("POST", "/api/automations", {
      name: "Auto 11",
      triggerType: "daily",
      schedule: { hour: 9, minute: 0, timezone: "UTC" },
      actionType: "custom_check",
      actionConfig: {},
      enabled: true,
    });
    expect(eleventh.status).toBe(409);
    expect(eleventh.data.code).toBe("max_active_automations");

    // 11th disabled automation is allowed, but enabling it hits 409
    const disabled11 = await reqJson("POST", "/api/automations", {
      name: "Auto 11 disabled",
      triggerType: "daily",
      schedule: { hour: 9, minute: 0, timezone: "UTC" },
      actionType: "custom_check",
      actionConfig: {},
      enabled: false,
    });
    expect(disabled11.status).toBe(201);
    const id11 = (disabled11.data.automation as { id: string }).id;

    const tryEnable = await reqJson("PATCH", `/api/automations/${id11}`, { enabled: true });
    expect(tryEnable.status).toBe(409);
    expect(tryEnable.data.code).toBe("max_active_automations");
  });

  test("enforces per-automation single-flight lock and detects missed runs > 15m", async () => {
    const created = await reqJson("POST", "/api/automations", {
      name: "Treg kontroll",
      triggerType: "interval",
      schedule: { intervalMinutes: 30 },
      actionType: "custom_check",
      actionConfig: {},
    });
    const autoId = (created.data.automation as { id: string }).id;

    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    const slowOpts: Partial<AutomationsModuleOptions> = {
      actionExecutor: async () => {
        await gate;
        return { ok: true, summary: "Done after gate" };
      },
    };

    const firstRunPromise = reqJson("POST", `/api/automations/${autoId}/run`, undefined, slowOpts);
    // Allow first run to acquire single-flight lock
    await new Promise((r) => setTimeout(r, 15));

    const concurrent = await reqJson("POST", `/api/automations/${autoId}/run`, undefined, slowOpts);
    expect(concurrent.status).toBe(409);
    expect(concurrent.data.code).toBe("already_running");

    // Tick while in-flight skips cleanly
    const tickWhileBusy = await runAutomationsTick(makeOpts(slowOpts));
    expect(tickWhileBusy.skippedInFlight).toContain(autoId);

    releaseRun();
    const firstDone = await firstRunPromise;
    expect(firstDone.status).toBe(200);

    // Missed-run detection (> 15m overdue)
    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");
    const overdueIso = new Date(nowMs - 25 * 60_000).toISOString();
    await reqJson("PATCH", `/api/automations/${autoId}`, { nextRunAt: overdueIso });

    const tick = await runAutomationsTick(makeOpts({ nowFn: () => nowMs }));
    expect(tick.missedRuns).toContain(autoId);
    expect(tick.triggered).toContain(autoId);

    const runsRes = await reqJson("GET", `/api/automations/${autoId}/runs`);
    const runs = runsRes.data.runs as Array<{ triggerSource: string; status: string }>;
    expect(runs[0]!.triggerSource).toBe("missed_recovery");
    expect(runs[0]!.status).toBe("ok");
  });

  test("auto-pauses after 3 consecutive failures and emits a bell notification", async () => {
    const created = await reqJson("POST", "/api/automations", {
      name: "Ustabil jobb",
      triggerType: "daily",
      schedule: { hour: 7, minute: 0, timezone: "UTC" },
      actionType: "custom_check",
      actionConfig: { forceFail: true, errorMessage: "Upstream timeout" },
    });
    const autoId = (created.data.automation as { id: string }).id;

    for (let attempt = 1; attempt <= AUTO_PAUSE_FAILURE_THRESHOLD; attempt++) {
      const res = await reqJson("POST", `/api/automations/${autoId}/run`);
      expect(res.status).toBe(200);
      const auto = res.data.automation as {
        enabled: boolean;
        consecutiveFailures: number;
        pausedReason: string | null;
      };
      expect(auto.consecutiveFailures).toBe(attempt);
      if (attempt < AUTO_PAUSE_FAILURE_THRESHOLD) {
        expect(auto.enabled).toBe(true);
        expect(res.data.autoPaused).toBe(false);
      } else {
        expect(auto.enabled).toBe(false);
        expect(auto.pausedReason).toContain("3_failures");
        expect(res.data.autoPaused).toBe(true);
      }
    }

    expect(emittedNotifications.some((n) => n.category === "automation_paused")).toBe(true);

    // Manually re-enabling resets failure counter and clears pausedReason
    const reEnabled = await reqJson("PATCH", `/api/automations/${autoId}`, { enabled: true });
    expect(reEnabled.status).toBe(200);
    const reAuto = reEnabled.data.automation as { enabled: boolean; consecutiveFailures: number; pausedReason: string | null };
    expect(reAuto.enabled).toBe(true);
    expect(reAuto.consecutiveFailures).toBe(0);
    expect(reAuto.pausedReason).toBeNull();
  });

  test("pins automatic dashboard updates as drafts (never overwrites published spec) and gates approval_required delivery via approvals.ts", async () => {
    const dashCreated = createDashboard({ templateId: "blank", title: "Publisert visning" }, { stateDir });
    expect(dashCreated.ok).toBe(true);
    if (!dashCreated.ok) throw new Error("Failed to create dashboard");
    const dashId = dashCreated.dashboard.id;

    // 1. Dashboard update automation ALWAYS writes draft_spec_json
    const autoDash = await reqJson("POST", "/api/automations", {
      name: "Nattlig utkast",
      triggerType: "daily",
      schedule: { hour: 6, minute: 0, timezone: "UTC" },
      actionType: "dashboard_update",
      actionConfig: {
        dashboardId: dashId,
        operations: [
          { op: "set_title", title: "Automatisk oppdatert tittel" },
          {
            op: "add_card",
            pageId: "page-1",
            card: { id: "auto-card", title: "Nattlig status", kind: "stat", source: { type: "pulse.health" } },
          },
        ],
      },
      deliveryMode: "local_only",
    });
    expect(autoDash.status).toBe(201);
    const autoDashId = (autoDash.data.automation as { id: string }).id;

    const runDash = await reqJson("POST", `/api/automations/${autoDashId}/run`);
    expect(runDash.status).toBe(200);
    expect((runDash.data.run as { status: string }).status).toBe("ok");

    const dashAfter = getDashboard(dashId, { stateDir })!;
    expect(dashAfter.title).toBe("Publisert visning");
    expect(dashAfter.spec.title).toBe("Publisert visning");
    expect(dashAfter.spec.pages[0]!.cards.length).toBe(0);
    expect(dashAfter.hasDraft).toBe(true);
    expect(dashAfter.draftSpec?.title).toBe("Automatisk oppdatert tittel");
    expect(dashAfter.draftSpec?.pages[0]!.cards[0]!.id).toBe("auto-card");

    // 2. approval_required queues draft in approvals.ts and never sends directly
    const approvalAuto = await reqJson("POST", "/api/automations", {
      name: "Ukentlig ekstern rapport",
      triggerType: "weekly",
      schedule: { dayOfWeek: 1, hour: 8, minute: 0, timezone: "Europe/Oslo" },
      actionType: "notify",
      actionConfig: { channel: "email", title: "Ukestatus", message: "Oppsummering for uken." },
      deliveryMode: "approval_required",
    });
    expect(approvalAuto.status).toBe(201);
    const approvalAutoId = (approvalAuto.data.automation as { id: string }).id;

    const runApproval = await reqJson("POST", `/api/automations/${approvalAutoId}/run`);
    expect(runApproval.status).toBe(200);
    const runRec = runApproval.data.run as { status: string; approvalId: string | null };
    expect(runRec.status).toBe("awaiting_approval");
    expect(runRec.approvalId).toBeTruthy();

    const pending = getApproval(runRec.approvalId!, { stateDir });
    expect(pending).not.toBeNull();
    expect(pending!.status).toBe("pending");
    expect(pending!.requestedVia).toBe("automation");
    expect(pending!.actionId).toBe("send_external_notification");

    // Read-only mode blocks manual runs and mutations
    const roRun = await reqJson(
      "POST",
      `/api/automations/${approvalAutoId}/run`,
      undefined,
      { readOnlyFn: () => true },
    );
    expect(roRun.status).toBe(403);
    expect(roRun.data.code).toBe("read_only_mode");

    // MCP tools work cleanly
    const mcpTools = getAutomationsMcpTools(makeOpts());
    expect(mcpTools.map((t) => t.name)).toEqual([
      "automations_list",
      "automations_runs",
      "automations_run",
    ]);
    const listToolRes = await mcpTools[0]!.handler({}, { actor: "mcp", interactive: false, via: "mcp" });
    expect((listToolRes.structuredContent as { activeCount: number }).activeCount).toBe(2);
  });

  test("evaluates source_updated triggers, weekly/monthly schedules, and blocks symlink escapes in new_daily_file", async () => {
    const baseMs = Date.parse("2026-12-16T07:30:00.000Z"); // Wednesday
    const nextWeekly = computeNextRunAt("weekly", { dayOfWeek: 1, hour: 9, minute: 0, timezone: "UTC" }, baseMs);
    expect(nextWeekly).toBe("2026-12-21T09:00:00.000Z");
    const nextMonthly = computeNextRunAt("monthly", { dayOfMonth: 31, hour: 10, minute: 0, timezone: "UTC" }, Date.parse("2026-02-10T00:00:00.000Z"));
    // Feb 2026 clamps day 31 -> Feb 28
    expect(nextMonthly).toBe("2026-02-28T10:00:00.000Z");

    // source_updated condition trigger
    const srcAuto = await reqJson("POST", "/api/automations", {
      name: "Kilde oppdatert",
      triggerType: "source_updated",
      schedule: { source: "pulse.health", lastSeenAt: "2026-12-16T07:00:00.000Z" },
      actionType: "custom_check",
      actionConfig: {},
    });
    expect(srcAuto.status).toBe(201);
    const srcId = (srcAuto.data.automation as { id: string }).id;

    const tickSrc1 = await runAutomationsTick(
      makeOpts({
        nowFn: () => baseMs,
        dashboardsOpts: {
          stateDir,
          sourceProviders: {
            "pulse.health": () => ({
              ok: true,
              available: true,
              metrics: { stateUpdatedAt: "2026-12-16T07:20:00.000Z" },
            }),
          },
        },
      }),
    );
    expect(tickSrc1.triggered).toContain(srcId);

    // Same marker does not re-trigger on next tick
    const tickSrc2 = await runAutomationsTick(
      makeOpts({
        nowFn: () => baseMs + 60_000,
        dashboardsOpts: {
          stateDir,
          sourceProviders: {
            "pulse.health": () => ({
              ok: true,
              available: true,
              metrics: { stateUpdatedAt: "2026-12-16T07:20:00.000Z" },
            }),
          },
        },
      }),
    );
    expect(tickSrc2.triggered).not.toContain(srcId);

    // Symlink pointing outside allowedDailyFileRoot is ignored safely
    const outsideDir = mkdtempSync(join(tmpdir(), "lifeos-outside-dir-"));
    try {
      writeFileSync(join(outsideDir, "2026-12-16.md"), "# Outside\n");
      symlinkSync(outsideDir, join(dailyDirRoot, "escape-link"));
      const escapeAuto = await reqJson("POST", "/api/automations", {
        name: "Symlink escape",
        triggerType: "new_daily_file",
        schedule: { directory: "escape-link", pattern: ".md" },
        actionType: "custom_check",
        actionConfig: {},
      });
      const escapeId = (escapeAuto.data.automation as { id: string }).id;
      const tickEscape = await runAutomationsTick(makeOpts({ nowFn: () => baseMs }));
      expect(tickEscape.triggered).not.toContain(escapeId);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
