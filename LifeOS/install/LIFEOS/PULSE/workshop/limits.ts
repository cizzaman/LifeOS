/**
 * Single source of truth for all Workshop sandbox, layout tree, compiler,
 * data-bridge, undo/redo, and render-report limits (`F-126`).
 *
 * Every runtime validator (`workshop-commands.ts`, `workshop-compiler.ts`,
 * `modules/workshop.ts`), typed SDK (`workshop.d.ts`), and guide (`GUIDE.md`)
 * MUST agree with these exact constants. Enforced by the bounds parity test in
 * `modules/workshop.test.ts`.
 */

export const MAX_TREE_DEPTH = 6;
export const MAX_NODES = 60;
export const MAX_BLOCKS = 24;
export const MAX_CHILDREN_PER_NODE = 12;
export const MAX_LAYOUT_BYTES = 65_536;
export const MAX_PROPS_BYTES = 8_192;
export const MAX_MODULE_BYTES = 65_536;
export const MAX_RECIPE_BYTES = 16_384;
export const MAX_DATA_SOURCES_PER_CALL = 12;
export const MAX_UNDO_STEPS = 50;
export const MAX_REPORTS_PER_REQUEST = 30;
export const MAX_REPORTS_RETAINED = 100;
export const REPORT_RETENTION_DAYS = 14;
export const EMERGENCY_RESET_SHORTCUT = "ctrl+alt+shift+r";

export interface WorkshopLimitsConfig {
  readonly MAX_TREE_DEPTH: number;
  readonly MAX_NODES: number;
  readonly MAX_BLOCKS: number;
  readonly MAX_CHILDREN_PER_NODE: number;
  readonly MAX_LAYOUT_BYTES: number;
  readonly MAX_PROPS_BYTES: number;
  readonly MAX_MODULE_BYTES: number;
  readonly MAX_RECIPE_BYTES: number;
  readonly MAX_DATA_SOURCES_PER_CALL: number;
  readonly MAX_UNDO_STEPS: number;
  readonly MAX_REPORTS_PER_REQUEST: number;
  readonly MAX_REPORTS_RETAINED: number;
  readonly REPORT_RETENTION_DAYS: number;
  readonly EMERGENCY_RESET_SHORTCUT: string;
}

export const WORKSHOP_LIMITS: WorkshopLimitsConfig = Object.freeze({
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
