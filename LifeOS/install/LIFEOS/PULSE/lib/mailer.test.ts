import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadKeyRing } from "./crypto";
import { renderMailTemplate, escapeHtml } from "./mail-templates";
import {
  DisabledMailTransport,
  MailOutcomeUnknown,
  MemoryMailTransport,
  WebhookMailTransport,
} from "./mail-transport";
import {
  drainHeldMails,
  getMailQueueStatus,
  hashRecipient,
  pruneMailRecords,
  recoverStaleSendingMails,
  sendOrHoldMail,
} from "./mailer";
import { openOpsDb } from "./ops-events";
import { isQuietNow, nextWakeTime } from "./quiet-hours";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-mailer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("quiet-hours (21:00–06:00 Europe/Oslo)", () => {
  test("detects overnight quiet window in winter (CET, UTC+1) and summer (CEST, UTC+2)", () => {
    const cfg = { quietFrom: "21:00", quietUntil: "06:00", timezone: "Europe/Oslo", enabled: true };

    // Winter (Jan 15, UTC+1): 20:59 Oslo = 19:59Z, 21:00 Oslo = 20:00Z, 05:59 Oslo = 04:59Z, 06:00 Oslo = 05:00Z
    expect(isQuietNow(new Date("2026-01-15T19:59:00Z"), cfg)).toBe(false);
    expect(isQuietNow(new Date("2026-01-15T20:00:00Z"), cfg)).toBe(true);
    expect(isQuietNow(new Date("2026-01-16T04:59:00Z"), cfg)).toBe(true);
    expect(isQuietNow(new Date("2026-01-16T05:00:00Z"), cfg)).toBe(false);

    // Summer (Jul 15, UTC+2): 20:59 Oslo = 18:59Z, 21:00 Oslo = 19:00Z, 05:59 Oslo = 03:59Z, 06:00 Oslo = 04:00Z
    expect(isQuietNow(new Date("2026-07-15T18:59:00Z"), cfg)).toBe(false);
    expect(isQuietNow(new Date("2026-07-15T19:00:00Z"), cfg)).toBe(true);
    expect(isQuietNow(new Date("2026-07-16T03:59:00Z"), cfg)).toBe(true);
    expect(isQuietNow(new Date("2026-07-16T04:00:00Z"), cfg)).toBe(false);
  });

  test("computes exact nextWakeTime in UTC across midnight and DST", () => {
    const cfg = { quietFrom: "21:00", quietUntil: "06:00", timezone: "Europe/Oslo", enabled: true };

    // 22:30 Oslo (winter) -> next day 06:00 Oslo = 05:00Z
    const wakeEvening = nextWakeTime(new Date("2026-01-15T21:30:00Z"), cfg);
    expect(wakeEvening.toISOString()).toBe("2026-01-16T05:00:00.000Z");

    // 02:15 Oslo (winter) -> same day 06:00 Oslo = 05:00Z
    const wakeNight = nextWakeTime(new Date("2026-01-16T01:15:00Z"), cfg);
    expect(wakeNight.toISOString()).toBe("2026-01-16T05:00:00.000Z");

    // 22:30 Oslo (summer, UTC+2) -> next day 06:00 Oslo = 04:00Z
    const wakeSummer = nextWakeTime(new Date("2026-07-15T20:30:00Z"), cfg);
    expect(wakeSummer.toISOString()).toBe("2026-07-16T04:00:00.000Z");
  });

  test("respects enabled=false and same-day quiet windows", () => {
    expect(
      isQuietNow(new Date("2026-01-15T22:00:00Z"), {
        enabled: false,
        quietFrom: "21:00",
        quietUntil: "06:00",
        timezone: "Europe/Oslo",
      }),
    ).toBe(false);

    const sameDay = {
      enabled: true,
      quietFrom: "13:00",
      quietUntil: "15:00",
      timezone: "UTC",
    };
    expect(isQuietNow(new Date("2026-01-15T12:59:00Z"), sameDay)).toBe(false);
    expect(isQuietNow(new Date("2026-01-15T14:00:00Z"), sameDay)).toBe(true);
    expect(isQuietNow(new Date("2026-01-15T15:00:00Z"), sameDay)).toBe(false);
  });
});

