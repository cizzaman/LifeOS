import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKeyRing } from "../lib/crypto";
import { validateWorkshopLayout, type WorkshopNode } from "../lib/workshop-commands";
import { compileWorkshopModule } from "../lib/workshop-compiler";
import {
  EMERGENCY_RESET_SHORTCUT,
  MAX_BLOCKS,
  MAX_CHILDREN_PER_NODE,
  MAX_DATA_SOURCES_PER_CALL,
  MAX_LAYOUT_BYTES,
  MAX_MODULE_BYTES,
  MAX_NODES,
  MAX_PROPS_BYTES,
  MAX_RECIPE_BYTES,
  MAX_REPORTS_PER_REQUEST,
  MAX_REPORTS_RETAINED,
  MAX_TREE_DEPTH,
  MAX_UNDO_STEPS,
  REPORT_RETENTION_DAYS,
  WORKSHOP_LIMITS,
} from "../workshop/limits";
import { STARTER_MODULES } from "../workshop/starter-modules";
import {
  WORKSHOP_SCRIPT_CACHE_CONTROL,
  WORKSHOP_SCRIPT_CSP,
  getWorkshopMcpTools,
  getWorkshopOperations,
  handleRequest,
  resetWorkshopModuleForTest,
  type WorkshopModuleOptions,
} from "./workshop";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSHOP_DIR = join(MODULE_DIR, "..", "workshop");

let stateDir = "";

function makeOpts(extra?: Partial<WorkshopModuleOptions>): WorkshopModuleOptions {
  return {
    stateDir,
    keyRing: loadKeyRing({ stateDir, primaryKey: "test-workshop-signing-key-material-32bytes" }),
    dashboardsOpts: {
      stateDir,
      sourceProviders: {
        "pulse.health": () => ({ ok: true, available: true, metrics: { status: "healthy" } }),
        "pulse.wishes": () => ({ ok: true, available: true, metrics: { openCount: 3 } }),
      },
    },
    ...extra,
  };
}

async function reqRaw(
  method: string,
  pathWithQuery: string,
  body?: unknown,
  opts?: Partial<WorkshopModuleOptions>,
): Promise<Response> {
  const url = new URL(`http://127.0.0.1:31337${pathWithQuery}`);
  const req = new Request(url.toString(), {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleRequest(req, url.pathname, makeOpts(opts));
  if (!res) throw new Error(`No response for ${method} ${pathWithQuery}`);
  return res;
}

async function reqJson(
  method: string,
  pathWithQuery: string,
  body?: unknown,
  opts?: Partial<WorkshopModuleOptions>,
): Promise<{ status: number; data: Record<string, unknown>; headers: Headers }> {
  const res = await reqRaw(method, pathWithQuery, body, opts);
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data, headers: res.headers };
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "lifeos-workshop-test-"));
  resetWorkshopModuleForTest();
});

afterEach(() => {
  resetWorkshopModuleForTest();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
});

