/**
 * Unified Workshop Layout Validator, `CommandCatalog`, and Transactional
 * `CommandRunner` (`F-123`, `F-127`).
 *
 * All tree bounds are imported from `../workshop/limits.ts` (enforced by parity test).
 * Every mutation executes inside SQLite `BEGIN IMMEDIATE` with:
 *   - Optimistic revision lock (`expectedRevision` -> `409 Conflict` on mismatch)
 *   - Multi-step `undo` / `redo` stack bounded by `MAX_UNDO_STEPS`
 *   - Immutable emergency exit command (`reset_safe_mode`)
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  MAX_BLOCKS,
  MAX_CHILDREN_PER_NODE,
  MAX_LAYOUT_BYTES,
  MAX_NODES,
  MAX_PROPS_BYTES,
  MAX_RECIPE_BYTES,
  MAX_TREE_DEPTH,
  MAX_UNDO_STEPS,
} from "../workshop/limits";
import { buildClonedModuleRecipe } from "../workshop/starter-modules";
import { compileWorkshopModule, type CodeFinding } from "./workshop-compiler";

export type WorkshopContainerType = "row" | "column" | "stack";

export interface WorkshopBlockNode {
  id: string;
  type: "block";
  module: string;
  title?: string;
  size?: number;
  props?: Record<string, unknown>;
}

export interface WorkshopContainerNode {
  id: string;
  type: WorkshopContainerType;
  size?: number;
  children: WorkshopNode[];
}

export type WorkshopNode = WorkshopContainerNode | WorkshopBlockNode;

export interface WorkshopHistorySnapshot {
  title: string;
  description: string | null;
  layout: WorkshopNode;
  at: string;
  label: string;
}

export interface WorkshopHistoryState {
  undo: WorkshopHistorySnapshot[];
  redo: WorkshopHistorySnapshot[];
}

export const WORKSHOP_COMMAND_CATALOG = [
  "add_block",
  "add_container",
  "remove_node",
  "move_node",
  "resize_split",
  "set_props",
  "clone_module",
  "update_module_code",
  "rename_workshop",
  "restore_good_version",
  "undo",
  "redo",
  "reset_safe_mode",
] as const;

export type WorkshopCommandName = (typeof WORKSHOP_COMMAND_CATALOG)[number];

export interface WorkshopCommandInput {
  command: WorkshopCommandName | string;
  expectedRevision?: number;
  payload?: Record<string, unknown>;
  /** Shorthand: callers may place command fields at top-level or inside `payload`. */
  [key: string]: unknown;
}

export interface LayoutStats {
  depth: number;
  nodes: number;
  blocks: number;
  bytes: number;
}

export type LayoutValidationResult =
  | { ok: true; stats: LayoutStats; layout: WorkshopNode }
  | { ok: false; code: string; message: string };