describe("mail-templates XSS & header injection protection", () => {
  test("escapes HTML special characters, strips CR/LF headers, and rejects javascript URLs", () => {
    expect(escapeHtml(`<script>"&'</script>`)).toBe(
      "&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;",
    );

    const rendered = renderMailTemplate({
      template: "wish_notice",
      subject: "Update\r\nBcc: attacker@example.com",
      heading: `<img src=x onerror=alert(1)>`,
      intro: "Hello <world> & friends",
      details: [{ label: "Status", value: "<b>Done</b>" }],
      quotedText: "<script>steal()</script>",
      actionLabel: "Open",
      actionUrl: "javascript:alert(1)",
    });

    expect(rendered.subject).not.toContain("\r");
    expect(rendered.subject).not.toContain("\n");
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).not.toContain("<img");
    expect(rendered.html).not.toContain("javascript:");
    expect(rendered.html).toContain("&lt;script&gt;steal()&lt;/script&gt;");
    expect(rendered.text).toContain("> <script>steal()</script>");
  });
});

describe("mailer at-most-once & encrypted quiet-hours queue", () => {
  test("encrypts held_mails during quiet hours and never stores raw email or body in mail_deliveries", async () => {
    const stateDir = makeTempStateDir();
    const ring = loadKeyRing({ stateDir });
    const transport = new MemoryMailTransport();
    const night = new Date("2026-01-15T22:15:00Z"); // 23:15 Europe/Oslo
    const secretEmail = "recipient@example.org";
    const secretBody = "CONFIDENTIAL_BODY_TOKEN_98765";
    const secretSubject = "CONFIDENTIAL_SUBJECT_43210";

    const res = await sendOrHoldMail(
      {
        to: secretEmail,
        template: "wish_notice",
        subject: secretSubject,
        text: secretBody,
        html: `<p>${secretBody}</p>`,
      },
      { now: night, stateDir, transport, keyRing: ring },
    );

    expect(res.outcome).toBe("held");
    expect(res.heldId).toBeGreaterThan(0);
    expect(res.sendAfter).toBe("2026-01-16T05:00:00.000Z");
    expect(transport.sent.length).toBe(0);

    // Inspect raw SQLite rows directly to verify encryption and zero PII leakage
    const db = openOpsDb(stateDir);
    try {
      const heldRow = db
        .query("SELECT * FROM held_mails WHERE id = ?")
        .get(res.heldId!) as Record<string, unknown>;

      expect(heldRow.status).toBe("held");
      expect(heldRow.recipient_hash).toBe(hashRecipient(secretEmail));
      expect(String(heldRow.recipient_enc)).toStartWith("v1:");
      expect(String(heldRow.subject_enc)).toStartWith("v1:");
      expect(String(heldRow.text_enc)).toStartWith("v1:");
      expect(String(heldRow.html_enc)).toStartWith("v1:");
      const serializedHeld = JSON.stringify(heldRow);
      expect(serializedHeld).not.toContain(secretEmail);
      expect(serializedHeld).not.toContain(secretBody);
      expect(serializedHeld).not.toContain(secretSubject);

      const deliveries = db.query("SELECT * FROM mail_deliveries").all();
      expect(deliveries.length).toBe(1);
      const serializedDeliveries = JSON.stringify(deliveries);
      expect(serializedDeliveries).not.toContain(secretEmail);
      expect(serializedDeliveries).not.toContain(secretBody);
      expect(serializedDeliveries).not.toContain(secretSubject);
      expect(serializedDeliveries).toContain(hashRecipient(secretEmail));
    } finally {
      db.close();
    }

    // Drain during quiet hours must skip and send nothing
    const stillQuiet = await drainHeldMails(20, {
      now: new Date("2026-01-16T04:55:00Z"), // 05:55 Oslo
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(stillQuiet.skippedQuietHours).toBe(true);
    expect(stillQuiet.processed).toBe(0);
    expect(transport.sent.length).toBe(0);

    // Drain at 06:00 Oslo sends the decrypted email once
    const morning = await drainHeldMails(20, {
      now: new Date("2026-01-16T05:00:00Z"), // 06:00 Oslo
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(morning.skippedQuietHours).toBe(false);
    expect(morning.processed).toBe(1);
    expect(morning.sent).toBe(1);
    expect(transport.sent.length).toBe(1);
    expect(transport.sent[0]!.to).toBe(secretEmail);
    expect(transport.sent[0]!.subject).toBe(secretSubject);
    expect(transport.sent[0]!.text).toBe(secretBody);

    // A second drain must NOT re-send
    const secondMorning = await drainHeldMails(20, {
      now: new Date("2026-01-16T05:01:00Z"),
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(secondMorning.processed).toBe(0);
    expect(transport.sent.length).toBe(1);
  });

  test("caps drainHeldMails at maximum 20 mails per batch", async () => {
    const stateDir = makeTempStateDir();
    const ring = loadKeyRing({ stateDir });
    const transport = new MemoryMailTransport();
    const night = new Date("2026-01-15T22:00:00Z");

    for (let i = 0; i < 25; i++) {
      const res = await sendOrHoldMail(
        {
          to: `user${i}@example.org`,
          template: "system_notice",
          subject: `Notice #${i}`,
          text: `Body #${i}`,
        },
        { now: night, stateDir, transport, keyRing: ring },
      );
      expect(res.outcome).toBe("held");
    }

    expect(getMailQueueStatus({ stateDir, transport }).heldCount).toBe(25);

    // Request 50, must still clamp to MAX_DRAIN_BATCH = 20
    const batch1 = await drainHeldMails(50, {
      now: new Date("2026-01-16T05:05:00Z"),
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(batch1.processed).toBe(20);
    expect(batch1.sent).toBe(20);
    expect(transport.sent.length).toBe(20);
    expect(getMailQueueStatus({ stateDir, transport }).heldCount).toBe(5);

    const batch2 = await drainHeldMails(20, {
      now: new Date("2026-01-16T05:06:00Z"),
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(batch2.processed).toBe(5);
    expect(batch2.sent).toBe(5);
    expect(transport.sent.length).toBe(25);
    expect(getMailQueueStatus({ stateDir, transport }).heldCount).toBe(0);
  });

  test("settles MailOutcomeUnknown as 'unknown' and NEVER auto-retries", async () => {
    const stateDir = makeTempStateDir();
    const ring = loadKeyRing({ stateDir });
    const transport = new MemoryMailTransport();
    const night = new Date("2026-01-15T22:00:00Z");

    const held = await sendOrHoldMail(
      {
        to: "once@example.org",
        template: "wish_notice",
        subject: "Only once",
        text: "Do not duplicate",
      },
      { now: night, stateDir, transport, keyRing: ring },
    );
    expect(held.outcome).toBe("held");

    // Next transport call throws MailOutcomeUnknown (e.g. timeout after submit)
    transport.queueOutcome(new MailOutcomeUnknown("socket timeout after submit"));

    const drain1 = await drainHeldMails(20, {
      now: new Date("2026-01-16T05:05:00Z"),
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(drain1.processed).toBe(1);
    expect(drain1.unknown).toBe(1);
    expect(drain1.sent).toBe(0);
    expect(transport.sent.length).toBe(0);

    // Even when transport recovers, the unknown row is NEVER retried
    transport.setDefaultOutcome("accept");
    const drain2 = await drainHeldMails(20, {
      now: new Date("2026-01-16T05:10:00Z"),
      stateDir,
      transport,
      keyRing: ring,
    });
    expect(drain2.processed).toBe(0);
    expect(transport.sent.length).toBe(0);

    const db = openOpsDb(stateDir);
    try {
      const row = db
        .query("SELECT status, error_code FROM held_mails WHERE id = ?")
        .get(held.heldId!) as { status: string; error_code: string };
      expect(row.status).toBe("unknown");
      expect(row.error_code).toBe("mail_outcome_unknown");
    } finally {
      db.close();
    }
  });

  test("recovers rows stuck in 'sending' for > 15 min to 'unknown' without re-sending", async () => {
    const stateDir = makeTempStateDir();
    const ring = loadKeyRing({ stateDir });
    const transport = new MemoryMailTransport();

    // Queue two held mails first so tables & encrypted rows exist
    const night = new Date("2026-01-15T22:00:00Z");
    const m1 = await sendOrHoldMail(
      { to: "stale@example.org", template: "cron_alert", subject: "Stale", text: "Stale body" },
      { now: night, stateDir, transport, keyRing: ring },
    );
    const m2 = await sendOrHoldMail(
      { to: "fresh@example.org", template: "cron_alert", subject: "Fresh", text: "Fresh body" },
      { now: night, stateDir, transport, keyRing: ring },
    );

    const now = new Date("2026-01-16T08:00:00Z");
    const sixteenMinAgo = new Date(now.getTime() - 16 * 60_000).toISOString();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();

    // Simulate crashed worker leaving rows in 'sending'
    const db = openOpsDb(stateDir);
    try {
      db.query("UPDATE held_mails SET status = 'sending', claimed_at = ? WHERE id = ?").run(
        sixteenMinAgo,
        m1.heldId!,
      );
      db.query("UPDATE held_mails SET status = 'sending', claimed_at = ? WHERE id = ?").run(
        fiveMinAgo,
        m2.heldId!,
      );
    } finally {
      db.close();
    }

    const recovered = recoverStaleSendingMails({ now, staleMinutes: 15, stateDir });
    expect(recovered).toBe(1);
    expect(transport.sent.length).toBe(0);

    const dbCheck = openOpsDb(stateDir);
    try {
      const r1 = dbCheck
        .query("SELECT status, error_code FROM held_mails WHERE id = ?")
        .get(m1.heldId!) as { status: string; error_code: string | null };
      const r2 = dbCheck
        .query("SELECT status, error_code FROM held_mails WHERE id = ?")
        .get(m2.heldId!) as { status: string; error_code: string | null };
      expect(r1.status).toBe("unknown");
      expect(r1.error_code).toBe("stale_sending_timeout");
      expect(r2.status).toBe("sending");
    } finally {
      dbCheck.close();
    }

    // Drain afterward must not re-send either row
    const drain = await drainHeldMails(20, { now, stateDir, transport, keyRing: ring });
    expect(drain.processed).toBe(0);
    expect(transport.sent.length).toBe(0);
  });

  test("handles DisabledMailTransport cleanly, webhook 5xx as MailOutcomeUnknown, and 90d pruning", async () => {
    const stateDir = makeTempStateDir();
    const disabled = new DisabledMailTransport();
    const dayTime = new Date("2026-01-15T12:00:00Z");

    const disabledRes = await sendOrHoldMail(
      { to: "nobody@example.org", template: "system_notice", subject: "Test", text: "Test" },
      { now: dayTime, stateDir, transport: disabled },
    );
    expect(disabledRes.outcome).toBe("disabled");

    // Webhook returning 504 must map to unknown (never auto-retry)
    const webhook504 = new WebhookMailTransport({
      url: "https://relay.example.org/send",
      fetchFn: (async () => new Response("gateway timeout", { status: 504 })) as unknown as typeof fetch,
    });
    const unknownRes = await sendOrHoldMail(
      { to: "user@example.org", template: "security_alert", subject: "Alert", text: "Body" },
      { now: dayTime, stateDir, transport: webhook504 },
    );
    expect(unknownRes.outcome).toBe("unknown");
    expect(unknownRes.errorCode).toBe("mail_outcome_unknown");

    // Prune records older than 90 days
    const db = openOpsDb(stateDir);
    try {
      db.query(
        "INSERT INTO mail_deliveries (template, recipient_hash, outcome, transport, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run("old", hashRecipient("old@example.org"), "sent", "memory", "2020-01-01T00:00:00.000Z");
    } finally {
      db.close();
    }

    const pruned = pruneMailRecords(90, stateDir, dayTime);
    expect(pruned.deliveriesDeleted).toBe(1);
  });
});
