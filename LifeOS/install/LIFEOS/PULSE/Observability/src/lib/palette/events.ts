/**
 * Unified shell dialog coordination channel (`ShellDialogChannel`, F-067).
 *
 * Guarantees strict mutual exclusion across `search` (CommandPalette), `ask`
 * (AskPanel), and `shortcuts` (KeyboardShortcutsModal), supports bidirectional
 * query handoff (`transferQuery`) between Ctrl/⌘+K and Ctrl/⌘+J, and retains
 * all legacy event exports for existing consumers.
 */

import type { SelectedRowSnapshot } from "@/lib/shortcuts";

export const PALETTE_OPEN_EVENT = "pulse:palette:open";
export const ASK_OPEN_EVENT = "pulse:ask:open";
export const SHORTCUTS_OPEN_EVENT = "pulse:shortcuts:open";
export const SIDEBAR_TOGGLE_EVENT = "pulse:sidebar:toggle";
export const SHELL_DIALOG_EVENT = "pulse:shell:dialog";

export type ShellDialogId = "search" | "ask" | "shortcuts";

export type PaletteScope =
  | "all"
  | "pages"
  | "telos"
  | "projects"
  | "work"
  | "wiki"
  | "memory"
  | "wishes"
  | "dashboards"
  | "system"
  | "actions"
  | null;

export interface ShellDialogDetail {
  active: ShellDialogId | null;
  scope?: PaletteScope;
  transferQuery?: string;
  withContext?: boolean;
  rowContext?: SelectedRowSnapshot | null;
  initialPrompt?: string;
}

class ShellDialogChannelImpl {
  private active: ShellDialogId | null = null;
  private draftQueries: Record<"search" | "ask", string> = {
    search: "",
    ask: "",
  };

  getActive(): ShellDialogId | null {
    return this.active;
  }

  /** Keep latest input draft in memory so Ctrl/⌘+K ↔ Ctrl/⌘+J transfers seamlessly. */
  setDraftQuery(source: "search" | "ask", value: string): void {
    this.draftQueries[source] = value;
  }

  getDraftQuery(source: "search" | "ask"): string {
    return this.draftQueries[source];
  }

  private emit(detail: ShellDialogDetail): void {
    this.active = detail.active;
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent<ShellDialogDetail>(SHELL_DIALOG_EVENT, { detail }));
  }

  openSearch(scope: PaletteScope = null, opts?: { transferQuery?: string }): void {
    const query =
      opts?.transferQuery !== undefined
        ? opts.transferQuery
        : this.active === "ask"
          ? this.draftQueries.ask
          : undefined;
    const detail: ShellDialogDetail = {
      active: "search",
      scope,
      ...(query !== undefined ? { transferQuery: query } : {}),
    };
    this.emit(detail);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(PALETTE_OPEN_EVENT, { detail: { scope, transferQuery: query } }),
      );
    }
  }

  openAsk(opts?: {
    transferQuery?: string;
    withContext?: boolean;
    rowContext?: SelectedRowSnapshot | null;
    initialPrompt?: string;
  }): void {
    const query =
      opts?.transferQuery !== undefined
        ? opts.transferQuery
        : this.active === "search"
          ? this.draftQueries.search
          : undefined;
    const detail: ShellDialogDetail = {
      active: "ask",
      withContext: opts?.withContext ?? false,
      rowContext: opts?.rowContext ?? null,
      initialPrompt: opts?.initialPrompt,
      ...(query !== undefined ? { transferQuery: query } : {}),
    };
    this.emit(detail);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(ASK_OPEN_EVENT, { detail }));
    }
  }

  openShortcuts(): void {
    this.emit({ active: "shortcuts" });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(SHORTCUTS_OPEN_EVENT));
    }
  }

  toggle(
    target: ShellDialogId,
    opts?: {
      scope?: PaletteScope;
      transferQuery?: string;
      withContext?: boolean;
      rowContext?: SelectedRowSnapshot | null;
    },
  ): void {
    if (this.active === target) {
      this.close(target);
      return;
    }
    if (target === "search") {
      this.openSearch(opts?.scope ?? null, { transferQuery: opts?.transferQuery });
    } else if (target === "ask") {
      this.openAsk({
        transferQuery: opts?.transferQuery,
        withContext: opts?.withContext,
        rowContext: opts?.rowContext,
      });
    } else {
      this.openShortcuts();
    }
  }

  close(target?: ShellDialogId): void {
    if (target && this.active !== target) return;
    this.emit({ active: null });
  }

  subscribe(listener: (detail: ShellDialogDetail) => void): () => void {
    if (typeof window === "undefined") return () => {};
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<ShellDialogDetail>).detail;
      if (detail) listener(detail);
    };
    window.addEventListener(SHELL_DIALOG_EVENT, handler);
    return () => window.removeEventListener(SHELL_DIALOG_EVENT, handler);
  }
}

export const ShellDialogChannel = new ShellDialogChannelImpl();

export function openPalette(scope: PaletteScope = null, opts?: { transferQuery?: string }) {
  ShellDialogChannel.openSearch(scope, opts);
}

export function openAskPanel(opts?: {
  transferQuery?: string;
  withContext?: boolean;
  rowContext?: SelectedRowSnapshot | null;
  initialPrompt?: string;
}) {
  ShellDialogChannel.openAsk(opts);
}

export function openShortcutsModal() {
  ShellDialogChannel.openShortcuts();
}

export function closeShellDialog(target?: ShellDialogId) {
  ShellDialogChannel.close(target);
}

export function toggleSidebar() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SIDEBAR_TOGGLE_EVENT));
}