const CONTAINER_TYPES = new Set<string>(["row", "column", "stack"]);
const NODE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const MODULE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function makeNodeId(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

/**
 * Validates a Workshop layout tree strictly against all constants in `workshop/limits.ts`.
 */
export function validateWorkshopLayout(raw: unknown): LayoutValidationResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, code: "invalid_layout", message: "Layout root must be an object." };
  }

  const serialized = JSON.stringify(raw);
  const bytes = Buffer.byteLength(serialized, "utf-8");
  if (bytes > MAX_LAYOUT_BYTES) {
    return {
      ok: false,
      code: "layout_too_large",
      message: `Layout exceeds MAX_LAYOUT_BYTES (${MAX_LAYOUT_BYTES} bytes, got ${bytes}).`,
    };
  }

  const seenIds = new Set<string>();
  let totalNodes = 0;
  let totalBlocks = 0;
  let maxDepth = 0;

  function walk(node: unknown, depth: number): { ok: true; clean: WorkshopNode } | { ok: false; code: string; message: string } {
    if (depth > MAX_TREE_DEPTH) {
      return {
        ok: false,
        code: "max_depth_exceeded",
        message: `Layout tree depth exceeds MAX_TREE_DEPTH (${MAX_TREE_DEPTH}).`,
      };
    }
    if (depth > maxDepth) maxDepth = depth;

    if (!isPlainRecord(node)) {
      return { ok: false, code: "invalid_node", message: "Every layout node must be an object." };
    }

    totalNodes++;
    if (totalNodes > MAX_NODES) {
      return {
        ok: false,
        code: "max_nodes_exceeded",
        message: `Layout exceeds MAX_NODES (${MAX_NODES}).`,
      };
    }

    const id = typeof node.id === "string" ? node.id.trim() : "";
    if (!id || !NODE_ID_RE.test(id)) {
      return { ok: false, code: "invalid_node_id", message: `Invalid node id '${id}'.` };
    }
    if (seenIds.has(id)) {
      return { ok: false, code: "duplicate_node_id", message: `Duplicate node id '${id}'.` };
    }
    seenIds.add(id);

    let size: number | undefined;
    if (node.size !== undefined) {
      const n = Number(node.size);
      if (!Number.isFinite(n) || n <= 0 || n > 100) {
        return { ok: false, code: "invalid_size", message: `Node '${id}' size must be between 0 and 100.` };
      }
      size = Math.round(n * 100) / 100;
    }

    if (node.type === "block") {
      totalBlocks++;
      if (totalBlocks > MAX_BLOCKS) {
        return {
          ok: false,
          code: "max_blocks_exceeded",
          message: `Layout exceeds MAX_BLOCKS (${MAX_BLOCKS}).`,
        };
      }

      const mod = typeof node.module === "string" ? node.module.trim() : "";
      if (!mod || !MODULE_SLUG_RE.test(mod)) {
        return {
          ok: false,
          code: "invalid_module_slug",
          message: `Block '${id}' has invalid module slug '${mod}'.`,
        };
      }

      let props: Record<string, unknown> | undefined;
      if (node.props !== undefined) {
        if (!isPlainRecord(node.props)) {
          return { ok: false, code: "invalid_props", message: `Block '${id}' props must be an object.` };
        }
        const propBytes = Buffer.byteLength(JSON.stringify(node.props), "utf-8");
        if (propBytes > MAX_PROPS_BYTES) {
          return {
            ok: false,
            code: "props_too_large",
            message: `Block '${id}' props exceed MAX_PROPS_BYTES (${MAX_PROPS_BYTES}).`,
          };
        }
        props = JSON.parse(JSON.stringify(node.props)) as Record<string, unknown>;
      }

      const title =
        typeof node.title === "string" && node.title.trim()
          ? node.title.trim().slice(0, 120)
          : undefined;

      return {
        ok: true,
        clean: {
          id,
          type: "block",
          module: mod,
          ...(title ? { title } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(props ? { props } : {}),
        },
      };
    }

    if (typeof node.type === "string" && CONTAINER_TYPES.has(node.type)) {
      const rawChildren = Array.isArray(node.children) ? node.children : [];
      if (rawChildren.length > MAX_CHILDREN_PER_NODE) {
        return {
          ok: false,
          code: "max_children_exceeded",
          message: `Container '${id}' exceeds MAX_CHILDREN_PER_NODE (${MAX_CHILDREN_PER_NODE}).`,
        };
      }

      const children: WorkshopNode[] = [];
      for (const rawChild of rawChildren) {
        const res = walk(rawChild, depth + 1);
        if (!res.ok) return res;
        children.push(res.clean);
      }

      return {
        ok: true,
        clean: {
          id,
          type: node.type as WorkshopContainerType,
          ...(size !== undefined ? { size } : {}),
          children,
        },
      };
    }

    return {
      ok: false,
      code: "invalid_node_type",
      message: `Unknown layout node type '${String(node.type ?? "")}'.`,
    };
  }

  const rootRes = walk(raw, 1);
  if (!rootRes.ok) return rootRes;

  return {
    ok: true,
    layout: rootRes.clean,
    stats: {
      depth: maxDepth,
      nodes: totalNodes,
      blocks: totalBlocks,
      bytes: Buffer.byteLength(JSON.stringify(rootRes.clean), "utf-8"),
    },
  };
}

