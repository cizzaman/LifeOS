import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  evaluateGovernorDecision,
  routeDeferredNotification,
  type GovernorState,
} from "../checks/notification-governor";
import { dispatch } from "../lib";
import { MemoryMailTransport } from "../lib/mail-transport";
import { clearNotificationSinksForTest, emitNotificationSafe } from "../lib/ops-events";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  emitNotification,
  handleRequest,
  listNotifications,
  markNotificationsRead,
  NOTIFICATION_TEMPLATES,
  pruneNotifications,
  start,
  stop,
} from "./notifications";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-notif-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stop();
  clearNotificationSinksForTest();
  resetReadOnlyForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("notifications module", () => {
  test("enforces non-sensitive template titles, drops user prose, and blocks external hrefs via safeLocalUrl", () => {
    const stateDir = makeTempStateDir();

    const secretTitle = "PRIVATE_ENCRYPTED_WISH_CONTENT_123";
    const secretBody = "TOP_SECRET_DESCRIPTION_456";

    const rec = emitNotification(
      {
        category: "wish_created",
        title: secretTitle,
        body: secretBody,
        href: "https://evil.example/phish",
        source: "wishes",
      },
      { stateDir, refId: 42 },
    );

    expect(rec).not.toBeNull();
    expect(rec!.category).toBe("wish_created");
    expect(rec!.title).toBe("New change wish #42 recorded");
    expect(rec!.title).not.toContain(secretTitle);
    expect(rec!.body).toBeNull();
    // External URL must be rejected and replaced with safe local default
    expect(rec!.href).toBe("/wishes");
    expect(rec!.href).not.toContain("evil.example");

    // Protocol-relative and javascript: URLs must also be blocked
    const recJs = emitNotification(
      {
        category: "security_alert",
        title: "ignored",
        href: "javascript:alert(1)",
      },
      { stateDir },
    );
    expect(recJs!.href).toBe("/security");

    const recProtoRel = emitNotification(
      {
        category: "worklist_done",
        title: "ignored",
        href: "//attacker.example/x",
      },
      { stateDir },
    );
    expect(recProtoRel!.href).toBe("/worklist");

    // Valid local URL with hash is preserved
    const recLocal = emitNotification(
      {
        category: "wish_status",
        title: "ignored",
        href: "/wishes#wish-77",
      },
      { stateDir },
    );
    expect(recLocal!.href).toBe("/wishes#wish-77");
    expect(recLocal!.title).toBe("Change wish #77 status updated");

    // Verify all 9 required catalog templates exist
    const expectedTemplates = [
      "wish_created",
      "wish_status",
      "worklist_done",
      "cron_failed",
      "security_alert",
      "upgrade_ready",
      "approval_pending",
      "automation_paused",
      "system_notice",
    ];
    for (const key of expectedTemplates) {
      expect(key in NOTIFICATION_TEMPLATES).toBe(true);
    }
  });

  test("supports cursor pagination, read marking, Observer/read-only hiding, and status endpoint", async () => {
    const stateDir = makeTempStateDir();
    await start({ stateDir });

    const ids: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const rec = emitNotification(
        {
          category: "approval_pending",
          title: "ignored",
          href: `/approvals?id=${i}`,
        },
        { stateDir, refId: i },
      );
      ids.push(rec!.id);
    }

    // Page 1 (limit=2)
    const res1 = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications?limit=2"),
      "/api/notifications",
      { stateDir },
    );
    expect(res1!.status).toBe(200);
    const page1 = (await res1!.json()) as {
      items: Array<{ id: number }>;
      unreadCount: number;
      nextCursor: number | null;
    };
    expect(page1.items.length).toBe(2);
    expect(page1.unreadCount).toBe(5);
    expect(page1.nextCursor).toBe(page1.items[1]!.id);

    // Page 2 using ?before=<cursor>
    const res2 = await handleRequest(
      new Request(`http://127.0.0.1:31337/api/notifications?limit=2&before=${page1.nextCursor}`),
      "/api/notifications",
      { stateDir },
    );
    const page2 = (await res2!.json()) as { items: Array<{ id: number }>; nextCursor: number | null };
    expect(page2.items.length).toBe(2);
    expect(page2.items[0]!.id).toBeLessThan(page1.nextCursor!);

    // Mark two items read via POST /api/notifications/read
    const readRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [ids[0], ids[1]] }),
      }),
      "/api/notifications/read",
      { stateDir },
    );
    expect(readRes!.status).toBe(200);
    const readBody = (await readRes!.json()) as { ok: boolean; updated: number; unreadCount: number };
    expect(readBody.ok).toBe(true);
    expect(readBody.updated).toBe(2);
    expect(readBody.unreadCount).toBe(3);

    // Observer header hides notifications and blocks POST /read
    const obsList = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications", {
        headers: { "X-LifeOS-Observer": "1" },
      }),
      "/api/notifications",
      { stateDir },
    );
    const obsData = (await obsList!.json()) as { items: unknown[]; unreadCount: number; hidden: boolean };
    expect(obsData.items).toEqual([]);
    expect(obsData.unreadCount).toBe(0);
    expect(obsData.hidden).toBe(true);

    const obsWrite = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications/read", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-LifeOS-Observer": "1" },
        body: JSON.stringify({ all: true }),
      }),
      "/api/notifications/read",
      { stateDir },
    );
    expect(obsWrite!.status).toBe(403);

    // Read-only mode hides notifications and blocks POST /read
    enableReadOnly(15, "tester");
    const roList = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications"),
      "/api/notifications",
      { stateDir },
    );
    const roData = (await roList!.json()) as { items: unknown[]; hidden: boolean };
    expect(roData.items).toEqual([]);
    expect(roData.hidden).toBe(true);

    const roWrite = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      }),
      "/api/notifications/read",
      { stateDir },
    );
    expect(roWrite!.status).toBe(403);
    resetReadOnlyForTest();

    // Mark all read
    const markAll = markNotificationsRead({ all: true, stateDir });
    expect(markAll.updated).toBe(3);
    expect(markAll.unreadCount).toBe(0);

    // GET /api/notifications/status
    const statusRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/notifications/status"),
      "/api/notifications/status",
      { stateDir },
    );
    expect(statusRes!.status).toBe(200);
    const statusJson = (await statusRes!.json()) as {
      unreadCount: number;
      heldMails: number;
      transport: string;
    };
    expect(statusJson.unreadCount).toBe(0);
    expect(statusJson.heldMails).toBe(0);
    expect(typeof statusJson.transport).toBe("string");
  });

  test("prunes notifications older than 90 days", () => {
    const stateDir = makeTempStateDir();
    const now = new Date("2026-12-16T12:00:00Z");
    const oldDate = new Date(now.getTime() - 95 * 86_400_000);
    const recentDate = new Date(now.getTime() - 10 * 86_400_000);

    emitNotification({ category: "system_notice", title: "old" }, { stateDir, now: oldDate });
    emitNotification({ category: "upgrade_ready", title: "recent" }, { stateDir, now: recentDate });

    expect(listNotifications({ stateDir }).items.length).toBe(2);
    const deleted = pruneNotifications(90, stateDir, now);
    expect(deleted).toBe(1);
    const remaining = listNotifications({ stateDir });
    expect(remaining.items.length).toBe(1);
    expect(remaining.items[0]!.category).toBe("upgrade_ready");
  });

  test("integrates with ops-events notification sink and PULSE/lib.ts 'bell' dispatch", async () => {
    const stateDir = makeTempStateDir();
    await start({ stateDir });

    // Other modules emit via ops-events without importing notifications.ts directly
    emitNotificationSafe(
      {
        category: "cron_failed",
        title: "should be replaced by safe template",
        source: "runtime-backup",
        href: "/jobs",
      },
      { stateDir },
    );

    // PULSE/lib.ts dispatch(..., "bell", ...) routes to the notification sink
    await dispatch("Sensitive stdout should not leak", "bell", "healthcheck");

    const listed = listNotifications({ stateDir });
    expect(listed.items.length).toBe(2);
    expect(listed.items.some((n) => n.title === "Scheduled job runtime-backup failed")).toBe(true);
    expect(listed.items.some((n) => n.title === "System notice from healthcheck")).toBe(true);
    expect(JSON.stringify(listed.items)).not.toContain("Sensitive stdout");
  });

  test("notification-governor routes nighttime & capped alerts to bell/quiet queue instead of dropping", async () => {
    const stateDir = makeTempStateDir();
    const transport = new MemoryMailTransport();
    const night = new Date("2026-01-15T22:30:00Z"); // 23:30 Oslo

    const emptyState: GovernorState = {
      dispatched: [],
      sourceSuppressions: {},
      sourceFalseAlertHistory: {},
    };

    const voiceNight = evaluateGovernorDecision(
      emptyState,
      "voice",
      "healthcheck",
      "Check warning",
      "event",
      { now: night },
    );
    expect(voiceNight.allow).toBe(false);
    expect(voiceNight.routeTo).toBe("bell");

    const emailNight = evaluateGovernorDecision(
      emptyState,
      "email",
      "healthcheck",
      "Nightly summary",
      "event",
      { now: night },
    );
    expect(emailNight.allow).toBe(false);
    expect(emailNight.routeTo).toBe("quiet_queue");

    const routed = await routeDeferredNotification({
      channel: "email",
      source: "healthcheck",
      message: "Nightly summary text",
      priority: "event",
      routeTo: "quiet_queue",
      recipient: "ops@example.org",
      now: night,
      stateDir,
      mailerOpts: { transport },
    });

    expect(routed.bellId).toBeGreaterThan(0);
    expect(routed.mailOutcome).toBe("held");
    expect(listNotifications({ stateDir }).unreadCount).toBe(1);
    expect(transport.sent.length).toBe(0);
  });
});
