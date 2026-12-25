import { afterEach, describe, expect, test } from "bun:test";
import {
  callOperation,
  clearRegistriesForTest,
  describeOperation,
  getMcpTool,
  listMcpTools,
  listOperations,
  OperationError,
  registerMcpTool,
  registerOperation,
} from "./operation-catalog";

afterEach(() => {
  clearRegistriesForTest();
});

describe("operation-catalog & MCP tool registry", () => {
  test("registers, filters by module, and strips handler from public descriptions", () => {
    registerOperation({
      id: "wishes.list",
      module: "wishes",
      method: "GET",
      path: "/api/wishes",
      scope: "read",
      confirm: false,
      summary: "List change wishes",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => ({ items: [] }),
    });
    registerOperation({
      id: "air.status",
      module: "air",
      method: "GET",
      path: "/api/air",
      scope: "read",
      confirm: false,
      summary: "Read air sensors",
      paramsSchema: { type: "object", properties: {} },
      handler: async () => ({ ok: true }),
    });

    const all = listOperations();
    expect(all.map((o) => o.id)).toEqual(["air.status", "wishes.list"]);
    expect("handler" in all[0]!).toBe(false);

    const filtered = listOperations({ air: false, wishes: true });
    expect(filtered.map((o) => o.id)).toEqual(["wishes.list"]);
    expect(describeOperation("air.status", { air: false })).toBeNull();
    expect(describeOperation("wishes.list", { air: false })?.path).toBe("/api/wishes");
  });

  test("callOperation enforces confirm:true guard for non-interactive calls and read-only lock", async () => {
    let executed = 0;
    registerOperation({
      id: "jobs.run",
      module: "jobs",
      method: "POST",
      path: "/api/jobs/run",
      scope: "write",
      confirm: true,
      summary: "Trigger a scheduled job immediately",
      paramsSchema: { type: "object", properties: { name: { type: "string" } } },
      handler: async (params) => {
        executed += 1;
        return { triggered: params.name };
      },
    });

    // Non-interactive call (MCP/automation) is blocked with guidance to use request_action
    try {
      await callOperation("jobs.run", { name: "backup" }, {
        actor: "mcp-agent",
        interactive: false,
        via: "mcp",
      });
      throw new Error("Expected confirmation_required error");
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      const opErr = err as OperationError;
      expect(opErr.code).toBe("confirmation_required");
      expect(opErr.status).toBe(403);
      expect(opErr.message).toContain("request_action");
    }
    expect(executed).toBe(0);

    // Read-only mode blocks write operations even when interactive
    await expect(
      callOperation("jobs.run", { name: "backup" }, {
        actor: "local-principal",
        interactive: true,
        readOnly: true,
      }),
    ).rejects.toMatchObject({ code: "read_only_mode", status: 403 });
    expect(executed).toBe(0);

    // Disabled module returns 404
    await expect(
      callOperation("jobs.run", { name: "backup" }, {
        actor: "local-principal",
        interactive: true,
        enabledModules: { jobs: false },
      }),
    ).rejects.toMatchObject({ code: "module_disabled", status: 404 });

    // Interactive human call succeeds
    const result = await callOperation("jobs.run", { name: "backup" }, {
      actor: "local-principal",
      interactive: true,
      via: "http",
    });
    expect(result).toEqual({ triggered: "backup" });
    expect(executed).toBe(1);
  });

  test("registers, lists, and retrieves MCP tools with module filtering", async () => {
    registerMcpTool({
      name: "list_change_wishes",
      module: "wishes",
      description: "List active change wishes",
      inputSchema: { type: "object", properties: {} },
      write: false,
      handler: async () => ({ content: [{ type: "text", text: "[]" }] }),
    });
    registerMcpTool({
      name: "air_read",
      module: "air",
      description: "Read air sensors",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: [{ type: "text", text: "{}" }] }),
    });

    const visible = listMcpTools({ air: false, wishes: true });
    expect(visible.map((t) => t.name)).toEqual(["list_change_wishes"]);
    expect("handler" in visible[0]!).toBe(false);

    expect(getMcpTool("air_read", { air: false })).toBeNull();
    const tool = getMcpTool("list_change_wishes", { air: false });
    expect(tool).not.toBeNull();
    const res = await tool!.handler({}, { actor: "local-principal", interactive: false, via: "mcp" });
    expect(res.content[0]?.text).toBe("[]");
  });
});