// ── Tree Helpers ─────────────────────────────────────────────────────────────

function findNode(root: WorkshopNode, targetId: string): WorkshopNode | null {
  if (root.id === targetId) return root;
  if (root.type === "block") return null;
  for (const child of root.children) {
    const found = findNode(child, targetId);
    if (found) return found;
  }
  return null;
}

function findParentAndIndex(
  root: WorkshopNode,
  targetId: string,
): { parent: WorkshopContainerNode; index: number } | null {
  if (root.type === "block") return null;
  for (let i = 0; i < root.children.length; i++) {
    const child = root.children[i]!;
    if (child.id === targetId) {
      return { parent: root, index: i };
    }
    const nested = findParentAndIndex(child, targetId);
    if (nested) return nested;
  }
  return null;
}

function containsNodeId(subtree: WorkshopNode, targetId: string): boolean {
  return findNode(subtree, targetId) !== null;
}

export function collectModuleSlugs(root: WorkshopNode, out = new Set<string>()): Set<string> {
  if (root.type === "block") {
    out.add(root.module);
    return out;
  }
  for (const child of root.children) {
    collectModuleSlugs(child, out);
  }
  return out;
}

function parseHistory(raw: string | null): WorkshopHistoryState {
  if (!raw) return { undo: [], redo: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<WorkshopHistoryState>;
    return {
      undo: Array.isArray(parsed.undo) ? parsed.undo.slice(-MAX_UNDO_STEPS) : [],
      redo: Array.isArray(parsed.redo) ? parsed.redo.slice(-MAX_UNDO_STEPS) : [],
    };
  } catch {
    return { undo: [], redo: [] };
  }
}

function pushUndoSnapshot(
  history: WorkshopHistoryState,
  snapshot: WorkshopHistorySnapshot,
): WorkshopHistoryState {
  const nextUndo = [...history.undo, snapshot];
  if (nextUndo.length > MAX_UNDO_STEPS) {
    nextUndo.splice(0, nextUndo.length - MAX_UNDO_STEPS);
  }
  return { undo: nextUndo, redo: [] };
}

export interface WorkshopDbRow {
  id: string;
  title: string;
  description: string | null;
  layout_json: string;
  revision: number;
  safe_mode: number;
  history_json: string;
  created_at: string;
  updated_at: string;
}

export type CommandRunResult =
  | {
      ok: true;
      workshop: WorkshopDbRow;
      command: WorkshopCommandName;
      effect: Record<string, unknown>;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      extra?: Record<string, unknown>;
      findings?: CodeFinding[];
    };

function mergeArgs(input: WorkshopCommandInput): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === "command" || k === "expectedRevision" || k === "payload") continue;
    base[k] = v;
  }
  if (isPlainRecord(input.payload)) {
    Object.assign(base, input.payload);
  }
  return base;
}

/**
 * Executes a single Workshop command atomically inside `BEGIN IMMEDIATE`,
 * checking optimistic `expectedRevision` (`409 Conflict` on mismatch) and
 * maintaining bounded `undo`/`redo` history (`MAX_UNDO_STEPS`).
 */
