import { afterEach, describe, expect, test } from "bun:test";
import { DisabledMailTransport, MemoryMailTransport } from "../lib/mail-transport";
import { resetReadOnlyForTest } from "../lib/read-only";
import {
  buildTransparencyReport,
  handleRequest,
  parseSafeAllowlistHosts,
  setRuntimeConfigProvider,
  stop,
} from "./privacy";

afterEach(async () => {
  await stop();
  setRuntimeConfigProvider(null);
  resetReadOnlyForTest();
});

describe("privacy module (/api/system/transparency)", () => {
  test("omits disabled modules and unconfigured channels from transparency report", () => {
    const report = buildTransparencyReport({
      config: {
        modules: {
          telos: true,
          docs: true,
          privacy: true,
          // Explicitly disabled modules that MUST NOT appear as active anywhere
          ask: false,
          ai: false,
          da: false,
          wishes: false,
          worklist: false,
          notifications: false,
          dashboards: false,
          automations: false,
          workshop: false,
          mcp: false,
          approvals: false,
          jobs: false,
          traffic: false,
          voice: false,
          imessage: false,
          syslog: false,
          air: false,
          export_pdf: false,
        },
      },
      transport: new DisabledMailTransport(),
      env: {},
    });

    expect(report.activeModules).toContain("telos");
    expect(report.activeModules).toContain("privacy");
    for (const disabled of [
      "ask",
      "ai",
      "da",
      "wishes",
      "worklist",
      "notifications",
      "dashboards",
      "automations",
      "workshop",
      "mcp",
      "approvals",
      "jobs",
      "traffic",
      "voice",
      "export_pdf",
    ]) {
      expect(report.activeModules).not.toContain(disabled);
    }

    expect(report.ai.enabled).toBe(false);
    expect(report.ai.surfaces).toEqual([]);
    expect(report.mcp).toBeNull();
    expect(report.notifications).toBeNull();
    expect(report.mail).toEqual({ enabled: false, transport: null });
    expect(report.encryption.encryptedStores).toEqual([]);

    const retentionStores = report.retention.map((r) => r.store);
    expect(retentionStores).toContain("ops_events");
    expect(retentionStores).toContain("security_signals");
    expect(retentionStores).not.toContain("notifications");
    expect(retentionStores).not.toContain("traffic_events");
    expect(retentionStores).not.toContain("job_runs");
    expect(retentionStores).not.toContain("dashboard_reports");
    expect(retentionStores).not.toContain("workshop_reports");
    expect(retentionStores).not.toContain("ai_refs");
    expect(retentionStores).not.toContain("worklist_notices");
  });

  test("reflects active modules, Billing Guard, network guards, active mail, and retention windows dynamically", async () => {
    const report = buildTransparencyReport({
      config: {
        modules: {
          ask: true,
          ai: true,
          wishes: true,
          worklist: true,
          notifications: true,
          dashboards: true,
          automations: true,
          workshop: true,
          mcp: true,
          approvals: true,
          jobs: true,
          traffic: true,
          privacy: true,
          voice: false,
          da: false,
        },
        mcp: {
          allow_writes: false,
          allowed_tools: ["lifeos_status", "search"],
          denied_tools: ["dangerous_tool"],
          max_output_bytes: 65536,
        },
        notifications: {
          ntfy: { enabled: true, topic: "my-topic" },
          discord: { enabled: true, webhook: "" }, // unconfigured -> omitted
          quiet: { enabled: true, quietFrom: "21:00", quietUntil: "06:00", timezone: "Europe/Oslo" },
        },
      },
      transport: new MemoryMailTransport(),
      env: {
        LIFEOS_PULSE_ALLOWED_LOGINS: "owner@example.org",
        LIFEOS_PULSE_DENIED_IPS: "203.0.113.10",
        LIFEOS_MCP_TOKENS: "sha256-placeholder",
        LIFEOS_REMOTE_MCP_ALLOWLIST:
          "https://user:secretpass@mcp.example.org:8443/v1?api_key=leak, local-docs, sk-secret-key-9999",
      },
    });

    expect(report.ai.enabled).toBe(true);
    expect(report.ai.surfaces).toEqual(["ask", "ai", "automations"]);
    expect(report.ai.surfaces).not.toContain("da");
    expect(report.ai.billingGuard.enforced).toBe(true);
    expect(report.ai.billingGuard.apiKeyStripped).toBe(true);
    expect(report.ai.billingGuard.authTokenStripped).toBe(true);

    expect(report.networkGuards.loopbackOnly).toBe(true);
    expect(report.networkGuards.hostGuard.active).toBe(true);
    expect(report.networkGuards.tailnetGuard.configured).toBe(true);
    expect(report.networkGuards.tailnetGuard.allowedLoginsCount).toBe(1);
    expect(report.networkGuards.tailnetGuard.deniedIpsCount).toBe(1);
    // Raw tailnet email login must never leak in the response
    expect(JSON.stringify(report)).not.toContain("owner@example.org");

    expect(report.mcp).not.toBeNull();
    expect(report.mcp!.allowWrites).toBe(false);
    expect(report.mcp!.bearerAuthConfigured).toBe(true);
    expect(report.mcp!.remoteAllowlistHosts).toEqual(["mcp.example.org", "local-docs"]);
    expect(JSON.stringify(report)).not.toContain("secretpass");
    expect(JSON.stringify(report)).not.toContain("sk-secret-key");

    expect(report.notifications!.channels).toContain("bell");
    expect(report.notifications!.channels).toContain("ntfy");
    expect(report.notifications!.channels).toContain("email");
    expect(report.notifications!.channels).not.toContain("discord");
    expect(report.notifications!.channels).not.toContain("voice");

    expect(report.mail).toEqual({ enabled: true, transport: "memory" });
    expect(report.encryption.encryptedStores).toEqual(["wishes", "held_mails", "action_secrets"]);

    const daysByStore = Object.fromEntries(report.retention.map((r) => [r.store, r.days]));
    expect(daysByStore.dashboard_reports).toBe(14);
    expect(daysByStore.workshop_reports).toBe(14);
    expect(daysByStore.job_runs).toBe(30);
    expect(daysByStore.worklist_notices).toBe(30);
    expect(daysByStore.traffic_events).toBe(90);
    expect(daysByStore.notifications).toBe(90);
    expect(daysByStore.ai_refs).toBe(90);

    // HTTP endpoint via registered runtime provider
    setRuntimeConfigProvider(() => ({ modules: { telos: true, mcp: false, ask: false, ai: false } }));
    const res = await handleRequest(
      new Request("http://127.0.0.1:31337/api/system/transparency"),
      "/api/system/transparency",
      { transport: new DisabledMailTransport(), env: {} },
    );
    expect(res!.status).toBe(200);
    expect(res!.headers.get("cache-control")).toBe("private, no-store");
    const json = (await res!.json()) as { mcp: unknown; ai: { enabled: boolean } };
    expect(json.mcp).toBeNull();
    expect(json.ai.enabled).toBe(false);
  });

  test("parseSafeAllowlistHosts extracts only safe hostnames/identifiers", () => {
    expect(
      parseSafeAllowlistHosts(
        "https://admin:pw@api.example.net/path?token=1, server-a:9000, sk-live-secret, , https://api.example.net",
      ),
    ).toEqual(["api.example.net", "server-a"]);
  });
});
