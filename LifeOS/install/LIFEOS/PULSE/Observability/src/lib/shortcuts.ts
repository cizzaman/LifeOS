/**
 * High-level keyboard shortcut helpers and DOM capability inspection for
 * KeyboardProvider, KeyboardShortcutsModal, and `/shortcuts`.
 */

export * from "./shortcuts/kit";

export const MAIN_CONTENT_ID = "innhold";
export const SHORTCUT_TRIGGERED_EVENT = "pulse:shortcut:triggered";

export interface SelectedRowSnapshot {
  id?: string;
  label: string;
  href?: string;
  summary?: string;
}

export interface PageShortcutCapabilities {
  hasPageSearch: boolean;
  pageSearchLabel?: string;
  hasTablist: boolean;
  tabCount: number;
  hasRows: boolean;
  rowCount: number;
  hasRowCheckbox: boolean;
  hasSwitcher: boolean;
  switcherLabel?: string;
  hasNewButton: boolean;
  newButtonLabel?: string;
  hasPeriodSteps: boolean;
}

function getMainRoot(doc?: Document | null): HTMLElement | null {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d) return null;
  return d.getElementById(MAIN_CONTENT_ID) ?? d.querySelector("main");
}

export function isElementVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.hidden) return false;
  if (el.getAttribute("aria-hidden") === "true") return false;
  if (el.closest("[hidden], [aria-hidden='true']")) return false;
  const style = typeof window !== "undefined" ? window.getComputedStyle(el) : null;
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0 || el.offsetParent !== null;
}

export function findPageSearchInput(doc?: Document | null): HTMLInputElement | null {
  const root = getMainRoot(doc);
  if (!root) return null;
  const candidates = root.querySelectorAll<HTMLInputElement>(
    "[data-page-search], input[type='search'], input[name='q']",
  );
  for (const el of Array.from(candidates)) {
    if (el.disabled) continue;
    if (isElementVisible(el)) return el;
  }
  return null;
}

export function findVisibleTablist(doc?: Document | null): HTMLElement | null {
  const root = getMainRoot(doc);
  if (!root) return null;
  const lists = root.querySelectorAll<HTMLElement>("[role='tablist']");
  for (const list of Array.from(lists)) {
    if (isElementVisible(list)) return list;
  }
  return null;
}

export function getTabButtons(tablist: HTMLElement | null): HTMLElement[] {
  if (!tablist) return [];
  return Array.from(tablist.querySelectorAll<HTMLElement>("[role='tab']")).filter(
    (tab) =>
      !tab.hasAttribute("disabled") &&
      tab.getAttribute("aria-disabled") !== "true" &&
      isElementVisible(tab),
  );
}

export function getActiveTabLabel(doc?: Document | null): string | null {
  const list = findVisibleTablist(doc);
  if (!list) return null;
  const active = list.querySelector<HTMLElement>("[role='tab'][aria-selected='true']");
  const label = active?.textContent?.replace(/\s+/g, " ").trim();
  return label || null;
}

export function findShortcutRows(doc?: Document | null): HTMLElement[] {
  const root = getMainRoot(doc);
  if (!root) return [];

  const explicit = Array.from(root.querySelectorAll<HTMLElement>("[data-shortcut-row]")).filter(
    isElementVisible,
  );
  if (explicit.length > 0) return explicit;

  return Array.from(root.querySelectorAll<HTMLElement>("table tbody tr")).filter(isElementVisible);
}

export function getRowPrimaryLink(row: HTMLElement | null): HTMLAnchorElement | null {
  if (!row) return null;
  const explicit = row.querySelector<HTMLAnchorElement>("a[data-shortcut-link][href]");
  if (explicit && isElementVisible(explicit)) return explicit;
  const links = Array.from(row.querySelectorAll<HTMLAnchorElement>("a[href]"));
  return links.find((a) => isElementVisible(a)) ?? null;
}

export function getRowCheckbox(row: HTMLElement | null): HTMLInputElement | null {
  if (!row) return null;
  const cb = row.querySelector<HTMLInputElement>("input[type='checkbox']:not([disabled])");
  return cb && isElementVisible(cb) ? cb : null;
}