export function runWorkshopCommandInDb(
  db: Database,
  workshopId: string,
  input: WorkshopCommandInput,
  nowIso: string,
): CommandRunResult {
  const cmdName = String(input.command ?? "").trim() as WorkshopCommandName;
  if (!(WORKSHOP_COMMAND_CATALOG as readonly string[]).includes(cmdName)) {
    return {
      ok: false,
      status: 400,
      code: "unknown_command",
      message: `Unknown workshop command '${cmdName}'.`,
    };
  }

  const args = mergeArgs(input);

  db.exec("BEGIN IMMEDIATE;");
  try {
    const row = db
      .query(
        `SELECT id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at
         FROM workshops WHERE id = ?`,
      )
      .get(workshopId) as WorkshopDbRow | null;

    if (!row) {
      db.exec("ROLLBACK;");
      return { ok: false, status: 404, code: "not_found", message: "Workshop not found." };
    }

    // Optimistic lock check (always enforced if expectedRevision is provided)
    if (input.expectedRevision !== undefined && input.expectedRevision !== null) {
      const expected = Number(input.expectedRevision);
      if (!Number.isInteger(expected) || expected !== row.revision) {
        db.exec("ROLLBACK;");
        return {
          ok: false,
          status: 409,
          code: "revision_conflict",
          message: `Revision conflict: expected ${String(input.expectedRevision)}, current revision is ${row.revision}.`,
          extra: {
            expectedRevision: input.expectedRevision,
            currentRevision: row.revision,
          },
        };
      }
    }

    const currentLayout = JSON.parse(row.layout_json) as WorkshopNode;
    let history = parseHistory(row.history_json);
    let nextTitle = row.title;
    let nextDesc = row.description;
    let nextLayout = JSON.parse(row.layout_json) as WorkshopNode;
    let nextSafeMode = row.safe_mode;
    let recordUndo = false;
    let effect: Record<string, unknown> = {};

    switch (cmdName) {
      case "add_block": {
        const modSlug = typeof args.module === "string" ? args.module.trim() : "";
        if (!modSlug || !MODULE_SLUG_RE.test(modSlug)) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "invalid_module_slug", message: "Valid module slug is required." };
        }
        const modExists = db.query("SELECT slug, default_props_json FROM workshop_modules WHERE slug = ?").get(modSlug) as
          | { slug: string; default_props_json: string | null }
          | null;
        if (!modExists) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "module_not_found", message: `Module '${modSlug}' not found.` };
        }

        const parentId = typeof args.parentId === "string" && args.parentId.trim() ? args.parentId.trim() : nextLayout.id;
        const parentNode = findNode(nextLayout, parentId);
        if (!parentNode || parentNode.type === "block") {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "parent_not_found", message: `Container '${parentId}' not found.` };
        }

        const nodeId = typeof args.nodeId === "string" && args.nodeId.trim() ? args.nodeId.trim() : makeNodeId("blk");
        const defaultProps = modExists.default_props_json
          ? (JSON.parse(modExists.default_props_json) as Record<string, unknown>)
          : undefined;
        const blockProps = isPlainRecord(args.props) ? args.props : defaultProps;
        const newBlock: WorkshopBlockNode = {
          id: nodeId,
          type: "block",
          module: modSlug,
          ...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(typeof args.size === "number" ? { size: args.size } : {}),
          ...(blockProps ? { props: blockProps } : {}),
        };

        const insertIdx =
          typeof args.index === "number" && Number.isInteger(args.index)
            ? Math.max(0, Math.min(parentNode.children.length, args.index))
            : parentNode.children.length;
        parentNode.children.splice(insertIdx, 0, newBlock);
        recordUndo = true;
        effect = { addedNodeId: nodeId, parentId, module: modSlug };
        break;
      }

      case "add_container": {
        const containerType = typeof args.type === "string" ? args.type.trim() : "row";
        if (!CONTAINER_TYPES.has(containerType)) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "invalid_container_type", message: "Container type must be row, column, or stack." };
        }
        const parentId = typeof args.parentId === "string" && args.parentId.trim() ? args.parentId.trim() : nextLayout.id;
        const parentNode = findNode(nextLayout, parentId);
        if (!parentNode || parentNode.type === "block") {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "parent_not_found", message: `Container '${parentId}' not found.` };
        }
        const nodeId = typeof args.nodeId === "string" && args.nodeId.trim() ? args.nodeId.trim() : makeNodeId(containerType);
        const newContainer: WorkshopContainerNode = {
          id: nodeId,
          type: containerType as WorkshopContainerType,
          ...(typeof args.size === "number" ? { size: args.size } : {}),
          children: [],
        };
        const insertIdx =
          typeof args.index === "number" && Number.isInteger(args.index)
            ? Math.max(0, Math.min(parentNode.children.length, args.index))
            : parentNode.children.length;
        parentNode.children.splice(insertIdx, 0, newContainer);
        recordUndo = true;
        effect = { addedNodeId: nodeId, parentId, type: containerType };
        break;
      }

      case "remove_node": {
        const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
        if (!nodeId || nodeId === nextLayout.id) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "cannot_remove_root", message: "Cannot remove root container." };
        }
        const loc = findParentAndIndex(nextLayout, nodeId);
        if (!loc) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "node_not_found", message: `Node '${nodeId}' not found.` };
        }
        loc.parent.children.splice(loc.index, 1);
        recordUndo = true;
        effect = { removedNodeId: nodeId };
        break;
      }

      case "move_node": {
        const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
        const toParentId = typeof args.toParentId === "string" ? args.toParentId.trim() : "";
        if (!nodeId || nodeId === nextLayout.id) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "cannot_move_root", message: "Cannot move root container." };
        }
        const loc = findParentAndIndex(nextLayout, nodeId);
        if (!loc) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "node_not_found", message: `Node '${nodeId}' not found.` };
        }
        const moving = loc.parent.children[loc.index]!;
        if (containsNodeId(moving, toParentId)) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 400,
            code: "invalid_move_cycle",
            message: "Cannot move a container inside itself or its descendant.",
          };
        }
        const targetParent = findNode(nextLayout, toParentId);
        if (!targetParent || targetParent.type === "block") {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "parent_not_found", message: `Target container '${toParentId}' not found.` };
        }
        loc.parent.children.splice(loc.index, 1);
        const toIndex =
          typeof args.toIndex === "number" && Number.isInteger(args.toIndex)
            ? Math.max(0, Math.min(targetParent.children.length, args.toIndex))
            : targetParent.children.length;
        targetParent.children.splice(toIndex, 0, moving);
        recordUndo = true;
        effect = { movedNodeId: nodeId, toParentId, toIndex };
        break;
      }

      case "resize_split": {
        if (typeof args.nodeId === "string" && args.nodeId.trim()) {
          const node = findNode(nextLayout, args.nodeId.trim());
          if (!node) {
            db.exec("ROLLBACK;");
            return { ok: false, status: 404, code: "node_not_found", message: `Node '${args.nodeId}' not found.` };
          }
          const size = Number(args.size);
          if (!Number.isFinite(size) || size <= 0 || size > 100) {
            db.exec("ROLLBACK;");
            return { ok: false, status: 400, code: "invalid_size", message: "size must be between 0 and 100." };
          }
          node.size = Math.round(size * 100) / 100;
          recordUndo = true;
          effect = { resizedNodeId: node.id, size: node.size };
        } else if (typeof args.parentId === "string" && Array.isArray(args.sizes)) {
          const parent = findNode(nextLayout, args.parentId.trim());
          if (!parent || parent.type === "block") {
            db.exec("ROLLBACK;");
            return { ok: false, status: 404, code: "parent_not_found", message: `Container '${args.parentId}' not found.` };
          }
          if (args.sizes.length !== parent.children.length) {
            db.exec("ROLLBACK;");
            return { ok: false, status: 400, code: "size_length_mismatch", message: "sizes length must match container children." };
          }
          for (let i = 0; i < parent.children.length; i++) {
            const s = Number(args.sizes[i]);
            if (!Number.isFinite(s) || s <= 0 || s > 100) {
              db.exec("ROLLBACK;");
              return { ok: false, status: 400, code: "invalid_size", message: "Each size must be between 0 and 100." };
            }
            parent.children[i]!.size = Math.round(s * 100) / 100;
          }
          recordUndo = true;
          effect = { resizedParentId: parent.id, sizes: args.sizes };
        } else {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "invalid_resize", message: "Provide nodeId+size or parentId+sizes." };
        }
        break;
      }

      case "set_props": {
        const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
        const node = nodeId ? findNode(nextLayout, nodeId) : null;
        if (!node || node.type !== "block") {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "block_not_found", message: `Block '${nodeId}' not found.` };
        }
        if (args.props !== undefined) {
          if (!isPlainRecord(args.props)) {
            db.exec("ROLLBACK;");
            return { ok: false, status: 400, code: "invalid_props", message: "props must be an object." };
          }
          node.props = args.merge === false ? { ...args.props } : { ...(node.props ?? {}), ...args.props };
        }
        if (typeof args.title === "string") {
          node.title = args.title.trim().slice(0, 120) || undefined;
        }
        recordUndo = true;
        effect = { nodeId: node.id };
        break;
      }

      case "clone_module": {
        const sourceSlug = typeof args.sourceSlug === "string" ? args.sourceSlug.trim() : "";
        const newSlug = typeof args.newSlug === "string" ? args.newSlug.trim().toLowerCase() : "";
        if (!MODULE_SLUG_RE.test(newSlug)) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "invalid_module_slug", message: `Invalid newSlug '${newSlug}'.` };
        }
        const sourceMod = db
          .query(
            `SELECT slug, name, description, active_version, recipe_md, default_props_json
             FROM workshop_modules WHERE slug = ?`,
          )
          .get(sourceSlug) as {
          slug: string;
          name: string;
          description: string | null;
          active_version: number;
          recipe_md: string | null;
          default_props_json: string | null;
        } | null;
        if (!sourceMod) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "module_not_found", message: `Source module '${sourceSlug}' not found.` };
        }
        const existingTarget = db.query("SELECT slug FROM workshop_modules WHERE slug = ?").get(newSlug);
        if (existingTarget) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 409, code: "module_exists", message: `Module '${newSlug}' already exists.` };
        }
        const verRow = db
          .query(
            `SELECT source_ts, compiled_js, content_sha256
             FROM workshop_module_versions
             WHERE module_slug = ? AND version = ?`,
          )
          .get(sourceSlug, sourceMod.active_version) as {
          source_ts: string;
          compiled_js: string;
          content_sha256: string;
        };
        const newName =
          typeof args.name === "string" && args.name.trim()
            ? args.name.trim().slice(0, 80)
            : `${sourceMod.name} (egendefinert)`;
        const recipeMd = buildClonedModuleRecipe(
          { slug: sourceMod.slug, name: sourceMod.name, recipeMd: sourceMod.recipe_md },
          newSlug,
          newName,
        );

        db.query(
          `INSERT INTO workshop_modules
             (slug, name, description, readonly, active_version, good_version, recipe_md, default_props_json, cloned_from, created_at, updated_at)
           VALUES (?, ?, ?, 0, 1, 1, ?, ?, ?, ?, ?)`,
        ).run(
          newSlug,
          newName,
          sourceMod.description,
          recipeMd,
          sourceMod.default_props_json,
          sourceSlug,
          nowIso,
          nowIso,
        );
        db.query(
          `INSERT INTO workshop_module_versions
             (module_slug, version, source_ts, compiled_js, content_sha256, findings_json, created_at)
           VALUES (?, 1, ?, ?, ?, '[]', ?)`,
        ).run(newSlug, verRow.source_ts, verRow.compiled_js, verRow.content_sha256, nowIso);

        effect = { clonedFrom: sourceSlug, slug: newSlug, version: 1 };
        break;
      }

      case "update_module_code": {
        const slug = typeof args.slug === "string" ? args.slug.trim() : "";
        const code = typeof args.code === "string" ? args.code : "";
        const modRow = db
          .query("SELECT slug, readonly, active_version, good_version FROM workshop_modules WHERE slug = ?")
          .get(slug) as {
          slug: string;
          readonly: number;
          active_version: number;
          good_version: number | null;
        } | null;
        if (!modRow) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 404, code: "module_not_found", message: `Module '${slug}' not found.` };
        }
        if (modRow.readonly === 1) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 403,
            code: "readonly_module",
            message: `Starter module '${slug}' is read-only. Clone it first.`,
          };
        }
        if (typeof args.recipe === "string" && Buffer.byteLength(args.recipe, "utf-8") > MAX_RECIPE_BYTES) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 400,
            code: "recipe_too_large",
            message: `RECIPE.md exceeds MAX_RECIPE_BYTES (${MAX_RECIPE_BYTES}).`,
          };
        }

        const compiled = compileWorkshopModule(code);
        if (!compiled.ok) {
          db.exec("ROLLBACK;");
          return {
            ok: false,
            status: 422,
            code: compiled.code,
            message: compiled.message,
            findings: compiled.findings,
          };
        }

        const nextVer = modRow.active_version + 1;
        db.query(
          `INSERT INTO workshop_module_versions
             (module_slug, version, source_ts, compiled_js, content_sha256, findings_json, created_at)
           VALUES (?, ?, ?, ?, ?, '[]', ?)`,
        ).run(slug, nextVer, code, compiled.compiledJs, compiled.contentSha256, nowIso);

        if (typeof args.recipe === "string") {
          db.query(
            `UPDATE workshop_modules SET active_version = ?, recipe_md = ?, updated_at = ? WHERE slug = ?`,
          ).run(nextVer, args.recipe, nowIso, slug);
        } else {
          db.query(
            `UPDATE workshop_modules SET active_version = ?, updated_at = ? WHERE slug = ?`,
          ).run(nextVer, nowIso, slug);
        }

        // Note: good_version is NOT promoted here; only a clean 0-issue report promotes good_version!
        effect = {
          slug,
          version: nextVer,
          goodVersion: modRow.good_version,
          contentSha256: compiled.contentSha256,
        };
        break;
      }

      case "rename_workshop": {
        const title = typeof args.title === "string" ? args.title.trim().slice(0, 120) : "";
        if (!title) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 400, code: "missing_title", message: "Workshop title is required." };
        }
        nextTitle = title;
        if (args.description !== undefined) {
          nextDesc = args.description === null ? null : String(args.description).trim().slice(0, 1000) || null;
        }
        recordUndo = true;
        effect = { title: nextTitle };
        break;
      }

      case "restore_good_version": {
        const targetSlugs: string[] = [];
        if (typeof args.slug === "string" && args.slug.trim()) {
          targetSlugs.push(args.slug.trim());
        } else if (typeof args.nodeId === "string" && args.nodeId.trim()) {
          const n = findNode(nextLayout, args.nodeId.trim());
          if (!n || n.type !== "block") {
            db.exec("ROLLBACK;");
            return { ok: false, status: 404, code: "block_not_found", message: `Block '${args.nodeId}' not found.` };
          }
          targetSlugs.push(n.module);
        } else {
          targetSlugs.push(...Array.from(collectModuleSlugs(nextLayout)));
        }

        const restored: Array<{ slug: string; fromVersion: number; restoredVersion: number }> = [];
        for (const slug of targetSlugs) {
          const modRow = db
            .query("SELECT slug, active_version, good_version FROM workshop_modules WHERE slug = ?")
            .get(slug) as { slug: string; active_version: number; good_version: number | null } | null;
          if (!modRow) {
            db.exec("ROLLBACK;");
            return { ok: false, status: 404, code: "module_not_found", message: `Module '${slug}' not found.` };
          }
          if (!modRow.good_version) {
            db.exec("ROLLBACK;");
            return {
              ok: false,
              status: 409,
              code: "no_good_version",
              message: `Module '${slug}' has no verified good_version yet.`,
            };
          }
          if (modRow.active_version !== modRow.good_version) {
            db.query("UPDATE workshop_modules SET active_version = ?, updated_at = ? WHERE slug = ?").run(
              modRow.good_version,
              nowIso,
              slug,
            );
            restored.push({
              slug,
              fromVersion: modRow.active_version,
              restoredVersion: modRow.good_version,
            });
          }
        }
        effect = { restored };
        break;
      }

      case "undo": {
        if (history.undo.length === 0) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 409, code: "nothing_to_undo", message: "Undo stack is empty." };
        }
        const prev = history.undo[history.undo.length - 1]!;
        const remainingUndo = history.undo.slice(0, -1);
        const nextRedo = [
          ...history.redo,
          {
            title: row.title,
            description: row.description,
            layout: currentLayout,
            at: nowIso,
            label: "redo",
          },
        ].slice(-MAX_UNDO_STEPS);
        history = { undo: remainingUndo, redo: nextRedo };
        nextTitle = prev.title;
        nextDesc = prev.description;
        nextLayout = prev.layout;
        effect = { undone: prev.label, undoRemaining: remainingUndo.length, redoAvailable: nextRedo.length };
        break;
      }

      case "redo": {
        if (history.redo.length === 0) {
          db.exec("ROLLBACK;");
          return { ok: false, status: 409, code: "nothing_to_redo", message: "Redo stack is empty." };
        }
        const nextSnap = history.redo[history.redo.length - 1]!;
        const remainingRedo = history.redo.slice(0, -1);
        const nextUndo = [
          ...history.undo,
          {
            title: row.title,
            description: row.description,
            layout: currentLayout,
            at: nowIso,
            label: "undo",
          },
        ].slice(-MAX_UNDO_STEPS);
        history = { undo: nextUndo, redo: remainingRedo };
        nextTitle = nextSnap.title;
        nextDesc = nextSnap.description;
        nextLayout = nextSnap.layout;
        effect = { redone: nextSnap.label, undoAvailable: nextUndo.length, redoRemaining: remainingRedo.length };
        break;
      }

      case "reset_safe_mode": {
        // Immutable emergency exit: toggle/enable safe mode without requiring iframe interaction
        const enableSafe = args.enabled === undefined ? true : Boolean(args.enabled);
        nextSafeMode = enableSafe ? 1 : 0;
        effect = { safeMode: enableSafe };
        break;
      }
    }

    // Validate final layout against ALL limits from workshop/limits.ts
    const valid = validateWorkshopLayout(nextLayout);
    if (!valid.ok) {
      db.exec("ROLLBACK;");
      return { ok: false, status: 400, code: valid.code, message: valid.message };
    }

    if (recordUndo) {
      history = pushUndoSnapshot(history, {
        title: row.title,
        description: row.description,
        layout: currentLayout,
        at: nowIso,
        label: cmdName,
      });
    }

    const nextRevision = row.revision + 1;
    db.query(
      `UPDATE workshops
       SET title = ?, description = ?, layout_json = ?, revision = ?, safe_mode = ?, history_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextTitle,
      nextDesc,
      JSON.stringify(valid.layout),
      nextRevision,
      nextSafeMode,
      JSON.stringify(history),
      nowIso,
      workshopId,
    );

    const updated = db
      .query(
        `SELECT id, title, description, layout_json, revision, safe_mode, history_json, created_at, updated_at
         FROM workshops WHERE id = ?`,
      )
      .get(workshopId) as WorkshopDbRow;

    db.exec("COMMIT;");
    return {
      ok: true,
      workshop: updated,
      command: cmdName,
      effect,
    };
  } catch (err) {
    try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
    throw err;
  }
}
