import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadKeyRing, sha256Hex } from "../lib/crypto";
import {
  clearNotificationSinksForTest,
  queryOpsEvents,
  registerNotificationSink,
} from "../lib/ops-events";
import { disableReadOnly, enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  APPROVAL_EXPIRY_MS,
  getApprovalsMcpTools,
  handleRequest,
  requestAction,
  resetApprovalsModuleForTest,
  type ApprovalsOptions,
} from "./approvals";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-approvals-"));
  tempDirs.push(dir);
  return dir;
}

/** What the owner's browser adds on its own to every write from Pulse's page. The tests add what marks a machine. */
const BROWSER = { Origin: "http://127.0.0.1:31337", "Sec-Fetch-Site": "same-origin" };

function makeReq(
  path: string,
  method = "GET",
  body?: unknown,
  headers?: Record<string, string>,
): Request {
  const init: RequestInit = {
    method,
    headers: {
      ...(method === "GET" ? {} : BROWSER),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(`http://127.0.0.1:31337${path}`, init);
}

afterEach(() => {
  resetReadOnlyForTest();
  resetApprovalsModuleForTest();
  clearNotificationSinksForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("approvals module & SecretReveal", () => {
  test("deduplicates active pending requests and emits notification once", async () => {
    const stateDir = makeTempStateDir();
    const notifications: Array<{ category: string; title: string }> = [];
    registerNotificationSink((n) => {
      notifications.push({ category: n.category, title: n.title });
    });

    const opts: ApprovalsOptions = { stateDir };
    const req1 = makeReq(
      "/api/approvals",
      "POST",
      { actionId: "toggle_module", payload: { module: "traffic", enabled: false } },
      { "X-Lifeos-Mcp": "1" },
    );
    const res1 = await handleRequest(req1, "/api/approvals", opts);
    expect(res1!.status).toBe(201);
    const body1 = (await res1!.json()) as { approval: { id: string; status: string; requestedVia: string }; deduplicated: boolean };
    expect(body1.deduplicated).toBe(false);
    expect(body1.approval.status).toBe("pending");
    expect(body1.approval.requestedVia).toBe("mcp");

    // Duplicate request with identical action + payload returns existing pending approval
    const req2 = makeReq(
      "/api/approvals",
      "POST",
      { actionId: "toggle_module", payload: { module: "traffic", enabled: false } },
      { "X-Lifeos-Automation": "1" },
    );
    const res2 = await handleRequest(req2, "/api/approvals", opts);
    expect(res2!.status).toBe(200);
    const body2 = (await res2!.json()) as { approval: { id: string }; deduplicated: boolean };
    expect(body2.deduplicated).toBe(true);
    expect(body2.approval.id).toBe(body1.approval.id);
    expect(notifications.length).toBe(1);

    // Rejecting allows a fresh request later
    const rejectRes = await handleRequest(
      makeReq(`/api/approvals/${body1.approval.id}/reject`, "POST", { note: "Not now" }),
      `/api/approvals/${body1.approval.id}/reject`,
      opts,
    );
    expect(rejectRes!.status).toBe(200);

    const req3 = makeReq("/api/approvals", "POST", {
      actionId: "toggle_module",
      payload: { module: "traffic", enabled: false },
    });
    const res3 = await handleRequest(req3, "/api/approvals", opts);
    expect(res3!.status).toBe(201);
    const body3 = (await res3!.json()) as { approval: { id: string }; deduplicated: boolean };
    expect(body3.deduplicated).toBe(false);
    expect(body3.approval.id).not.toBe(body1.approval.id);
  });

  test("enforces 72-hour expiration atomically in BEGIN IMMEDIATE and refuses execution", async () => {
    const stateDir = makeTempStateDir();
    let nowMs = Date.parse("2026-12-01T10:00:00.000Z");
    let executed = false;

    const opts: ApprovalsOptions = {
      stateDir,
      nowFn: () => nowMs,
      hooks: {
        toggleModule: () => {
          executed = true;
          return { applied: true };
        },
      },
    };

    const created = requestAction(
      {
        actionId: "toggle_module",
        payload: { module: "traffic", enabled: false },
        requestedBy: "automation-runner",
        requestedVia: "automation",
      },
      opts,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Advance clock past 72h expiry
    nowMs += APPROVAL_EXPIRY_MS + 1_000;

    const approveRes = await handleRequest(
      makeReq(`/api/approvals/${created.approval.id}/approve`, "POST", {}),
      `/api/approvals/${created.approval.id}/approve`,
      opts,
    );
    expect(approveRes!.status).toBe(410);
    const errBody = (await approveRes!.json()) as { code: string };
    expect(errBody.code).toBe("approval_expired");
    expect(executed).toBe(false);

    // Status persisted as expired
    const getRes = await handleRequest(
      makeReq(`/api/approvals/${created.approval.id}`, "GET"),
      `/api/approvals/${created.approval.id}`,
      opts,
    );
    expect(getRes!.status).toBe(200);
    const detail = (await getRes!.json()) as { approval: { status: string } };
    expect(detail.approval.status).toBe("expired");
  });

  test("blocks approve and reject with 403 for Bearer tokens, MCP, automations, and read-only mode", async () => {
    const stateDir = makeTempStateDir();
    let executedCount = 0;
    const opts: ApprovalsOptions = {
      stateDir,
      hooks: {
        approveWishAgent: () => {
          executedCount++;
          return { ok: true };
        },
      },
    };

    const created = requestAction(
      {
        actionId: "approve_wish_agent",
        payload: { wishId: "wish-101" },
        requestedBy: "mcp-agent",
        requestedVia: "mcp",
      },
      opts,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.approval.id;

    // 1. Bearer token cannot approve or reject
    const bearerApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}, { Authorization: "Bearer test-secret" }),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(bearerApprove!.status).toBe(403);
    expect(((await bearerApprove!.json()) as { code: string }).code).toBe("interactive_session_required");

    const bearerReject = await handleRequest(
      makeReq(`/api/approvals/${id}/reject`, "POST", { note: "bot" }, { Authorization: "Bearer test-secret" }),
      `/api/approvals/${id}/reject`,
      opts,
    );
    expect(bearerReject!.status).toBe(403);

    // 2. MCP and automation headers cannot approve
    const mcpApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}, { "X-Lifeos-Mcp": "1" }),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(mcpApprove!.status).toBe(403);

    const mcpSessionApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}, { "Mcp-Session-Id": "sess-1" }),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(mcpSessionApprove!.status).toBe(403);

    const autoApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}, { "X-Lifeos-Automation": "1" }),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(autoApprove!.status).toBe(403);

    // 3. Read-only mode blocks even an interactive browser session
    enableReadOnly(30, "local-principal");
    const roApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(roApprove!.status).toBe(403);
    expect(((await roApprove!.json()) as { code: string }).code).toBe("read_only_mode");

    const roReject = await handleRequest(
      makeReq(`/api/approvals/${id}/reject`, "POST", {}),
      `/api/approvals/${id}/reject`,
      opts,
    );
    expect(roReject!.status).toBe(403);
    expect(executedCount).toBe(0);

    // 4. Disabling read-only allows interactive browser approval once (second attempt returns 409)
    disableReadOnly();
    const okApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", { note: "Looks good" }),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(okApprove!.status).toBe(200);
    expect(executedCount).toBe(1);

    const replayApprove = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(replayApprove!.status).toBe(409);
    expect(executedCount).toBe(1);
  });

  test("SecretReveal encrypts secret on disk, returns 200 with no-store/no-referrer once, wipes secret_enc, and returns 410 on second call", async () => {
    const stateDir = makeTempStateDir();
    const keyRing = loadKeyRing({ stateDir });
    const knownSecret = "los_mcp_one_time_secret_value_for_testing";

    const opts: ApprovalsOptions = {
      stateDir,
      keyRing,
      hooks: {
        createScopedToken: () => ({
          tokenId: "tok_test_01",
          secret: knownSecret,
          expiresAt: "2027-03-01T00:00:00.000Z",
        }),
      },
    };

    // Request scoped token via machine client
    const created = requestAction(
      {
        actionId: "create_scoped_token",
        payload: { scope: "mcp", label: "ci-reader", ttlDays: 30 },
        requestedBy: "mcp-client",
        requestedVia: "mcp",
      },
      opts,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.approval.id;

    // Approve via interactive browser session
    const approveRes = await handleRequest(
      makeReq(`/api/approvals/${id}/approve`, "POST", {}),
      `/api/approvals/${id}/approve`,
      opts,
    );
    expect(approveRes!.status).toBe(200);
    const approveBodyText = await approveRes!.text();
    // Raw secret must NEVER appear in approve response or ops_events
    expect(approveBodyText).not.toContain(knownSecret);
    const approveJson = JSON.parse(approveBodyText) as {
      approval: { status: string; hasUnrevealedSecret: boolean; secretSha256: string };
    };
    expect(approveJson.approval.status).toBe("approved");
    expect(approveJson.approval.hasUnrevealedSecret).toBe(true);
    expect(approveJson.approval.secretSha256).toBe(sha256Hex(knownSecret));

    // Verify encrypted at rest in SQLite action_secrets (not plaintext)
    const dbBefore = new Database(join(stateDir, "ai-studio.sqlite"), { readonly: true });
    const rowBefore = dbBefore
      .query(`SELECT secret_enc, secret_sha256, revealed_at FROM action_secrets WHERE approval_id = ?`)
      .get(id) as { secret_enc: string; secret_sha256: string; revealed_at: string | null };
    dbBefore.close();
    expect(rowBefore.secret_enc.startsWith("v1:")).toBe(true);
    expect(rowBefore.secret_enc).not.toContain(knownSecret);
    expect(rowBefore.revealed_at).toBeNull();

    // Non-interactive Bearer call to /secret must get 403 and NOT consume the secret
    const bearerSecretRes = await handleRequest(
      makeReq(`/api/approvals/${id}/secret`, "POST", undefined, { Authorization: "Bearer nope" }),
      `/api/approvals/${id}/secret`,
      opts,
    );
    expect(bearerSecretRes!.status).toBe(403);

    // Read-only mode must also block /secret without consuming it
    enableReadOnly(15, "local-principal");
    const roSecretRes = await handleRequest(
      makeReq(`/api/approvals/${id}/secret`, "POST"),
      `/api/approvals/${id}/secret`,
      opts,
    );
    expect(roSecretRes!.status).toBe(403);
    disableReadOnly();

    // First interactive reveal -> 200 + strict privacy headers
    const reveal1 = await handleRequest(
      makeReq(`/api/approvals/${id}/secret`, "POST"),
      `/api/approvals/${id}/secret`,
      opts,
    );
    expect(reveal1!.status).toBe(200);
    expect(reveal1!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(reveal1!.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(reveal1!.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const reveal1Json = (await reveal1!.json()) as {
      approvalId: string;
      secret: string;
      secretSha256: string;
      revealedAt: string;
    };
    expect(reveal1Json.approvalId).toBe(id);
    expect(reveal1Json.secret).toBe(knownSecret);
    expect(reveal1Json.secretSha256).toBe(sha256Hex(knownSecret));
    expect(reveal1Json.revealedAt).toBeTruthy();

    // Verify secret_enc was wiped immediately while secret_sha256 remains
    const dbAfter = new Database(join(stateDir, "ai-studio.sqlite"), { readonly: true });
    const rowAfter = dbAfter
      .query(`SELECT secret_enc, secret_sha256, revealed_at FROM action_secrets WHERE approval_id = ?`)
      .get(id) as { secret_enc: string; secret_sha256: string; revealed_at: string | null };
    dbAfter.close();
    expect(rowAfter.secret_enc).toBe("");
    expect(rowAfter.secret_sha256).toBe(sha256Hex(knownSecret));
    expect(rowAfter.revealed_at).toBeTruthy();

    // Second reveal -> 410 Gone with no-store & no-referrer and NO secret
    const reveal2 = await handleRequest(
      makeReq(`/api/approvals/${id}/secret`, "POST"),
      `/api/approvals/${id}/secret`,
      opts,
    );
    expect(reveal2!.status).toBe(410);
    expect(reveal2!.headers.get("Cache-Control")).toBe("private, no-store");
    expect(reveal2!.headers.get("Referrer-Policy")).toBe("no-referrer");
    const reveal2Text = await reveal2!.text();
    expect(reveal2Text).not.toContain(knownSecret);
    const reveal2Json = JSON.parse(reveal2Text) as { code: string; secretSha256: string };
    expect(reveal2Json.code).toBe("secret_already_revealed");
    expect(reveal2Json.secretSha256).toBe(sha256Hex(knownSecret));

    // Ops events never contain the raw secret
    const opsEvents = queryOpsEvents({ stateDir });
    expect(JSON.stringify(opsEvents)).not.toContain(knownSecret);
  });

  test("getApprovalsMcpTools exposes request_action and get_action_request without exposing secrets", async () => {
    const stateDir = makeTempStateDir();
    const tools = getApprovalsMcpTools({ stateDir });
    const names = tools.map((t) => t.name);
    expect(names).toEqual(["request_action", "get_action_request"]);

    const requestTool = tools.find((t) => t.name === "request_action")!;
    const getTool = tools.find((t) => t.name === "get_action_request")!;

    const reqRes = await requestTool.handler(
      {
        actionId: "publish_dashboard_draft",
        payload: { dashboardId: "daily-pulse", version: 2 },
      },
      { actor: "mcp-agent", interactive: false, via: "mcp" },
    );
    expect(reqRes.isError).toBeUndefined();
    const structured = reqRes.structuredContent as { approvalId: string; status: string };
    expect(structured.status).toBe("pending");

    const getRes = await getTool.handler(
      { approvalId: structured.approvalId },
      { actor: "mcp-agent", interactive: false, via: "mcp" },
    );
    expect(getRes.isError).toBeUndefined();
    const fetched = getRes.structuredContent as { approvalId: string; actionId: string; status: string };
    expect(fetched.approvalId).toBe(structured.approvalId);
    expect(fetched.actionId).toBe("publish_dashboard_draft");
    expect(fetched.status).toBe("pending");
  });
});