export function extractRowSnapshot(row: HTMLElement): SelectedRowSnapshot {
  const explicitLabel = row.getAttribute("data-shortcut-label")?.trim();
  const explicitId = row.getAttribute("data-shortcut-id")?.trim() || row.id || undefined;
  const link = getRowPrimaryLink(row);
  const href = link?.getAttribute("href") ?? row.getAttribute("data-shortcut-href") ?? undefined;

  let label = explicitLabel || "";
  if (!label) {
    const firstCell = row.querySelector("td, [data-row-title], a, button");
    label = (firstCell?.textContent ?? row.textContent ?? "").replace(/\s+/g, " ").trim();
  }
  if (label.length > 96) {
    label = label.slice(0, 95).trimEnd() + "…";
  }

  const fullText = (row.textContent ?? "").replace(/\s+/g, " ").trim();
  const summary = fullText.length > 260 ? fullText.slice(0, 260).trimEnd() + "…" : fullText;

  return {
    id: explicitId,
    label: label || "Valgt rad",
    href,
    summary: summary || undefined,
  };
}

export function findSwitcher(doc?: Document | null): HTMLElement | null {
  const root = getMainRoot(doc);
  if (!root) return null;
  const explicit = root.querySelectorAll<HTMLElement>("[data-shortcut-switcher]");
  for (const el of Array.from(explicit)) {
    if (!el.hasAttribute("disabled") && isElementVisible(el)) return el;
  }
  const selects = root.querySelectorAll<HTMLSelectElement>("select:not([disabled])");
  for (const sel of Array.from(selects)) {
    if (isElementVisible(sel)) return sel;
  }
  return null;
}

const NEW_BUTTON_TEXT_RE = /^(ny|nytt|opprett|legg til|new|add|create)\b/i;

export function findNewButton(doc?: Document | null): HTMLElement | null {
  const root = getMainRoot(doc);
  if (!root) return null;

  const isSafeNewTrigger = (el: HTMLElement): boolean => {
    if (el.hasAttribute("disabled")) return false;
    if (el.getAttribute("type")?.toLowerCase() === "submit") return false;
    return isElementVisible(el);
  };

  const explicit = root.querySelectorAll<HTMLElement>("[data-shortcut-new]");
  for (const el of Array.from(explicit)) {
    if (isSafeNewTrigger(el)) return el;
  }

  const candidates = root.querySelectorAll<HTMLElement>("button, a[href]");
  for (const el of Array.from(candidates)) {
    if (!isSafeNewTrigger(el)) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (NEW_BUTTON_TEXT_RE.test(text)) return el;
  }
  return null;
}

export function findPeriodStepButtons(
  doc?: Document | null,
): { prev: HTMLButtonElement | null; next: HTMLButtonElement | null } | null {
  const root = getMainRoot(doc);
  if (!root) return null;

  const container = Array.from(root.querySelectorAll<HTMLElement>("[data-period-steps]")).find(
    isElementVisible,
  );
  if (!container) return null;

  const prev =
    container.querySelector<HTMLButtonElement>("[data-period-prev], button[aria-label*='Forrige'], button[aria-label*='Previous']") ??
    container.querySelectorAll<HTMLButtonElement>("button")[0] ??
    null;
  const next =
    container.querySelector<HTMLButtonElement>("[data-period-next], button[aria-label*='Neste'], button[aria-label*='Next']") ??
    container.querySelectorAll<HTMLButtonElement>("button")[1] ??
    null;

  if (!prev && !next) return null;
  return { prev, next };
}

export function inspectPageCapabilities(doc?: Document | null): PageShortcutCapabilities {
  const search = findPageSearchInput(doc);
  const tablist = findVisibleTablist(doc);
  const tabs = getTabButtons(tablist);
  const rows = findShortcutRows(doc);
  const switcher = findSwitcher(doc);
  const newBtn = findNewButton(doc);
  const period = findPeriodStepButtons(doc);

  return {
    hasPageSearch: Boolean(search),
    pageSearchLabel:
      search?.getAttribute("aria-label") || search?.getAttribute("placeholder") || undefined,
    hasTablist: tabs.length > 0,
    tabCount: tabs.length,
    hasRows: rows.length > 0,
    rowCount: rows.length,
    hasRowCheckbox: rows.some((r) => Boolean(getRowCheckbox(r))),
    hasSwitcher: Boolean(switcher),
    switcherLabel:
      switcher?.getAttribute("aria-label") ||
      switcher?.getAttribute("data-shortcut-label") ||
      undefined,
    hasNewButton: Boolean(newBtn),
    newButtonLabel: newBtn?.textContent?.replace(/\s+/g, " ").trim() || undefined,
    hasPeriodSteps: Boolean(period),
  };
}
