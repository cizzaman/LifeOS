/**
 * Dynamic place catalogue for Change Wishes (Endringsønsker).
 *
 * Derives grouped page choices directly from the canonical navigation manifest
 * (`nav-manifest.ts`) plus fixed general choices (`former`, `ny-side`), so new
 * routes automatically stay in sync and are verified by `wish-places.test.ts`.
 */

import {
  HIDDEN_ROUTES,
  NAV_ENTRIES,
  NAV_SECTIONS,
  normalizeRoutePath,
  type HiddenRouteEntry,
  type ModuleFilterInput,
  type NavManifestEntry,
  type NavSectionId,
} from "./nav-manifest";

export interface WishPlace {
  key: string;
  label: string;
  href: string | null;
  groupId: string;
  groupLabel: string;
  module?: string;
  hidden?: boolean;
  keywords?: readonly string[];
}

export interface WishPlaceGroup {
  id: string;
  label: string;
  places: WishPlace[];
}

export interface LinkMismatchResult {
  mismatch: boolean;
  expectedPrefix?: string;
  selectedPlace?: WishPlace | null;
  linkPlace?: WishPlace | null;
}

/**
 * Explicit exception list for utility or sub-routes that have a `page.tsx` or
 * hidden route entry but are intentionally NOT separate "Gjelder" choices.
 * Sub-routes here still resolve cleanly to their parent via `longestPrefixPlace()`.
 */
export const NOT_PAGES: readonly string[] = [
  "/docs/print",
  "/wishes/access",
] as const;

const NOT_PAGES_SET = new Set<string>(NOT_PAGES.map((p) => normalizeRoutePath(p)));

export const SPECIAL_PLACES: readonly WishPlace[] = [
  {
    key: "former",
    label: "Generelt / utseende",
    href: null,
    groupId: "generelt",
    groupLabel: "Generelt",
    keywords: ["generelt", "design", "utseende", "tema", "skall", "meny", "layout"],
  },
  {
    key: "ny-side",
    label: "Ny side eller funksjon",
    href: null,
    groupId: "generelt",
    groupLabel: "Generelt",
    keywords: ["ny", "ny side", "ny funksjon", "hele appen"],
  },
] as const;

export function routeHrefToPlaceKey(href: string): string {
  const normalized = normalizeRoutePath(href);
  if (normalized === "/") return "home";
  return normalized.slice(1);
}

function isModuleEnabled(moduleName: string | undefined, enabled?: ModuleFilterInput): boolean {
  if (!enabled || !moduleName) return true;
  if (typeof enabled === "function") return enabled({ module: moduleName });
  return enabled[moduleName] !== false;
}

function sectionLabel(sectionId: NavSectionId): string {
  return NAV_SECTIONS.find((s) => s.id === sectionId)?.label ?? sectionId;
}

function sectionForHiddenRoute(route: HiddenRouteEntry): NavSectionId {
  if (route.parentHref) {
    const parent = NAV_ENTRIES.find((entry) => entry.href === route.parentHref);
    if (parent) return parent.section;
  }
  switch (route.searchArea) {
    case "telos":
    case "projects":
    case "work":
      return "overview";
    case "memory":
    case "wiki":
      return "knowledge";
    case "system":
      return "operations";
    default:
      return "domains";
  }
}

function fromNavEntry(entry: NavManifestEntry): WishPlace {
  return {
    key: routeHrefToPlaceKey(entry.href),
    label: entry.label,
    href: normalizeRoutePath(entry.href),
    groupId: entry.section,
    groupLabel: sectionLabel(entry.section),
    module: entry.module,
    hidden: false,
    keywords: entry.keywords,
  };
}

function fromHiddenRoute(route: HiddenRouteEntry): WishPlace {
  const section = sectionForHiddenRoute(route);
  return {
    key: routeHrefToPlaceKey(route.href),
    label: route.label,
    href: normalizeRoutePath(route.href),
    groupId: section,
    groupLabel: sectionLabel(section),
    module: route.module,
    hidden: true,
    keywords: [],
  };
}

