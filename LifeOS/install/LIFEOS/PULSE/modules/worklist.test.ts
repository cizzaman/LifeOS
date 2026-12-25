import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadKeyRing, sha256Hex } from "../lib/crypto";
import {
  clearNotificationSinksForTest,
  registerNotificationSink,
  type NotificationEmitInput,
} from "../lib/ops-events";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  createWish,
  hasWorklistNotice,
  recordWorklistNoticeIfNew,
  resolveWishesDbPath,
  setWishStatus,
} from "../lib/wishes-db";
import {
  MAX_REMOTE_RESPONSE_BYTES,
  getWorklistMcpTools,
  handleRequest as handleWorklistRequest,
  runWorklistSyncTick,
  type FetchLike,
  type WorklistModuleOptions,
  type WorklistTask,
} from "./worklist";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lifeos-test-worklist-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestOpts(extra?: Partial<WorklistModuleOptions>): WorklistModuleOptions {
  const stateDir = makeTempStateDir();
  const keyRing = loadKeyRing({
    primaryKey: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  });
  return {
    stateDir,
    keyRing,
    bearerTokenSha256: null,
    localCollectors: {
      work: () => [],
      upgrades: () => [],
      harness: () => [],
    },
    ...extra,
  };
}

function makeReq(
  method: string,
  path: string,
  opts?: { body?: unknown; headers?: Record<string, string> },
): Request {
  const url = `http://127.0.0.1:31337${path}`;
  const headers = new Headers(opts?.headers ?? {});
  if (opts?.body !== undefined) {
    headers.set("Content-Type", "application/json");
    return new Request(url, { method, headers, body: JSON.stringify(opts.body) });
  }
  return new Request(url, { method, headers });
}

afterEach(() => {
  delete process.env.LIFEOS_WORKLIST_TOKEN_SHA256;
  resetReadOnlyForTest();
  clearNotificationSinksForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("worklist: producer API & timing-safe Bearer authentication", () => {
  test("GET /api/worklist/v1/tasks enforces SHA-256 Bearer auth when configured and returns local wishes", async () => {
    const secretToken = "worklist-secret-token-2026-test";
    const tokenHash = sha256Hex(secretToken);
    const opts = makeTestOpts({ bearerTokenSha256: tokenHash });

    createWish(
      {
        kind: "feil",
        importance: "kritisk",
        placeKey: "telos",
        link: "/telos",
        title: "Producer wish item",
        description: "Private description",
        reporter: "local-principal",
      },
      opts,
    );

    // Missing Bearer -> 401
    const noAuth = await handleWorklistRequest(
      makeReq("GET", "/api/worklist/v1/tasks"),
      "/api/worklist/v1/tasks",
      opts,
    );
    expect(noAuth?.status).toBe(401);

    // Wrong Bearer -> 401
    const badAuth = await handleWorklistRequest(
      makeReq("GET", "/api/worklist/v1/tasks", {
        headers: { Authorization: "Bearer wrong-token" },
      }),
      "/api/worklist/v1/tasks",
      opts,
    );
    expect(badAuth?.status).toBe(401);

    // Valid Bearer -> 200 with tasks (no description/ownerNote leaked)
    const okResp = await handleWorklistRequest(
      makeReq("GET", "/api/worklist/v1/tasks", {
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      "/api/worklist/v1/tasks",
      opts,
    );
    expect(okResp?.status).toBe(200);
    const payload = (await okResp!.json()) as {
      source: string;
      tasks: Array<Record<string, unknown>>;
    };
    expect(payload.source).toBe("lifeos");
    expect(payload.tasks.length).toBe(1);
    expect(payload.tasks[0]!.title).toBe("Producer wish item");
    expect(payload.tasks[0]!.description).toBeUndefined();
    expect(payload.tasks[0]!.ownerNote).toBeUndefined();
  });

  test("POST /api/worklist/v1/notices requires Bearer auth, deduplicates, and emits bell notification once", async () => {
    const secretToken = "worklist-notice-token-test";
    const opts = makeTestOpts({ bearerTokenSha256: sha256Hex(secretToken) });
    const notices: NotificationEmitInput[] = [];
    registerNotificationSink((n) => {
      notices.push(n);
    });

    const body = {
      sourceId: "peer-app",
      wishes: [
        { id: 77, done_at: "2026-12-16T08:00:00.000Z", status: "done" },
        { id: 78, done_at: "2026-12-16T08:05:00.000Z", status: "done" },
      ],
    };

    // Unauthorized -> 401
    const unauth = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/v1/notices", { body }),
      "/api/worklist/v1/notices",
      opts,
    );
    expect(unauth?.status).toBe(401);

    // First delivery -> 2 accepted, 2 notifications
    const first = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/v1/notices", {
        body,
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      "/api/worklist/v1/notices",
      opts,
    );
    expect(first?.status).toBe(200);
    expect(await first!.json()).toEqual({ accepted: 2, deduplicated: 0, total: 2 });
    expect(notices.length).toBe(2);
    expect(notices[0]!.category).toBe("worklist_done");
    expect(notices[0]!.href).toBe("/worklist");

    // Duplicate delivery -> 0 accepted, 2 deduplicated, NO extra notifications
    const second = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/v1/notices", {
        body,
        headers: { Authorization: `Bearer ${secretToken}` },
      }),
      "/api/worklist/v1/notices",
      opts,
    );
    expect(second?.status).toBe(200);
    expect(await second!.json()).toEqual({ accepted: 0, deduplicated: 2, total: 2 });
    expect(notices.length).toBe(2);
  });
});

