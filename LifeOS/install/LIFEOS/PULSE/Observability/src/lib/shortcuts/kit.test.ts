import { describe, expect, test } from "bun:test";
import {
  EDITABLE_INPUT_TYPES,
  GO_CHORD_TIMEOUT_MS,
  createEmptyShortcutState,
  isAltGrEvent,
  isEditableTarget,
  resolveShortcutAction,
} from "./kit";

describe("shortcuts/kit — isEditableTarget (F-068)", () => {
  test("recognizes all 12 writable input types plus default/missing input type", () => {
    expect(EDITABLE_INPUT_TYPES.size).toBe(12);
    const expected = [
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
    ];
    for (const inputType of expected) {
      expect(isEditableTarget({ tagName: "INPUT", type: inputType })).toBe(true);
      expect(
        isEditableTarget({
          tagName: "input",
          getAttribute: (name: string) => (name === "type" ? inputType.toUpperCase() : null),
        }),
      ).toBe(true);
    }
    // HTML defaults <input> with omitted type to text
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
  });

  test("excludes non-writable input types (checkbox, radio, button, submit, range, file, color)", () => {
    for (const nonWritable of [
      "checkbox",
      "radio",
      "button",
      "submit",
      "reset",
      "range",
      "file",
      "color",
      "image",
      "hidden",
    ]) {
      expect(isEditableTarget({ tagName: "INPUT", type: nonWritable })).toBe(false);
    }
  });

  test("recognizes textarea and contentEditable targets", () => {
    expect(isEditableTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(
      isEditableTarget({
        tagName: "DIV",
        getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
      }),
    ).toBe(true);
    expect(
      isEditableTarget({
        tagName: "SPAN",
        closest: (sel: string) => (sel.includes("contenteditable") ? {} : null),
      }),
    ).toBe(true);
    expect(isEditableTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableTarget({ tagName: "A" })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("shortcuts/kit — resolveShortcutAction", () => {
  test("always returns noop when isComposing or defaultPrevented", () => {
    const state = createEmptyShortcutState({ hasRows: true });
    expect(resolveShortcutAction({ key: "j", isComposing: true }, state)).toEqual({
      type: "noop",
    });
    expect(resolveShortcutAction({ key: "k", metaKey: true, defaultPrevented: true }, state)).toEqual(
      { type: "noop" },
    );
  });

  test("handles global chords Ctrl/⌘+K, Ctrl/⌘+J, Ctrl/⌘+Shift+J, Ctrl/⌘+B, Ctrl/⌘+/", () => {
    const base = createEmptyShortcutState();
    const textInput = { tagName: "INPUT", type: "text" };

    expect(resolveShortcutAction({ key: "k", metaKey: true, target: textInput }, base)).toEqual({
      type: "open-palette",
    });
    expect(resolveShortcutAction({ key: "j", ctrlKey: true, target: textInput }, base)).toEqual({
      type: "open-ask",
      withContext: false,
    });
    expect(
      resolveShortcutAction({ key: "J", ctrlKey: true, shiftKey: true, target: textInput }, base),
    ).toEqual({
      type: "open-ask",
      withContext: true,
    });
    // Ctrl/⌘+B works even from inside text inputs (F-070)
    expect(resolveShortcutAction({ key: "b", metaKey: true, target: textInput }, base)).toEqual({
      type: "toggle-sidebar",
    });
    // Ctrl/⌘+/ toggles shortcuts modal (F-069)
    expect(resolveShortcutAction({ key: "/", ctrlKey: true }, base)).toEqual({
      type: "toggle-shortcuts",
    });
    // AltGr (Ctrl+Alt) must never trigger Ctrl chords
    expect(isAltGrEvent({ key: "b", ctrlKey: true, altKey: true })).toBe(true);
    expect(resolveShortcutAction({ key: "b", ctrlKey: true, altKey: true }, base)).toEqual({
      type: "noop",
    });
  });

  test("supports smart '/' focusing page search first, else opening palette (F-071)", () => {
    expect(
      resolveShortcutAction({ key: "/" }, createEmptyShortcutState({ hasPageSearch: true })),
    ).toEqual({ type: "focus-page-search" });

    expect(
      resolveShortcutAction({ key: "/" }, createEmptyShortcutState({ hasPageSearch: false })),
    ).toEqual({ type: "open-palette-from-slash" });
  });

  test("supports tab switching 1-9 and h/l (F-072)", () => {
    const state = createEmptyShortcutState({ hasTablist: true, tabCount: 4 });
    expect(resolveShortcutAction({ key: "1" }, state)).toEqual({
      type: "select-tab-index",
      index: 0,
    });
    expect(resolveShortcutAction({ key: "4" }, state)).toEqual({
      type: "select-tab-index",
      index: 3,
    });
    expect(resolveShortcutAction({ key: "5" }, state)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "h" }, state)).toEqual({ type: "step-tab", delta: -1 });
    expect(resolveShortcutAction({ key: "l" }, state)).toEqual({ type: "step-tab", delta: 1 });
  });

  test("supports row navigation j/k and row actions Enter/o/Ctrl+Enter/x/a (F-073)", () => {
    const state = createEmptyShortcutState({
      hasRows: true,
      hasSelectedRow: true,
      hasRowLink: true,
      hasRowCheckbox: true,
    });
    const checkbox = { tagName: "INPUT", type: "checkbox" };

    expect(resolveShortcutAction({ key: "j", target: checkbox }, state)).toEqual({
      type: "move-row",
      delta: 1,
    });
    expect(resolveShortcutAction({ key: "k", target: checkbox }, state)).toEqual({
      type: "move-row",
      delta: -1,
    });
    expect(resolveShortcutAction({ key: "Enter" }, state)).toEqual({
      type: "open-row",
      newTab: false,
    });
    expect(resolveShortcutAction({ key: "o" }, state)).toEqual({
      type: "open-row",
      newTab: false,
    });
    expect(resolveShortcutAction({ key: "Enter", metaKey: true }, state)).toEqual({
      type: "open-row",
      newTab: true,
    });
    expect(resolveShortcutAction({ key: "x" }, state)).toEqual({
      type: "toggle-row-checkbox",
    });
    expect(resolveShortcutAction({ key: "a" }, state)).toEqual({
      type: "ask-about-row",
    });
  });

  test("supports context shortcuts s, n, and Alt+ArrowLeft/ArrowRight (F-074)", () => {
    const state = createEmptyShortcutState({
      hasSwitcher: true,
      hasNewButton: true,
      hasPeriodSteps: true,
    });
    expect(resolveShortcutAction({ key: "s" }, state)).toEqual({ type: "focus-switcher" });
    expect(resolveShortcutAction({ key: "n" }, state)).toEqual({ type: "click-new" });
    expect(resolveShortcutAction({ key: "ArrowLeft", altKey: true }, state)).toEqual({
      type: "step-period",
      delta: -1,
    });
    expect(resolveShortcutAction({ key: "ArrowRight", altKey: true }, state)).toEqual({
      type: "step-period",
      delta: 1,
    });
  });

  test("supports dynamic g + key chords with 2000ms timeout (F-075)", () => {
    expect(GO_CHORD_TIMEOUT_MS).toBe(2000);
    const routes = { h: "/", d: "/docs", e: "/wishes" };

    expect(resolveShortcutAction({ key: "g" }, createEmptyShortcutState({ goRoutes: routes }))).toEqual({
      type: "arm-go",
    });
    expect(
      resolveShortcutAction(
        { key: "e" },
        createEmptyShortcutState({ gArmed: true, goRoutes: routes }),
      ),
    ).toEqual({
      type: "go-navigate",
      key: "e",
      href: "/wishes",
    });
    expect(
      resolveShortcutAction(
        { key: "z" },
        createEmptyShortcutState({ gArmed: true, goRoutes: routes }),
      ),
    ).toEqual({
      type: "cancel-go",
    });
  });

  test("enforces deterministic 4-step Escape chain (F-076)", () => {
    // Step 1: close open dialog
    expect(
      resolveShortcutAction(
        { key: "Escape" },
        createEmptyShortcutState({
          openDialog: "search",
          gArmed: true,
          isFocusedInPageSearch: true,
          hasSelectedRow: true,
        }),
      ),
    ).toEqual({ type: "escape", step: "close-dialog" });

    // Step 2: cancel g-chord
    expect(
      resolveShortcutAction(
        { key: "Escape" },
        createEmptyShortcutState({
          gArmed: true,
          isFocusedInPageSearch: true,
          hasSelectedRow: true,
        }),
      ),
    ).toEqual({ type: "escape", step: "cancel-go" });

    // Step 3: blur focused page search input
    expect(
      resolveShortcutAction(
        { key: "Escape" },
        createEmptyShortcutState({
          isFocusedInPageSearch: true,
          hasSelectedRow: true,
        }),
      ),
    ).toEqual({ type: "escape", step: "blur-page-search" });

    // Step 4: clear selected table row
    expect(
      resolveShortcutAction(
        { key: "Escape" },
        createEmptyShortcutState({ hasSelectedRow: true }),
      ),
    ).toEqual({ type: "escape", step: "clear-row" });
  });

  test("blocks single-key shortcuts when a non-shell dialog is open or target is editable", () => {
    const openOther = createEmptyShortcutState({ openDialog: "other", hasRows: true });
    expect(resolveShortcutAction({ key: "j" }, openOther)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "k", metaKey: true }, openOther)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "b", metaKey: true }, openOther)).toEqual({ type: "noop" });

    const textInput = { tagName: "INPUT", type: "search" };
    const normal = createEmptyShortcutState({ hasRows: true, hasTablist: true, tabCount: 3 });
    expect(resolveShortcutAction({ key: "j", target: textInput }, normal)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "1", target: textInput }, normal)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "[", target: textInput }, normal)).toEqual({ type: "noop" });
    expect(resolveShortcutAction({ key: "?", target: textInput }, normal)).toEqual({ type: "noop" });
  });
});