export function getWishPlaces(enabledModules?: ModuleFilterInput): WishPlaceGroup[] {
  const groups: WishPlaceGroup[] = [
    {
      id: "generelt",
      label: "Generelt",
      places: SPECIAL_PLACES.map((p) => ({ ...p })),
    },
  ];

  const bySection = new Map<NavSectionId, WishPlace[]>();
  for (const section of NAV_SECTIONS) {
    bySection.set(section.id, []);
  }

  const seenHrefs = new Set<string>();

  for (const entry of NAV_ENTRIES) {
    const href = normalizeRoutePath(entry.href);
    if (NOT_PAGES_SET.has(href) || seenHrefs.has(href)) continue;
    if (!isModuleEnabled(entry.module, enabledModules)) continue;
    seenHrefs.add(href);
    bySection.get(entry.section)?.push(fromNavEntry(entry));
  }

  for (const route of HIDDEN_ROUTES) {
    const href = normalizeRoutePath(route.href);
    if (NOT_PAGES_SET.has(href) || seenHrefs.has(href)) continue;
    if (!isModuleEnabled(route.module, enabledModules)) continue;
    seenHrefs.add(href);
    const section = sectionForHiddenRoute(route);
    bySection.get(section)?.push(fromHiddenRoute(route));
  }

  for (const section of NAV_SECTIONS) {
    const places = bySection.get(section.id) ?? [];
    if (places.length > 0) {
      groups.push({
        id: section.id,
        label: section.label,
        places,
      });
    }
  }

  return groups;
}

export function getAllWishPlaces(enabledModules?: ModuleFilterInput): WishPlace[] {
  return getWishPlaces(enabledModules).flatMap((group) => group.places);
}

/**
 * Resolves either a canonical place key (e.g. "telos", "home", "former", "ny-side")
 * or a route path (e.g. "/telos", "/") to its matching WishPlace.
 */
export function findWishPlace(
  keyOrPath: string | null | undefined,
  enabledModules?: ModuleFilterInput,
): WishPlace | null {
  if (!keyOrPath) return null;
  const trimmed = keyOrPath.trim();
  if (!trimmed) return null;

  const places = getAllWishPlaces(enabledModules);
  const lower = trimmed.toLowerCase();

  const exactKey = places.find((p) => p.key.toLowerCase() === lower);
  if (exactKey) return exactKey;

  if (trimmed.startsWith("/")) {
    const normalized = normalizeRoutePath(trimmed);
    const byHref = places.find((p) => p.href === normalized);
    if (byHref) return byHref;
  }

  return null;
}

function extractLocalPath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.includes("\\")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  return normalizeRoutePath(trimmed);
}

/**
 * Finds the most specific WishPlace whose route prefix matches `rawPath`.
 * Used for smart `?fra=` pre-selection when opening `/wishes`.
 */
export function longestPrefixPlace(
  rawPath: string,
  enabledModules?: ModuleFilterInput,
): WishPlace | null {
  const path = extractLocalPath(rawPath);
  if (!path) return null;

  const places = getAllWishPlaces(enabledModules);
  let best: WishPlace | null = null;
  let bestLen = -1;

  for (const place of places) {
    if (!place.href) continue;
    const href = place.href;
    const matches =
      href === "/"
        ? path.startsWith("/")
        : path === href || path.startsWith(`${href}/`);
    if (matches && href.length > bestLen) {
      best = place;
      bestLen = href.length;
    }
  }

  return best;
}

/**
 * Checks whether a submitted local link path points to a different page than
 * the selected `placeKey`. Non-blocking advisory warning for both UI and agent briefs.
 */
export function detectLinkMismatch(
  placeKey: string,
  linkPath: string,
  enabledModules?: ModuleFilterInput,
): LinkMismatchResult {
  const selectedPlace = findWishPlace(placeKey, enabledModules);
  if (!selectedPlace || !selectedPlace.href) {
    return { mismatch: false, selectedPlace };
  }

  const normalizedLink = extractLocalPath(linkPath);
  if (!normalizedLink) {
    return { mismatch: false, selectedPlace, linkPlace: null };
  }

  const linkPlace = longestPrefixPlace(normalizedLink, enabledModules);
  const expected = selectedPlace.href;

  if (expected === "/") {
    const mismatch = normalizedLink !== "/";
    return mismatch
      ? { mismatch: true, expectedPrefix: "/", selectedPlace, linkPlace }
      : { mismatch: false, selectedPlace, linkPlace };
  }

  const matchesPrefix =
    normalizedLink === expected || normalizedLink.startsWith(`${expected}/`);

  if (!matchesPrefix) {
    return {
      mismatch: true,
      expectedPrefix: expected,
      selectedPlace,
      linkPlace,
    };
  }

  return { mismatch: false, selectedPlace, linkPlace };
}
