/**
 * Pure, DOM-free keyboard shortcut engine for LifeOS Pulse (F-068 - F-076).
 *
 * All core predicates and action resolution operate on lightweight duck-typed
 * event/target descriptors so unit tests exercise every branch deterministically
 * without a browser DOM.
 */

export const GO_CHORD_TIMEOUT_MS = 2000;

/**
 * Exact 12 text-editable HTML <input> types.
 * Non-text inputs (checkbox, radio, button, submit, reset, range, file, color,
 * image, hidden) are deliberately excluded so single-key shortcuts remain usable
 * after toggling row checkboxes or adjusting sliders.
 */
export const EDITABLE_INPUT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "month",
  "week",
  "time",
  "datetime-local",
]);

export interface EditableTargetLike {
  tagName?: string | null;
  type?: string | null;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export type OpenDialogKind = "search" | "ask" | "shortcuts" | "other" | null;

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: EditableTargetLike | EventTarget | null;
  getModifierState?: (key: "AltGraph") => boolean;
}

export interface ShortcutEngineState {
  openDialog: OpenDialogKind;
  gArmed: boolean;
  hasPageSearch: boolean;
  isFocusedInPageSearch: boolean;
  hasTablist: boolean;
  tabCount: number;
  hasRows: boolean;
  hasSelectedRow: boolean;
  hasRowLink: boolean;
  hasRowCheckbox: boolean;
  hasSwitcher: boolean;
  hasNewButton: boolean;
  hasPeriodSteps: boolean;
  goRoutes: Readonly<Record<string, string>>;
}

export type EscapeStep =
  | "close-dialog"
  | "cancel-go"
  | "blur-page-search"
  | "clear-row";

export type ShortcutAction =
  | { type: "noop" }
  | { type: "toggle-sidebar" }
  | { type: "open-palette" }
  | { type: "open-ask"; withContext: boolean }
  | { type: "toggle-shortcuts" }
  | { type: "focus-page-search" }
  | { type: "open-palette-from-slash" }
  | { type: "select-tab-index"; index: number }
  | { type: "step-tab"; delta: -1 | 1 }
  | { type: "move-row"; delta: -1 | 1 }
  | { type: "open-row"; newTab: boolean }
  | { type: "toggle-row-checkbox" }
  | { type: "ask-about-row" }
  | { type: "focus-switcher" }
  | { type: "click-new" }
  | { type: "step-period"; delta: -1 | 1 }
  | { type: "arm-go" }
  | { type: "go-navigate"; key: string; href: string }
  | { type: "cancel-go" }
  | { type: "escape"; step: EscapeStep };

const CONTENT_EDITABLE_SELECTOR =
  "[contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']";

function asTargetLike(target: unknown): EditableTargetLike | null {
  if (!target || typeof target !== "object") return null;
  return target as EditableTargetLike;
}

/**
 * Returns true if the target is one of the 12 writable `<input>` types, a
 * `<textarea>`, or a `contentEditable` element/descendant.
 * Returns false for checkbox, radio, button, submit, range, select, links, etc.
 */
export function isEditableTarget(target: unknown): boolean {
  const el = asTargetLike(target);
  if (!el) return false;

  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce !== null) {
      const normalized = ce.trim().toLowerCase();
      if (normalized === "" || normalized === "true" || normalized === "plaintext-only") {
        return true;
      }
    }
  }
  if (typeof el.closest === "function" && el.closest(CONTENT_EDITABLE_SELECTOR)) {
    return true;
  }

  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return true;

  if (tag === "INPUT") {
    const attrType = typeof el.getAttribute === "function" ? el.getAttribute("type") : null;
    const rawType = (attrType ?? el.type ?? "text").trim().toLowerCase() || "text";
    return EDITABLE_INPUT_TYPES.has(rawType);
  }

  return false;
}

/** Returns true when focus is on a native `<select>` element (preserves typeahead). */
export function isSelectTarget(target: unknown): boolean {
  const el = asTargetLike(target);
  if (!el || typeof el.tagName !== "string") return false;
  return el.tagName.toUpperCase() === "SELECT";
}

