"use client";

/**
 * Central global keyboard engine and HUD provider (F-068 - F-076).
 *
 * Mounts once in `providers.tsx`, delegates all shortcut matching to the pure
 * `resolveShortcutAction` core in `@/lib/shortcuts/kit`, and renders the
 * `.shortcuts-chord` (2000ms `g + key`) and `.shortcuts-bar` (active row) HUDs.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { X } from "lucide-react";
import { goShortcutsForModules } from "@/lib/nav-manifest";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import {
  GO_CHORD_TIMEOUT_MS,
  SHORTCUT_TRIGGERED_EVENT,
  detectOpenDialog,
  extractRowSnapshot,
  findNewButton,
  findPageSearchInput,
  findPeriodStepButtons,
  findShortcutRows,
  findSwitcher,
  findVisibleTablist,
  getRowCheckbox,
  getRowPrimaryLink,
  getTabButtons,
  resolveShortcutAction,
  type SelectedRowSnapshot,
  type ShortcutEngineState,
} from "@/lib/shortcuts";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import {
  ShellDialogChannel,
  toggleSidebar,
} from "@/lib/palette/events";
import { useAskContext } from "@/contexts/AskContext";

interface ActiveRowHud {
  snapshot: SelectedRowSnapshot;
  hasLink: boolean;
  hasCheckbox: boolean;
  index: number;
  total: number;
}

export function KeyboardProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const isEnabled = useEnabledModules();
  const { setSelectedRow, clearSelectedRow } = useAskContext();

  const [gArmed, setGArmed] = useState(false);
  const [rowHud, setRowHud] = useState<ActiveRowHud | null>(null);

  const gArmedRef = useRef(false);
  const gTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedRowElRef = useRef<HTMLElement | null>(null);
  const selectedSnapshotRef = useRef<SelectedRowSnapshot | null>(null);

  const goItems = useMemo(() => goShortcutsForModules(isEnabled), [isEnabled]);
  const goRoutesMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const item of goItems) {
      map[item.key.toLowerCase()] = item.href;
    }
    return map;
  }, [goItems]);

  const clearGoChord = useCallback(() => {
    gArmedRef.current = false;
    setGArmed(false);
    if (gTimerRef.current) {
      clearTimeout(gTimerRef.current);
      gTimerRef.current = null;
    }
  }, []);

  const armGoChord = useCallback(() => {
    clearGoChord();
    gArmedRef.current = true;
    setGArmed(true);
    gTimerRef.current = setTimeout(() => {
      gArmedRef.current = false;
      setGArmed(false);
      gTimerRef.current = null;
    }, GO_CHORD_TIMEOUT_MS);
  }, [clearGoChord]);

  const clearRowSelection = useCallback(() => {
    if (selectedRowElRef.current) {
      selectedRowElRef.current.classList.remove("is-key-row");
      selectedRowElRef.current.removeAttribute("data-key-row-active");
      selectedRowElRef.current = null;
    }
    selectedSnapshotRef.current = null;
    setRowHud(null);
    clearSelectedRow();
  }, [clearSelectedRow]);

  const selectRowElement = useCallback(
    (row: HTMLElement, index: number, total: number) => {
      if (selectedRowElRef.current && selectedRowElRef.current !== row) {
        selectedRowElRef.current.classList.remove("is-key-row");
        selectedRowElRef.current.removeAttribute("data-key-row-active");
      }
      row.classList.add("is-key-row");
      row.setAttribute("data-key-row-active", "true");
      row.scrollIntoView({ block: "nearest" });
      selectedRowElRef.current = row;

      const snapshot = extractRowSnapshot(row);
      selectedSnapshotRef.current = snapshot;
      setSelectedRow(snapshot);
      setRowHud({
        snapshot,
        hasLink: Boolean(getRowPrimaryLink(row)),
        hasCheckbox: Boolean(getRowCheckbox(row)),
        index,
        total,
      });
    },
    [setSelectedRow],
  );

  // Reset transient keyboard state on navigation
  useEffect(() => {
    clearGoChord();
    clearRowSelection();
  }, [pathname, clearGoChord, clearRowSelection]);

  // Clear g-chord whenever any shell dialog opens
  useEffect(() => {
    return ShellDialogChannel.subscribe((detail) => {
      if (detail.active !== null) {
        clearGoChord();
      }
    });
  }, [clearGoChord]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const openDialog = detectOpenDialog(document);
      const pageSearch = findPageSearchInput(document);
      const activeEl = document.activeElement;
      const isFocusedInPageSearch = Boolean(
        pageSearch &&
          activeEl instanceof HTMLElement &&
          (activeEl === pageSearch || activeEl.closest("[data-page-search]") !== null),
      );

      const tablist = findVisibleTablist(document);
      const tabs = getTabButtons(tablist);
      const rows = findShortcutRows(document);

      // Drop stale detached row references automatically
      let activeRow = selectedRowElRef.current;
      if (activeRow && (!activeRow.isConnected || !rows.includes(activeRow))) {
        activeRow.classList.remove("is-key-row");
        activeRow.removeAttribute("data-key-row-active");
        selectedRowElRef.current = null;
        selectedSnapshotRef.current = null;
        setRowHud(null);
        clearSelectedRow();
        activeRow = null;
      }

      const switcher = findSwitcher(document);
      const newBtn = findNewButton(document);
      const period = findPeriodStepButtons(document);

      const state: ShortcutEngineState = {
        openDialog,
        gArmed: gArmedRef.current,
        hasPageSearch: Boolean(pageSearch),
        isFocusedInPageSearch,
        hasTablist: tabs.length > 0,
        tabCount: tabs.length,
        hasRows: rows.length > 0,
        hasSelectedRow: Boolean(activeRow),
        hasRowLink: Boolean(getRowPrimaryLink(activeRow) ?? activeRow?.querySelector("summary")),
        hasRowCheckbox: Boolean(getRowCheckbox(activeRow)),
        hasSwitcher: Boolean(switcher),
        hasNewButton: Boolean(newBtn),
        hasPeriodSteps: Boolean(period),
        goRoutes: goRoutesMap,
      };

      const action = resolveShortcutAction(e, state);
      if (action.type === "noop") return;

      const emitTriggered = () => {
        window.dispatchEvent(
          new CustomEvent(SHORTCUT_TRIGGERED_EVENT, { detail: { action } }),
        );
      };

      switch (action.type) {
        case "toggle-sidebar":
          e.preventDefault();
          toggleSidebar();
          emitTriggered();
          return;

        case "open-palette":
          e.preventDefault();
          e.stopPropagation();
          clearGoChord();
          ShellDialogChannel.toggle("search");
          emitTriggered();
          return;

        case "open-ask":
          e.preventDefault();
          e.stopPropagation();
          clearGoChord();
          if (action.withContext) {
            ShellDialogChannel.openAsk({
              withContext: true,
              rowContext: selectedSnapshotRef.current,
            });
          } else {
            ShellDialogChannel.toggle("ask", {
              withContext: false,
              rowContext: selectedSnapshotRef.current,
            });
          }
          emitTriggered();
          return;

        case "toggle-shortcuts":
          e.preventDefault();
          e.stopPropagation();
          clearGoChord();
          ShellDialogChannel.toggle("shortcuts");
          emitTriggered();
          return;

        case "focus-page-search":
          if (pageSearch) {
            e.preventDefault();
            pageSearch.focus();
            pageSearch.select?.();
            emitTriggered();
          }
          return;

        case "open-palette-from-slash":
          e.preventDefault();
          clearGoChord();
          ShellDialogChannel.openSearch(null);
          emitTriggered();
          return;

        case "select-tab-index": {
          const targetTab = tabs[action.index];
          if (targetTab) {
            e.preventDefault();
            targetTab.click();
            targetTab.focus();
            emitTriggered();
          }
          return;
        }

        case "step-tab": {
          if (tabs.length === 0) return;
          e.preventDefault();
          const curIdx = tabs.findIndex(
            (t) => t.getAttribute("aria-selected") === "true" || t.classList.contains("is-active"),
          );
          const base = curIdx === -1 ? 0 : curIdx;
          const nextIdx = (base + action.delta + tabs.length) % tabs.length;
          const nextTab = tabs[nextIdx];
          if (nextTab) {
            nextTab.click();
            nextTab.focus();
            emitTriggered();
          }
          return;
        }

        case "move-row": {
          if (rows.length === 0) return;
          e.preventDefault();
          const curIdx = activeRow ? rows.indexOf(activeRow) : -1;
          let nextIdx: number;
          if (curIdx === -1) {
            nextIdx = action.delta > 0 ? 0 : rows.length - 1;
          } else {
            nextIdx = Math.max(0, Math.min(rows.length - 1, curIdx + action.delta));
          }
          const targetRow = rows[nextIdx];
          if (targetRow) {
            selectRowElement(targetRow, nextIdx, rows.length);
            emitTriggered();
          }
          return;
        }

        case "open-row": {
          const link = getRowPrimaryLink(activeRow);
          const rawHref = link?.getAttribute("href");
          const summary = activeRow?.querySelector<HTMLElement>("summary");
          if (!rawHref && summary) {
            e.preventDefault();
            summary.click();
            emitTriggered();
          }
          if (!rawHref) return;
          const safeHref = safeLocalUrl(rawHref, "");
          if (!safeHref) return;
          e.preventDefault();
          if (action.newTab) {
            window.open(safeHref, "_blank", "noopener,noreferrer");
          } else {
            router.push(safeHref);
          }
          emitTriggered();
          return;
        }

        case "toggle-row-checkbox": {
          const cb = getRowCheckbox(activeRow);
          if (cb) {
            e.preventDefault();
            cb.click();
            emitTriggered();
          }
          return;
        }

        case "ask-about-row": {
          if (!selectedSnapshotRef.current) return;
          e.preventDefault();
          ShellDialogChannel.openAsk({
            withContext: true,
            rowContext: selectedSnapshotRef.current,
          });
          emitTriggered();
          return;
        }

        case "focus-switcher":
          if (switcher) {
            e.preventDefault();
            switcher.focus();
            emitTriggered();
          }
          return;

        case "click-new":
          if (newBtn) {
            e.preventDefault();
            newBtn.click();
            emitTriggered();
          }
          return;

        case "step-period": {
          if (!period) return;
          const btn = action.delta < 0 ? period.prev : period.next;
          if (btn && !btn.disabled) {
            e.preventDefault();
            btn.click();
            emitTriggered();
          }
          return;
        }

        case "arm-go":
          e.preventDefault();
          armGoChord();
          emitTriggered();
          return;

        case "go-navigate": {
          e.preventDefault();
          e.stopPropagation();
          clearGoChord();
          const safeHref = safeLocalUrl(action.href, "/");
          router.push(safeHref);
          emitTriggered();
          return;
        }

        case "cancel-go":
          e.stopPropagation();
          clearGoChord();
          emitTriggered();
          return;

        case "escape":
          if (action.step === "close-dialog") {
            // Let CommandPalette handle its own Escape (resets scope before closing),
            // and let nested TechDetailsModal/ConfirmDialog handle theirs.
            if (openDialog === "ask" || openDialog === "shortcuts") {
              e.preventDefault();
              e.stopPropagation();
              ShellDialogChannel.close(openDialog);
              emitTriggered();
            }
            return;
          }
          if (action.step === "cancel-go") {
            e.preventDefault();
            clearGoChord();
            emitTriggered();
            return;
          }
          if (action.step === "blur-page-search") {
            e.preventDefault();
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
            emitTriggered();
            return;
          }
          if (action.step === "clear-row") {
            e.preventDefault();
            clearRowSelection();
            emitTriggered();
            return;
          }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearGoChord();
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [
    armGoChord,
    clearGoChord,
    clearRowSelection,
    clearSelectedRow,
    goRoutesMap,
    router,
    selectRowElement,
  ]);

  return (
    <>
      {children}

      {/* Dynamic g + key chord HUD (2000ms, full page names, F-075) */}
      {gArmed && (
        <div
          role="status"
          aria-live="polite"
          className="shortcuts-chord print-hidden"
        >
          <div className="shortcuts-chord-head">
            <kbd className="shortcut-kbd">g</kbd>
            <span className="shortcuts-chord-title">Gå til side</span>
            <span className="shortcuts-chord-esc">Esc avbryt</span>
          </div>
          <div className="shortcuts-chord-grid">
            {goItems.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  clearGoChord();
                  router.push(safeLocalUrl(item.href, "/"));
                }}
                className="shortcuts-chord-item"
              >
                <kbd className="shortcut-kbd">{item.key}</kbd>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Floating active-row action HUD (.shortcuts-bar, F-073) */}
      {rowHud && !gArmed && (
        <div
          role="status"
          aria-live="polite"
          className="shortcuts-bar print-hidden"
        >
          <span className="shortcuts-bar-label">
            <span className="shortcuts-bar-index tabular-nums">
              {rowHud.index + 1}/{rowHud.total}
            </span>
            <span className="break-words min-w-0">{rowHud.snapshot.label}</span>
          </span>
          <span className="shortcuts-bar-hints">
            <span className="shortcuts-bar-hint">
              <kbd className="shortcut-kbd">j</kbd>
              <kbd className="shortcut-kbd">k</kbd>
              <span>rad</span>
            </span>
            {rowHud.hasLink && (
              <span className="shortcuts-bar-hint">
                <kbd className="shortcut-kbd">o</kbd>
                <span>åpne</span>
              </span>
            )}
            {rowHud.hasCheckbox && (
              <span className="shortcuts-bar-hint">
                <kbd className="shortcut-kbd">x</kbd>
                <span>merk</span>
              </span>
            )}
            <button
              type="button"
              onClick={() =>
                ShellDialogChannel.openAsk({
                  withContext: true,
                  rowContext: rowHud.snapshot,
                })
              }
              className="shortcuts-bar-btn"
            >
              <kbd className="shortcut-kbd">a</kbd>
              <span>spør AI</span>
            </button>
            <button
              type="button"
              onClick={clearRowSelection}
              aria-label="Fjern radmarkering"
              className="shortcuts-bar-close"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          </span>
        </div>
      )}
    </>
  );
}

export default KeyboardProvider;
