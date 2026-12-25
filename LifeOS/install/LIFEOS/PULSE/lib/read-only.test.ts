import { afterEach, describe, expect, test } from "bun:test";
import {
  checkReadOnlyBlock,
  disableReadOnly,
  enableReadOnly,
  getReadOnlyState,
  isReadOnly,
  READ_ONLY_GET_DENY_PATTERNS,
  READ_ONLY_POST_ALLOWLIST,
  READ_ONLY_POST_PATTERNS,
  resetReadOnlyForTest,
} from "./read-only";

afterEach(() => {
  delete process.env.LIFEOS_READ_ONLY;
  resetReadOnlyForTest();
});

describe("read-only mode", () => {
  test("inactive by default and allows all methods", () => {
    expect(isReadOnly()).toBe(false);
    expect(getReadOnlyState()).toEqual({
      active: false,
      permanent: false,
      expiresAt: null,
      remainingSeconds: 0,
      startedBy: null,
    });
    expect(checkReadOnlyBlock("POST", "/api/wishes")).toBeNull();
    expect(checkReadOnlyBlock("DELETE", "/api/wishes/1")).toBeNull();
    expect(checkReadOnlyBlock("GET", "/api/export/csv")).toBeNull();
  });

  test("timed session activates, blocks mutations & downloads, honors allowlist, and expires", async () => {
    const t0 = 1_700_000_000_000;
    const state = enableReadOnly(30, "demo-user", t0);
    expect(state.active).toBe(true);
    expect(state.permanent).toBe(false);
    expect(state.remainingSeconds).toBe(1800);
    expect(state.startedBy).toBe("demo-user");

    // Mutating requests blocked with 403 read_only_mode
    const postBlocked = checkReadOnlyBlock("POST", "/api/wishes", t0 + 1000);
    expect(postBlocked).not.toBeNull();
    expect(postBlocked!.status).toBe(403);
    expect(((await postBlocked!.json()) as { code: string }).code).toBe("read_only_mode");

    expect(checkReadOnlyBlock("PUT", "/api/dashboards/1", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("PATCH", "/api/wishes/1", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("DELETE", "/api/wishes/1", t0 + 1000)?.status).toBe(403);

    // Exact allowlisted read-only POST endpoints pass
    for (const path of READ_ONLY_POST_ALLOWLIST) {
      expect(checkReadOnlyBlock("POST", path, t0 + 1000)).toBeNull();
    }
    expect(checkReadOnlyBlock("POST", "/api/workshop/ws-123/data", t0 + 1000)).toBeNull();
    expect(checkReadOnlyBlock("POST", "/api/dashboards/dash-1/query", t0 + 1000)).toBeNull();
    expect(READ_ONLY_POST_PATTERNS.length).toBeGreaterThanOrEqual(2);

    // Non-allowlisted workshop and dashboard writes stay blocked
    expect(checkReadOnlyBlock("POST", "/api/workshop/ws-123/commands", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("POST", "/api/workshop/ws-123/data/extra", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("POST", "/api/dashboards/dash-1/query/extra", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("POST", "/api/dashboards/dash-1/operations", t0 + 1000)?.status).toBe(403);

    // Attachment, PDF, and export downloads are blocked even on GET/HEAD
    expect(READ_ONLY_GET_DENY_PATTERNS.length).toBeGreaterThanOrEqual(4);
    expect(checkReadOnlyBlock("GET", "/api/wishes/42/attachments/7", t0 + 1000)?.status).toBe(403);
    expect(checkReadOnlyBlock("GET", "/api/export/csv", t0 + 1000)?.status).toBe(403);
    const docsPdfBlocked = checkReadOnlyBlock("GET", "/api/docs/pdf", t0 + 1000);
    expect(docsPdfBlocked?.status).toBe(403);
    expect(((await docsPdfBlocked!.json()) as { code: string }).code).toBe("read_only_mode");
    expect(checkReadOnlyBlock("HEAD", "/api/docs/pdf", t0 + 1000)?.status).toBe(403);
    const dashExportBlocked = checkReadOnlyBlock("GET", "/api/dashboards/dash-1/export", t0 + 1000);
    expect(dashExportBlocked?.status).toBe(403);
    expect(((await dashExportBlocked!.json()) as { code: string }).code).toBe("read_only_mode");
    expect(checkReadOnlyBlock("HEAD", "/api/dashboards/dash-1/export", t0 + 1000)?.status).toBe(403);

    // Normal read endpoints remain allowed
    expect(checkReadOnlyBlock("GET", "/api/wishes", t0 + 1000)).toBeNull();
    expect(checkReadOnlyBlock("GET", "/healthz", t0 + 1000)).toBeNull();

    // Expires automatically after 30 minutes
    const afterExpiry = getReadOnlyState(t0 + 30 * 60_000 + 1);
    expect(afterExpiry.active).toBe(false);
    expect(checkReadOnlyBlock("POST", "/api/wishes", t0 + 30 * 60_000 + 1)).toBeNull();
  });

  test("disableReadOnly ends timed session, while LIFEOS_READ_ONLY=1 stays permanently active", () => {
    const t0 = 1_700_000_000_000;
    enableReadOnly(15, "tester", t0);
    expect(isReadOnly(t0)).toBe(true);
    disableReadOnly("tester", t0);
    expect(isReadOnly(t0)).toBe(false);

    process.env.LIFEOS_READ_ONLY = "1";
    const perm = getReadOnlyState(t0);
    expect(perm.active).toBe(true);
    expect(perm.permanent).toBe(true);
    expect(perm.startedBy).toBe("env");

    // disableReadOnly cannot override permanent env lock
    expect(disableReadOnly("tester", t0).active).toBe(true);
    expect(checkReadOnlyBlock("POST", "/api/ask/stream", t0)?.status).toBe(403);
  });
});