describe("worklist: consumer aggregation, fail-soft remote sources, and 2-way sync", () => {
  test("encrypts remote source tokens, rejects HTTP URLs, merges local + remote tasks, and fails soft on broken/oversized sources", async () => {
    const sampleWork: WorklistTask[] = [
      {
        id: "work:#12",
        sourceId: "work",
        sourceName: "Work",
        sourceKind: "work",
        title: "Local work issue",
        kind: "forbedring",
        importance: "viktig",
        status: "new",
        submittedAt: "2026-12-10T10:00:00.000Z",
        doneAt: null,
        url: "/work",
      },
    ];

    let capturedRedirectMode: string | undefined;
    const mockFetch: FetchLike = async (input, init) => {
      const target = String(input);
      capturedRedirectMode = init?.redirect;

      if (target.startsWith("https://healthy.peer.test/")) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer peer-token-abc");
        return Response.json({
          tasks: [
            {
              id: 101,
              title: "Remote critical\u202E task",
              kind: "feil",
              importance: "kritisk",
              status: "new",
              submitted_at: "2026-12-12T09:00:00.000Z",
              url: "https://healthy.peer.test/wishes/101",
            },
            {
              id: 102,
              title: "Remote task with bad cross-host url",
              kind: "forbedring",
              importance: "lav",
              status: "new",
              submitted_at: "2026-12-13T09:00:00.000Z",
              url: "https://evil.other-host.test/phish",
            },
          ],
        });
      }

      if (target.startsWith("https://oversized.peer.test/")) {
        const bigBody = "a".repeat(MAX_REMOTE_RESPONSE_BYTES + 1024);
        return new Response(bigBody, { status: 200 });
      }

      if (target.startsWith("https://down.peer.test/")) {
        return new Response("Server error", { status: 503 });
      }

      return new Response("Not found", { status: 404 });
    };

    const opts = makeTestOpts({
      fetchFn: mockFetch,
      localCollectors: {
        work: () => sampleWork,
        upgrades: () => [],
        harness: () => [],
      },
    });

    // Reject plain http:// source
    const httpRejected = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "insecure", name: "Insecure", url: "http://plain.peer.test", token: "tok" },
      }),
      "/api/worklist/sources",
      opts,
    );
    expect(httpRejected?.status).toBe(400);

    // Add 3 HTTPS remote sources (healthy, oversized, down)
    const addHealthy = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: {
          id: "healthy-peer",
          name: "Healthy Peer",
          url: "https://healthy.peer.test",
          token: "peer-token-abc",
        },
      }),
      "/api/worklist/sources",
      opts,
    );
    expect(addHealthy?.status).toBe(201);
    const addedJson = (await addHealthy!.json()) as { source: Record<string, unknown> };
    expect(addedJson.source.hasToken).toBe(true);
    expect(addedJson.source.token).toBeUndefined(); // Never echo raw token

    // Verify token is encrypted on disk in SQLite
    const rawDb = new Database(resolveWishesDbPath(opts.stateDir), { readonly: true });
    try {
      const row = rawDb
        .query("SELECT token_enc FROM worklist_sources WHERE id = 'healthy-peer'")
        .get() as { token_enc: string };
      expect(row.token_enc.startsWith("v1:")).toBe(true);
      expect(row.token_enc).not.toContain("peer-token-abc");
    } finally {
      rawDb.close();
    }

    await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "oversized-peer", name: "Oversized", url: "https://oversized.peer.test" },
      }),
      "/api/worklist/sources",
      opts,
    );
    await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "down-peer", name: "Down", url: "https://down.peer.test" },
      }),
      "/api/worklist/sources",
      opts,
    );

    // Add local wish
    createWish(
      {
        kind: "forbedring",
        importance: "normal",
        placeKey: "work",
        link: "/work",
        title: "Local wish",
        description: "Desc",
        reporter: "local-principal",
      },
      opts,
    );

    // Fetch aggregated worklist -> fails soft on oversized & down, still returns local + healthy remote!
    const resp = await handleWorklistRequest(
      makeReq("GET", "/api/worklist"),
      "/api/worklist",
      opts,
    );
    expect(resp?.status).toBe(200);
    expect(capturedRedirectMode).toBe("error");

    const data = (await resp!.json()) as {
      tasks: WorklistTask[];
      sources: Array<{ id: string; status: string; lastError: string | null }>;
      counts: { total: number; local: number; remote: number };
    };

    expect(data.counts.local).toBe(2); // 1 wish + 1 work item
    expect(data.counts.remote).toBe(2); // 2 tasks from healthy peer
    expect(data.counts.total).toBe(4);

    // Critical remote task sorted first, bidi char stripped, cross-host URL nulled
    expect(data.tasks[0]!.id).toBe("healthy-peer:101");
    expect(data.tasks[0]!.title).toBe("Remote critical task");
    expect(data.tasks[0]!.url).toBe("https://healthy.peer.test/wishes/101");

    const badUrlTask = data.tasks.find((t) => t.id === "healthy-peer:102");
    expect(badUrlTask?.url).toBeNull();

    const bySourceId = new Map(data.sources.map((s) => [s.id, s]));
    expect(bySourceId.get("healthy-peer")?.status).toBe("ok");
    expect(bySourceId.get("oversized-peer")?.status).toBe("unreachable");
    expect(bySourceId.get("oversized-peer")?.lastError).toBe("too_large");
    expect(bySourceId.get("down-peer")?.status).toBe("unreachable");
    expect(bySourceId.get("down-peer")?.lastError).toBe("http_503");

    // Delete source works cleanly
    const delResp = await handleWorklistRequest(
      makeReq("DELETE", "/api/worklist/sources/down-peer"),
      "/api/worklist/sources/down-peer",
      opts,
    );
    expect(delResp?.status).toBe(200);
  });

  test("bidirectional 5-min done-sync deduplicates pull & push notices, strips text on push, and prunes 30d old notices", async () => {
    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");
    const recentDoneIso = "2026-12-15T14:00:00.000Z";
    const oldNoticeIso = "2026-10-01T10:00:00.000Z";

    const pushedBodies: Array<Record<string, unknown>> = [];
    const bellNotices: NotificationEmitInput[] = [];
    registerNotificationSink((n) => {
      bellNotices.push(n);
    });

    const mockFetch: FetchLike = async (input, init) => {
      const target = String(input);
      if (target === "https://peer.sync.test/api/worklist/v1/tasks" && init?.method === "GET") {
        return Response.json({
          tasks: [
            {
              id: 501,
              title: "Peer completed task",
              status: "done",
              importance: "normal",
              submitted_at: "2026-12-14T10:00:00.000Z",
              done_at: recentDoneIso,
              url: "https://peer.sync.test/wishes/501",
            },
          ],
        });
      }
      if (target === "https://peer.sync.test/api/worklist/v1/notices" && init?.method === "POST") {
        pushedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ accepted: 1 });
      }
      return new Response("Not found", { status: 404 });
    };

    const opts = makeTestOpts({ fetchFn: mockFetch, nowMs });

    // Seed an old (>30d) notice that should be pruned
    recordWorklistNoticeIfNew(
      {
        noticeKey: "old-stale-notice",
        sourceId: "peer-sync",
        taskId: "1",
        status: "done",
        createdAt: oldNoticeIso,
      },
      opts,
    );
    expect(hasWorklistNotice("old-stale-notice", opts)).toBe(true);

    // Add remote source
    await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "peer-sync", name: "Peer Sync", url: "https://peer.sync.test", token: "sync-tok" },
      }),
      "/api/worklist/sources",
      opts,
    );

    // Create a local wish and mark it done within last 3 days
    const localWish = createWish(
      {
        kind: "feil",
        importance: "viktig",
        placeKey: "docs",
        link: "/docs",
        title: "SuperSecretLocalWishTitle",
        description: "SuperSecretLocalDescription",
        reporter: "local-principal",
        createdAt: "2026-12-14T10:00:00.000Z",
      },
      opts,
    );
    setWishStatus(
      localWish.id,
      { status: "done", timestamp: recentDoneIso },
      "local-principal",
      opts,
    );

    // First sync tick: prunes old notice, pulls 1 new remote done, pushes 1 local done
    const tick1 = await runWorklistSyncTick(opts);
    expect(tick1.sourcesSynced).toBe(1);
    expect(tick1.prunedNotices).toBe(1);
    expect(tick1.pulledNew).toBe(1);
    expect(tick1.pushedNew).toBe(1);
    expect(tick1.errors).toEqual([]);
    expect(hasWorklistNotice("old-stale-notice", opts)).toBe(false);
    expect(bellNotices.length).toBe(1);

    // Verify outbound push NEVER leaks user wish title or description!
    expect(pushedBodies.length).toBe(1);
    const serializedPush = JSON.stringify(pushedBodies[0]);
    expect(serializedPush).not.toContain("SuperSecretLocalWishTitle");
    expect(serializedPush).not.toContain("SuperSecretLocalDescription");

    // Second sync tick: fully deduplicated (0 pulledNew, 0 pushedNew, 0 new POSTs)
    const tick2 = await runWorklistSyncTick(opts);
    expect(tick2.pulledNew).toBe(0);
    expect(tick2.pushedNew).toBe(0);
    expect(pushedBodies.length).toBe(1);
    expect(bellNotices.length).toBe(1);
  });

  test("blocks mutations in read-only mode and exposes safe MCP worklist tool", async () => {
    const opts = makeTestOpts();
    createWish(
      {
        kind: "forbedring",
        importance: "normal",
        placeKey: "telos",
        link: "/telos",
        title: "MCP worklist item",
        description: "Details",
        reporter: "local-principal",
      },
      opts,
    );

    // MCP worklist tool returns quoted untrusted title
    const tools = getWorklistMcpTools(opts);
    expect(tools.length).toBe(1);
    const res = await tools[0]!.handler(
      { status: "open" },
      { actor: "local-principal", interactive: true, via: "mcp" },
    );
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain("> MCP worklist item");

    // Read-only mode blocks POST /api/worklist/sources and POST /api/worklist/sync
    enableReadOnly(30, "local-principal");
    const roAdd = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { name: "Blocked", url: "https://blocked.test" },
      }),
      "/api/worklist/sources",
      opts,
    );
    expect(roAdd?.status).toBe(403);

    const roSync = await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sync"),
      "/api/worklist/sync",
      opts,
    );
    expect(roSync?.status).toBe(403);
  });

  test("enforces timeout and redirect blocking fail-soft per remote source", async () => {
    const mockFetch: FetchLike = async (input, init) => {
      const target = String(input);
      if (target.startsWith("https://slow.peer.test/")) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted due to timeout");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      if (target.startsWith("https://redirect.peer.test/")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other.example/steal-token" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const opts = makeTestOpts({ fetchFn: mockFetch, fetchTimeoutMs: 30 });
    await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "slow-peer", name: "Slow Peer", url: "https://slow.peer.test" },
      }),
      "/api/worklist/sources",
      opts,
    );
    await handleWorklistRequest(
      makeReq("POST", "/api/worklist/sources", {
        body: { id: "redir-peer", name: "Redirect Peer", url: "https://redirect.peer.test" },
      }),
      "/api/worklist/sources",
      opts,
    );

    const res = await handleWorklistRequest(
      makeReq("GET", "/api/worklist"),
      "/api/worklist",
      opts,
    );
    expect(res?.status).toBe(200);
    const data = (await res!.json()) as {
      sources: Array<{ id: string; status: string; lastError: string | null }>;
    };
    const byId = new Map(data.sources.map((s) => [s.id, s]));
    expect(byId.get("slow-peer")?.status).toBe("unreachable");
    expect(byId.get("slow-peer")?.lastError).toBe("timeout");
    expect(byId.get("redir-peer")?.status).toBe("unreachable");
    expect(byId.get("redir-peer")?.lastError).toBe("redirect_blocked");
  });
});