describe("Workshop Bounds Parity Test (F-126)", () => {
  test("limits.ts, GUIDE.md, workshop.d.ts, and runtime API expose identical limit constants", async () => {
    // 1. Canonical values required by specification
    expect(MAX_TREE_DEPTH).toBe(6);
    expect(MAX_NODES).toBe(60);
    expect(MAX_BLOCKS).toBe(24);
    expect(MAX_LAYOUT_BYTES).toBe(65_536);
    expect(MAX_MODULE_BYTES).toBe(65_536);
    expect(MAX_DATA_SOURCES_PER_CALL).toBe(12);
    expect(MAX_UNDO_STEPS).toBe(50);
    expect(EMERGENCY_RESET_SHORTCUT).toBe("ctrl+alt+shift+r");

    // 2. Parse GUIDE.md markdown table and assert 100% parity with WORKSHOP_LIMITS
    const guideMd = readFileSync(join(WORKSHOP_DIR, "GUIDE.md"), "utf-8");
    const guideValues: Record<string, string> = {};
    for (const line of guideMd.split(/\r?\n/)) {
      const m = line.match(/^\|\s*`([A-Z0-9_]+)`\s*\|\s*`([^`]+)`\s*\|/);
      if (m) guideValues[m[1]!] = m[2]!;
    }
    for (const [key, value] of Object.entries(WORKSHOP_LIMITS)) {
      expect(guideValues[key]).toBe(String(value));
    }

    // 3. Parse workshop.d.ts WorkshopLimitsSpec and assert 100% parity
    const dts = readFileSync(join(WORKSHOP_DIR, "workshop.d.ts"), "utf-8");
    for (const [key, value] of Object.entries(WORKSHOP_LIMITS)) {
      const expectedLiteral = typeof value === "string" ? `"${value}"` : String(value);
      const re = new RegExp(`readonly\\s+${key}:\\s*${expectedLiteral.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*;`);
      expect(re.test(dts)).toBe(true);
    }

    // 4. Runtime HTTP API returns exact same WORKSHOP_LIMITS object
    const apiRes = await reqJson("GET", "/api/workshop");
    expect(apiRes.status).toBe(200);
    expect(apiRes.data.limits).toEqual({
      MAX_TREE_DEPTH,
      MAX_NODES,
      MAX_BLOCKS,
      MAX_CHILDREN_PER_NODE,
      MAX_LAYOUT_BYTES,
      MAX_PROPS_BYTES,
      MAX_MODULE_BYTES,
      MAX_RECIPE_BYTES,
      MAX_DATA_SOURCES_PER_CALL,
      MAX_UNDO_STEPS,
      MAX_REPORTS_PER_REQUEST,
      MAX_REPORTS_RETAINED,
      REPORT_RETENTION_DAYS,
      EMERGENCY_RESET_SHORTCUT,
    });
  });

  test("kit.js uses zero innerHTML and disables RTCPeerConnection in sandbox bootstrap", () => {
    const kitSource = readFileSync(join(WORKSHOP_DIR, "kit.js"), "utf-8");
    expect(kitSource).toContain("RTCPeerConnection");
    expect(kitSource).toContain("webkitRTCPeerConnection");
    expect(kitSource).toContain("createElement");
    expect(kitSource).toContain("createTextNode");
    // Must never assign .innerHTML / .outerHTML / document.write
    expect(/\.\s*innerHTML\s*=/.test(kitSource)).toBe(false);
    expect(/\.\s*outerHTML\s*=/.test(kitSource)).toBe(false);
    expect(/document\.write\s*\(/.test(kitSource)).toBe(false);
  });
});

describe("Workshop Layout Bounds Validation (F-123, F-126)", () => {
  function buildNestedTree(depth: number): WorkshopNode {
    let node: WorkshopNode = { id: `leaf-${depth}`, type: "block", module: "kpi" };
    for (let d = depth - 1; d >= 1; d--) {
      node = { id: `c-${d}`, type: "column", children: [node] };
    }
    return node;
  }

  test("allows depth == 6 and rejects depth > 6", () => {
    expect(validateWorkshopLayout(buildNestedTree(MAX_TREE_DEPTH)).ok).toBe(true);
    const tooDeep = validateWorkshopLayout(buildNestedTree(MAX_TREE_DEPTH + 1));
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.code).toBe("max_depth_exceeded");
  });

  test("allows blocks == 24 and rejects blocks > 24", () => {
    function makeBlocksTree(count: number): WorkshopNode {
      // Split across containers of <= 12 children so MAX_CHILDREN_PER_NODE is respected
      const rows: WorkshopNode[] = [];
      let remaining = count;
      let idx = 0;
      let rowIdx = 0;
      while (remaining > 0) {
        const chunk = Math.min(MAX_CHILDREN_PER_NODE, remaining);
        const children: WorkshopNode[] = [];
        for (let i = 0; i < chunk; i++) {
          idx++;
          children.push({ id: `b-${idx}`, type: "block", module: "kpi" });
        }
        rowIdx++;
        rows.push({ id: `r-${rowIdx}`, type: "row", children });
        remaining -= chunk;
      }
      return { id: "root", type: "column", children: rows };
    }

    expect(validateWorkshopLayout(makeBlocksTree(MAX_BLOCKS)).ok).toBe(true);
    const tooManyBlocks = validateWorkshopLayout(makeBlocksTree(MAX_BLOCKS + 1));
    expect(tooManyBlocks.ok).toBe(false);
    if (!tooManyBlocks.ok) expect(tooManyBlocks.code).toBe("max_blocks_exceeded");
  });

  test("rejects layouts exceeding MAX_NODES (60) or MAX_LAYOUT_BYTES (65536)", () => {
    // 1 root + 6 rows * 10 empty stacks = 67 nodes (> 60)
    const manyContainers: WorkshopNode = {
      id: "root",
      type: "column",
      children: Array.from({ length: 6 }, (_, r) => ({
        id: `row-${r}`,
        type: "row",
        children: Array.from({ length: 10 }, (_, c) => ({
          id: `st-${r}-${c}`,
          type: "stack",
          children: [],
        })),
      })),
    };
    const overNodes = validateWorkshopLayout(manyContainers);
    expect(overNodes.ok).toBe(false);
    if (!overNodes.ok) expect(overNodes.code).toBe("max_nodes_exceeded");

    const hugeLayout: WorkshopNode = {
      id: "root",
      type: "column",
      children: Array.from({ length: 10 }, (_, i) => ({
        id: `blk-${i}`,
        type: "block",
        module: "markdown",
        props: { content: "x".repeat(7000) },
      })),
    };
    const overBytes = validateWorkshopLayout(hugeLayout);
    expect(overBytes.ok).toBe(false);
    if (!overBytes.ok) expect(overBytes.code).toBe("layout_too_large");
  });
});

describe("Workshop Compiler & CodeFindings Escape Scanner (F-125, F-126)", () => {
  test("compiles all 7 shipped starter modules cleanly with 0 findings", () => {
    expect(STARTER_MODULES.length).toBe(7);
    for (const mod of STARTER_MODULES) {
      const res = compileWorkshopModule(mod.code);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.findings).toEqual([]);
        expect(res.contentSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(res.compiledJs).not.toContain('from "kit"');
        expect(res.compiledJs).not.toContain('from "workshop"');
      }
    }
  });

  test("rejects every forbidden escape vector, foreign import, syntax error, and oversized source", () => {
    const forbiddenSamples: Array<{ name: string; code: string; expectedRule: string }> = [
      { name: "eval", code: `const x = eval("1+1");`, expectedRule: "forbidden-eval" },
      { name: "new Function", code: `const f = new Function("return 1");`, expectedRule: "forbidden-function-ctor" },
      { name: "fetch", code: `fetch("https://example.com");`, expectedRule: "forbidden-fetch" },
      { name: "XMLHttpRequest", code: `const x = new XMLHttpRequest();`, expectedRule: "forbidden-xhr" },
      { name: "WebSocket", code: `const ws = new WebSocket("ws://localhost");`, expectedRule: "forbidden-websocket" },
      { name: "RTCPeerConnection", code: `const pc = new RTCPeerConnection();`, expectedRule: "forbidden-webrtc" },
      { name: "webkitRTCPeerConnection", code: `const pc = new webkitRTCPeerConnection();`, expectedRule: "forbidden-webrtc" },
      { name: "iframe", code: `const s = "<iframe src='x'></iframe>";`, expectedRule: "forbidden-iframe" },
      { name: "document.scripts", code: `const sc = document.scripts[0];`, expectedRule: "forbidden-document-scripts" },
      { name: "localStorage", code: `localStorage.setItem("a", "b");`, expectedRule: "forbidden-storage" },
      { name: "sessionStorage", code: `sessionStorage.getItem("a");`, expectedRule: "forbidden-storage" },
      { name: "indexedDB", code: `indexedDB.open("db");`, expectedRule: "forbidden-storage" },
      { name: "window.parent", code: `window.parent.postMessage("hi", "*");`, expectedRule: "forbidden-parent-frame" },
      { name: "window.top", code: `console.log(window.top);`, expectedRule: "forbidden-parent-frame" },
      { name: "innerHTML", code: `el.innerHTML = "<b>x</b>";`, expectedRule: "forbidden-raw-html" },
      { name: "foreign import", code: `import fs from "node:fs"; export const n = fs;`, expectedRule: "disallowed-import" },
      { name: "relative import", code: `import x from "./secret"; export const y = x;`, expectedRule: "disallowed-import" },
      { name: "dynamic import", code: `const m = import("node:os");`, expectedRule: "forbidden-dynamic-import" },
    ];

    for (const sample of forbiddenSamples) {
      const res = compileWorkshopModule(sample.code);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        const rules = res.findings.map((f) => f.rule);
        expect(rules).toContain(sample.expectedRule);
      }
    }

    // Syntax error
    const badSyntax = compileWorkshopModule(`export default function( { broken`);
    expect(badSyntax.ok).toBe(false);

    // Oversized module (> MAX_MODULE_BYTES)
    const oversized = compileWorkshopModule(`export const big = "${"a".repeat(MAX_MODULE_BYTES + 10)}";`);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.code).toBe("module_too_large");

    // Multi-line allowed imports are rewritten while preserving line numbers
    const multilineSrc = [
      `import {`,
      `  h,`,
      `  kpi as makeKpi,`,
      `} from "kit";`,
      `export const markerLine = makeKpi({ label: "A", value: 1 });`,
    ].join("\n");
    const compiledMulti = compileWorkshopModule(multilineSrc);
    expect(compiledMulti.ok).toBe(true);
    if (compiledMulti.ok) {
      expect(compiledMulti.compiledJs).not.toContain('from "kit"');
      expect(compiledMulti.compiledJs).toContain("kpi: makeKpi");
      const lines = compiledMulti.compiledJs.split("\n");
      const markerIdx = lines.findIndex((l) => l.includes("markerLine"));
      expect(markerIdx).toBe(4); // Line 5 (0-based index 4) preserved!
    }
  });
});

describe("Workshop CommandRunner (409 lock, undo/redo), Reports (good_version), Signed Scripts CSP & Data Bridge", () => {
  test("enforces optimistic revision lock (409), multi-step undo/redo, cycle prevention, and reset_safe_mode", async () => {
    const created = await reqJson("POST", "/api/workshop", {
      templateId: "blank-canvas",
      title: "Mitt verksted",
    });
    expect(created.status).toBe(201);
    const ws = created.data.workshop as { id: string; revision: number };
    expect(ws.revision).toBe(1);

    // Add a block with correct expectedRevision
    const add1 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "add_block",
      expectedRevision: 1,
      payload: { nodeId: "blk-1", module: "kpi", title: "Kort 1" },
    });
    expect(add1.status).toBe(200);
    expect((add1.data.workshop as { revision: number }).revision).toBe(2);

    // Stale expectedRevision -> 409 Conflict
    const conflict = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "rename_workshop",
      expectedRevision: 1,
      payload: { title: "Stale write" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.data.code).toBe("revision_conflict");
    expect(conflict.data.currentRevision).toBe(2);

    // Second change: rename workshop
    const ren = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "rename_workshop",
      expectedRevision: 2,
      payload: { title: "Nytt navn" },
    });
    expect(ren.status).toBe(200);
    expect((ren.data.workshop as { title: string; revision: number }).title).toBe("Nytt navn");

    // Undo step 1 -> restores title, keeps blk-1
    const undo1 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "undo",
      expectedRevision: 3,
    });
    expect(undo1.status).toBe(200);
    const wsAfterUndo1 = undo1.data.workshop as {
      title: string;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
      layout: { children: unknown[] };
    };
    expect(wsAfterUndo1.title).toBe("Mitt verksted");
    expect(wsAfterUndo1.layout.children.length).toBe(1);
    expect(wsAfterUndo1.canUndo).toBe(true);
    expect(wsAfterUndo1.canRedo).toBe(true);

    // Undo step 2 -> removes blk-1
    const undo2 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "undo",
      expectedRevision: 4,
    });
    expect(undo2.status).toBe(200);
    expect((undo2.data.workshop as { layout: { children: unknown[] } }).layout.children.length).toBe(0);

    // Redo restores blk-1
    const redo1 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "redo",
      expectedRevision: 5,
    });
    expect(redo1.status).toBe(200);
    expect((redo1.data.workshop as { layout: { children: unknown[] } }).layout.children.length).toBe(1);

    // Emergency exit reset_safe_mode
    const safeRes = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "reset_safe_mode",
      expectedRevision: 6,
    });
    expect(safeRes.status).toBe(200);
    expect((safeRes.data.workshop as { safeMode: boolean }).safeMode).toBe(true);

    // Move cycle prevention, resize_split, set_props, and root removal rejection
    const c1 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "add_container",
      payload: { nodeId: "row-a", type: "row" },
    });
    expect(c1.status).toBe(200);
    const c2 = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "add_container",
      payload: { nodeId: "col-b", parentId: "row-a", type: "column" },
    });
    expect(c2.status).toBe(200);

    const cycleMove = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "move_node",
      payload: { nodeId: "row-a", toParentId: "col-b" },
    });
    expect(cycleMove.status).toBe(400);
    expect(cycleMove.data.code).toBe("invalid_move_cycle");

    const resized = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "resize_split",
      payload: { nodeId: "blk-1", size: 2.5 },
    });
    expect(resized.status).toBe(200);

    const propsSet = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "set_props",
      payload: { nodeId: "blk-1", props: { label: "Oppdatert" } },
    });
    expect(propsSet.status).toBe(200);

    const rmRoot = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
      command: "remove_node",
      payload: { nodeId: "root" },
    });
    expect(rmRoot.status).toBe(400);
    expect(rmRoot.data.code).toBe("cannot_remove_root");

    // Undo stack caps at MAX_UNDO_STEPS (50)
    for (let i = 0; i < MAX_UNDO_STEPS + 5; i++) {
      const r = await reqJson("POST", `/api/workshop/${ws.id}/commands`, {
        command: "rename_workshop",
        payload: { title: `Step ${i}` },
      });
      expect(r.status).toBe(200);
    }
    const finalWs = await reqJson("GET", `/api/workshop/${ws.id}`);
    expect((finalWs.data.workshop as { undoCount: number }).undoCount).toBe(MAX_UNDO_STEPS);
  });

  test("clones starter module, promotes good_version ONLY on zero-issue report, and serves immutable signed scripts with strict CSP", async () => {
    // Readonly starter module cannot be edited directly
    const editStarter = await reqJson("PUT", "/api/workshop/modules/kpi", {
      code: `import { defineBlock } from "workshop"; export default defineBlock({ render() {} });`,
    });
    expect(editStarter.status).toBe(403);
    expect(editStarter.data.code).toBe("readonly_module");

    // Clone starter module into editable user module with RECIPE.md
    const cloned = await reqJson("POST", "/api/workshop/modules/kpi/clone", {
      newSlug: "my-kpi",
      name: "Min KPI",
    });
    expect(cloned.status).toBe(201);
    const clonedMod = cloned.data.module as {
      slug: string;
      readonly: boolean;
      activeVersion: number;
      goodVersion: number;
      recipeMd: string;
      scriptUrl: string;
    };
    expect(clonedMod.slug).toBe("my-kpi");
    expect(clonedMod.readonly).toBe(false);
    expect(clonedMod.activeVersion).toBe(1);
    expect(clonedMod.goodVersion).toBe(1);
    expect(clonedMod.recipeMd).toContain("my-kpi");

    // Unsafe code update is rejected with 422 + CodeFindings
    const unsafePut = await reqJson("PUT", "/api/workshop/modules/my-kpi", {
      code: `import { defineBlock } from "workshop"; export default defineBlock({ render() { eval("1"); } });`,
    });
    expect(unsafePut.status).toBe(422);
    expect((unsafePut.data.findings as unknown[]).length).toBeGreaterThan(0);

    // Safe v2 code compiles -> activeVersion becomes 2, goodVersion remains 1!
    const safePut = await reqJson("PUT", "/api/workshop/modules/my-kpi", {
      code: `import { defineBlock } from "workshop";
import { clear, kpi } from "kit";
export default defineBlock({
  render(root) {
    clear(root);
    root.appendChild(kpi({ label: "Status", value: "OK", tone: "ok" }));
  }
});`,
    });
    expect(safePut.status).toBe(200);
    const v2Mod = safePut.data.module as {
      activeVersion: number;
      goodVersion: number;
      scriptUrl: string;
      contentSha256: string;
    };
    expect(v2Mod.activeVersion).toBe(2);
    expect(v2Mod.goodVersion).toBe(1);

    // Fetch immutable signed script URL -> 200 + strict sandbox CSP + immutable cache
    const scriptRes = await reqRaw("GET", v2Mod.scriptUrl);
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(scriptRes.headers.get("cache-control")).toBe(WORKSHOP_SCRIPT_CACHE_CONTROL);
    expect(scriptRes.headers.get("content-security-policy")).toBe(WORKSHOP_SCRIPT_CSP);
    expect(scriptRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(scriptRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(scriptRes.headers.get("x-workshop-content-sha256")).toBe(v2Mod.contentSha256);

    // Unsigned or tampered script URL -> 403
    const unsignedRes = await reqRaw("GET", "/api/workshop/scripts/my-kpi/2.js");
    expect(unsignedRes.status).toBe(403);
    const tamperedRes = await reqRaw("GET", "/api/workshop/scripts/my-kpi/2.js?sig=" + "0".repeat(64));
    expect(tamperedRes.status).toBe(403);

    // Create workshop using my-kpi
    const wsCreated = await reqJson("POST", "/api/workshop", {
      title: "Test WS",
      layout: {
        id: "root",
        type: "column",
        children: [{ id: "b1", type: "block", module: "my-kpi" }],
      },
    });
    const wsId = (wsCreated.data.workshop as { id: string }).id;

    // Report with design-lint issue (hex-colour) must NOT promote good_version!
    const lintReport = await reqJson("POST", `/api/workshop/${wsId}/reports`, {
      reports: [
        {
          blockId: "b1",
          moduleSlug: "my-kpi",
          moduleVersion: 2,
          ok: true,
          issues: [{ kind: "hex-colour", message: "Hardcoded hex colour" }],
        },
      ],
    });
    expect(lintReport.status).toBe(201);
    expect((lintReport.data.promotedModules as unknown[]).length).toBe(0);

    let modsRes = await reqJson("GET", "/api/workshop/modules");
    let myKpi = (modsRes.data.modules as Array<{ slug: string; goodVersion: number }>).find(
      (m) => m.slug === "my-kpi",
    )!;
    expect(myKpi.goodVersion).toBe(1);

    // Clean 0-issue report DOES promote good_version to 2!
    const cleanReport = await reqJson("POST", `/api/workshop/${wsId}/reports`, {
      reports: [
        {
          blockId: "b1",
          moduleSlug: "my-kpi",
          moduleVersion: 2,
          ok: true,
          issues: [],
        },
      ],
    });
    expect(cleanReport.status).toBe(201);
    expect(cleanReport.data.promotedModules).toEqual([{ slug: "my-kpi", goodVersion: 2 }]);

    modsRes = await reqJson("GET", "/api/workshop/modules");
    myKpi = (modsRes.data.modules as Array<{ slug: string; goodVersion: number }>).find(
      (m) => m.slug === "my-kpi",
    )!;
    expect(myKpi.goodVersion).toBe(2);

    // Upload unverified v3 and restore_good_version back to v2
    await reqJson("PUT", "/api/workshop/modules/my-kpi", {
      code: `import { defineBlock } from "workshop"; export default defineBlock({ render() {} });`,
    });
    const restoreRes = await reqJson("POST", `/api/workshop/${wsId}/commands`, {
      command: "restore_good_version",
      payload: { slug: "my-kpi" },
    });
    expect(restoreRes.status).toBe(200);
    modsRes = await reqJson("GET", "/api/workshop/modules");
    const restoredKpi = (modsRes.data.modules as Array<{ slug: string; activeVersion: number; goodVersion: number }>).find(
      (m) => m.slug === "my-kpi",
    )!;
    expect(restoredKpi.activeVersion).toBe(2);
    expect(restoredKpi.goodVersion).toBe(2);
  });

  test("serves read-only postMessage data bridge (max 12 sources, allowed in read-only mode) and exposes MCP tools", async () => {
    const wsCreated = await reqJson("POST", "/api/workshop", { templateId: "operations-overview" });
    const wsId = (wsCreated.data.workshop as { id: string }).id;

    // Works even in read-only mode!
    const dataRes = await reqJson(
      "POST",
      `/api/workshop/${wsId}/data`,
      {
        requests: [
          { id: "r1", source: "pulse.health" },
          { id: "r2", source: "pulse.wishes" },
        ],
      },
      { readOnlyFn: () => true },
    );
    expect(dataRes.status).toBe(200);
    const results = dataRes.data.results as Array<{ id: string; ok: boolean; metrics?: Record<string, unknown> }>;
    expect(results.length).toBe(2);
    expect(results[0]!.metrics?.status).toBe("healthy");
    expect(results[1]!.metrics?.openCount).toBe(3);

    // Rejects > 12 sources per call
    const thirteen = Array.from({ length: MAX_DATA_SOURCES_PER_CALL + 1 }, (_, i) => ({
      id: `r${i}`,
      source: "pulse.health",
    }));
    const overLimit = await reqJson("POST", `/api/workshop/${wsId}/data`, { requests: thirteen });
    expect(overLimit.status).toBe(400);
    expect(overLimit.data.code).toBe("too_many_sources");

    // Rejects disallowed source
    const badSrc = await reqJson("POST", `/api/workshop/${wsId}/data`, {
      requests: [{ source: "os.shell" }],
    });
    expect(badSrc.status).toBe(400);
    expect(badSrc.data.code).toBe("disallowed_source");

    // Read-only mode blocks commands
    const blockedCmd = await reqJson(
      "POST",
      `/api/workshop/${wsId}/commands`,
      { command: "rename_workshop", payload: { title: "Blocked" } },
      { readOnlyFn: () => true },
    );
    expect(blockedCmd.status).toBe(403);
    expect(blockedCmd.data.code).toBe("read_only_mode");

    // MCP tools & operations catalog
    const tools = getWorkshopMcpTools(makeOpts());
    expect(tools.map((t) => t.name)).toEqual([
      "workshop_list",
      "workshop_get",
      "workshop_command",
      "workshop_reports",
    ]);
    const listTool = await tools[0]!.handler({}, { actor: "mcp", interactive: false, via: "mcp" });
    expect(listTool.isError).toBeUndefined();
    expect((listTool.structuredContent as { workshops: unknown[] }).workshops.length).toBe(1);

    const ops = getWorkshopOperations(makeOpts());
    expect(ops.length).toBeGreaterThanOrEqual(5);
  });
});