/** Guards against AltGr (Ctrl+Alt on European/Norwegian keyboards). */
export function isAltGrEvent(event: ShortcutKeyEventLike): boolean {
  if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
    return true;
  }
  return Boolean(event.ctrlKey && event.altKey);
}

/** Detects whether a modal dialog or shell overlay is currently open in the DOM. */
export function detectOpenDialog(doc?: Document | null): OpenDialogKind {
  const root = doc ?? (typeof document !== "undefined" ? document : null);
  if (!root || typeof root.querySelector !== "function") return null;

  // Nested overlays (TechDetailsModal, ConfirmDialog, native <dialog>) sit above shell panels
  if (root.querySelector("[data-tech-modal], [data-confirm-dialog], dialog[open]")) {
    return "other";
  }
  if (root.querySelector("[data-palette-root]")) return "search";
  if (root.querySelector("[data-ask-panel]")) return "ask";
  if (root.querySelector("[data-shortcuts-modal]")) return "shortcuts";
  if (
    root.querySelector(
      "[role='dialog'][aria-modal='true'], [role='alertdialog'][aria-modal='true']",
    )
  ) {
    return "other";
  }
  return null;
}

/** Returns true when any dialog or overlay is open. */
export function hasOpenDialog(doc?: Document | null): boolean {
  return detectOpenDialog(doc) !== null;
}

export function createEmptyShortcutState(
  overrides?: Partial<ShortcutEngineState>,
): ShortcutEngineState {
  return {
    openDialog: null,
    gArmed: false,
    hasPageSearch: false,
    isFocusedInPageSearch: false,
    hasTablist: false,
    tabCount: 0,
    hasRows: false,
    hasSelectedRow: false,
    hasRowLink: false,
    hasRowCheckbox: false,
    hasSwitcher: false,
    hasNewButton: false,
    hasPeriodSteps: false,
    goRoutes: {},
    ...overrides,
  };
}

/**
 * Pure deterministic shortcut resolver (F-068 - F-076).
 * Always respects `event.isComposing`, `event.defaultPrevented`, AltGr,
 * editable targets, and open dialogs.
 */
export function resolveShortcutAction(
  event: ShortcutKeyEventLike,
  state: ShortcutEngineState,
): ShortcutAction {
  if (event.isComposing || event.defaultPrevented) {
    return { type: "noop" };
  }

  const key = event.key ?? "";
  const lower = key.toLowerCase();
  const ctrl = Boolean(event.ctrlKey);
  const meta = Boolean(event.metaKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  const altGr = isAltGrEvent(event);
  const mod = (ctrl || meta) && !alt && !altGr;

  const editable = isEditableTarget(event.target);
  const onSelect = isSelectTarget(event.target);

  // 1. 4-step Escape chain (F-076)
  if (key === "Escape" && !ctrl && !meta && !alt) {
    if (state.openDialog !== null) {
      return { type: "escape", step: "close-dialog" };
    }
    if (state.gArmed) {
      return { type: "escape", step: "cancel-go" };
    }
    if (state.isFocusedInPageSearch) {
      return { type: "escape", step: "blur-page-search" };
    }
    if (state.hasSelectedRow) {
      return { type: "escape", step: "clear-row" };
    }
    return { type: "noop" };
  }

  // 2. Global modifier chords (work inside inputs and when switching between shell dialogs)
  if (mod) {
    // Ctrl/⌘+K: CommandPalette (allowed from Search, Ask, Shortcuts, or main page — never steals from other modal)
    if (lower === "k" && !shift) {
      if (state.openDialog === "other") return { type: "noop" };
      return { type: "open-palette" };
    }

    // Ctrl/⌘+J and Ctrl/⌘+Shift+J: Ask panel
    if (lower === "j") {
      if (state.openDialog === "other") return { type: "noop" };
      return { type: "open-ask", withContext: shift };
    }

    // Ctrl/⌘+B: Sidebar toggle (works outside open dialogs, including inside inputs — F-070)
    if (lower === "b" && !shift) {
      if (state.openDialog !== null) return { type: "noop" };
      return { type: "toggle-sidebar" };
    }

    // Ctrl/⌘+/: Toggle shortcuts modal (F-069)
    if ((key === "/" || event.code === "Slash") && !shift) {
      if (state.openDialog !== null && state.openDialog !== "shortcuts") {
        return { type: "noop" };
      }
      return { type: "toggle-shortcuts" };
    }

    // Ctrl/⌘+Enter: Open selected row in new tab (F-073)
    if (key === "Enter" && !shift) {
      if (state.openDialog === null && !editable && !onSelect && state.hasSelectedRow && state.hasRowLink) {
        return { type: "open-row", newTab: true };
      }
      return { type: "noop" };
    }

    return { type: "noop" };
  }

  // 3. Alt+ArrowLeft / Alt+ArrowRight: Period stepping (F-074)
  if (alt && !ctrl && !meta && !shift && state.openDialog === null && !editable) {
    if (key === "ArrowLeft" && state.hasPeriodSteps) {
      return { type: "step-period", delta: -1 };
    }
    if (key === "ArrowRight" && state.hasPeriodSteps) {
      return { type: "step-period", delta: 1 };
    }
    return { type: "noop" };
  }

  // Any remaining modifier combination or open dialog suppresses bare shortcuts
  if (ctrl || meta || alt || altGr) {
    return { type: "noop" };
  }
  if (state.openDialog !== null) {
    // Allow `?` to toggle shortcuts modal closed when shortcuts modal itself is open
    if (state.openDialog === "shortcuts" && key === "?" && !editable) {
      return { type: "toggle-shortcuts" };
    }
    return { type: "noop" };
  }
  if (editable || onSelect) {
    return { type: "noop" };
  }

  // 4. Second key of `g + key` chord (F-075)
  if (state.gArmed) {
    if (key === "Shift" || key === "Control" || key === "Alt" || key === "Meta") {
      return { type: "noop" };
    }
    const targetHref = !shift ? state.goRoutes[lower] : undefined;
    if (targetHref) {
      return { type: "go-navigate", key: lower, href: targetHref };
    }
    return { type: "cancel-go" };
  }

  // 5. Bare single-key shortcuts
  if (key === "?") {
    return { type: "toggle-shortcuts" };
  }

  if (key === "[" && !shift) {
    return { type: "toggle-sidebar" };
  }

  if (key === "/" && !shift) {
    return state.hasPageSearch
      ? { type: "focus-page-search" }
      : { type: "open-palette-from-slash" };
  }

  if (lower === "g" && !shift) {
    return { type: "arm-go" };
  }

  // Tab navigation 1–9 and h/l (F-072)
  if (!shift && key >= "1" && key <= "9" && state.hasTablist) {
    const index = Number(key) - 1;
    if (index >= 0 && index < state.tabCount) {
      return { type: "select-tab-index", index };
    }
    return { type: "noop" };
  }

  if (!shift && (lower === "h" || lower === "l") && state.hasTablist) {
    return { type: "step-tab", delta: lower === "h" ? -1 : 1 };
  }

  // Table/list row navigation & row actions (F-073)
  if (!shift && (lower === "j" || lower === "k") && state.hasRows) {
    return { type: "move-row", delta: lower === "j" ? 1 : -1 };
  }

  if (!shift && (key === "Enter" || lower === "o") && state.hasSelectedRow && state.hasRowLink) {
    return { type: "open-row", newTab: false };
  }

  if (!shift && lower === "x" && state.hasSelectedRow && state.hasRowCheckbox) {
    return { type: "toggle-row-checkbox" };
  }

  if (!shift && lower === "a" && state.hasSelectedRow) {
    return { type: "ask-about-row" };
  }

  // Context shortcuts s (switcher) & n (new) (F-074)
  if (!shift && lower === "s" && state.hasSwitcher) {
    return { type: "focus-switcher" };
  }

  if (!shift && lower === "n" && state.hasNewButton) {
    return { type: "click-new" };
  }

  return { type: "noop" };
}

/** Detect macOS/iOS platform for shortcut badge formatting. */
export function detectIsMac(): boolean {
  if (typeof navigator === "undefined") return true;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

/** Format primary modifier label for Mac vs Windows/Linux. */
export function formatModKey(isMac: boolean): string {
  return isMac ? "⌘" : "Ctrl";
}
