/**
 * Utvalg filter & facet-count engine for Change Wishes (`F-093`).
 *
 * Matches decrypted wishes against URL-shareable filter keys (`tema`, `meldt`, `sok`,
 * `lenke`, `type`, `viktighet`, `status`, `periode`) and computes facet counts for each
 * dimension against the rest of the active selection (excluding that dimension) so the
 * UI always shows real counts without leading users to empty lists.
 */

import { getWishPlaces } from "./wish-places";
import {
  isValidWishImportance,
  isValidWishKind,
  isValidWishStatus,
  isWishClosedStatus,
  isWishOpenStatus,
  type DecryptedWish,
  type WishImportance,
  type WishKind,
  type WishStatus,
} from "./wishes-db";

export type WishPeriod = "7d" | "30d" | "90d" | "all";
export type WishStatusFilter = "" | "apne" | "avsluttet" | WishStatus;

export interface WishFilterInput {
  tema?: string | null;
  meldt?: string | null;
  sok?: string | null;
  lenke?: string | null;
  type?: string | null;
  viktighet?: string | null;
  status?: string | null;
  periode?: string | null;
}

export interface NormalizedWishFilter {
  tema: string;
  meldt: string;
  sok: string;
  lenke: string;
  type: "" | WishKind;
  viktighet: "" | WishImportance;
  status: WishStatusFilter;
  periode: WishPeriod;
}

export type WishFilterKey = keyof NormalizedWishFilter;

export interface FacetOption {
  value: string;
  label: string;
  count: number;
  group?: string;
}

export interface WishFacets {
  tema: FacetOption[];
  meldt: FacetOption[];
  type: FacetOption[];
  viktighet: FacetOption[];
  status: FacetOption[];
  periode: FacetOption[];
}

export interface WishFilterResult {
  items: DecryptedWish[];
  total: number;
  totalUnfiltered: number;
  filter: NormalizedWishFilter;
  facets: WishFacets;
}

const MAX_TEXT_LEN = 200;
const RING_A_SENTINEL = "\uE001";

export const KIND_LABELS: Record<WishKind, string> = {
  feil: "Feil",
  forbedring: "Forbedring",
  ny_funksjon: "Ny funksjon",
  dokumentasjon: "Dokumentasjon",
};

export const IMPORTANCE_LABELS: Record<WishImportance, string> = {
  kritisk: "Kritisk",
  viktig: "Viktig",
  normal: "Normal",
  lav: "Lav",
};

export const STATUS_LABELS: Record<Exclude<WishStatusFilter, "">, string> = {
  apne: "Åpne",
  avsluttet: "Avsluttet",
  new: "Ny",
  needs_answer: "Trenger svar",
  in_progress: "Under arbeid",
  done: "Ferdig",
  declined: "Avslått",
};

export const PERIOD_LABELS: Record<WishPeriod, string> = {
  "7d": "Siste 7 dager",
  "30d": "Siste 30 dager",
  "90d": "Siste 90 dager",
  all: "Alle perioder",
};

const PERIOD_DAYS: Record<Exclude<WishPeriod, "all">, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

/**
 * Lowercases text and folds non-Norwegian diacritics (e.g. é -> e, ü -> u)
 * while preserving `æ`, `ø`, and `å` as distinct letters.
 */
export function foldNorwegianAware(input: string): string {
  if (!input) return "";
  const lower = input.toLowerCase();
  const preserved = lower
    .replace(/a\u030a/g, RING_A_SENTINEL)
    .replace(/\u00e5/g, RING_A_SENTINEL);
  const folded = preserved
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(new RegExp(RING_A_SENTINEL, "g"), "å");
  return folded.replace(/\s+/g, " ").trim();
}

function cleanTextParam(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, MAX_TEXT_LEN);
}

function normalizePeriod(raw: string | null | undefined): WishPeriod {
  const val = cleanTextParam(raw).toLowerCase();
  if (val === "7d" || val === "7") return "7d";
  if (val === "30d" || val === "30") return "30d";
  if (val === "90d" || val === "90") return "90d";
  return "all";
}

function normalizeStatusFilter(raw: string | null | undefined): WishStatusFilter {
  const val = cleanTextParam(raw).toLowerCase();
  if (val === "apne" || val === "open") return "apne";
  if (val === "avsluttet" || val === "closed") return "avsluttet";
  if (isValidWishStatus(val)) return val;
  return "";
}

export function parseWishFilter(
  input: URLSearchParams | WishFilterInput | null | undefined,
): NormalizedWishFilter {
  const get = (key: keyof WishFilterInput): string | null | undefined => {
    if (!input) return undefined;
    if (input instanceof URLSearchParams) return input.get(key);
    return input[key];
  };

  const rawType = cleanTextParam(get("type")).toLowerCase();
  const rawImp = cleanTextParam(get("viktighet")).toLowerCase();

  return {
    tema: cleanTextParam(get("tema")),
    meldt: cleanTextParam(get("meldt")).toLowerCase(),
    sok: cleanTextParam(get("sok")),
    lenke: cleanTextParam(get("lenke")),
    type: isValidWishKind(rawType) ? rawType : "",
    viktighet: isValidWishImportance(rawImp) ? rawImp : "",
    status: normalizeStatusFilter(get("status")),
    periode: normalizePeriod(get("periode")),
  };
}

function buildPlaceGroupMembership(): {
  groupPlaceKeys: Map<string, Set<string>>;
  placeMeta: Map<string, { label: string; groupId: string; groupLabel: string }>;
} {
  const groupPlaceKeys = new Map<string, Set<string>>();
  const placeMeta = new Map<string, { label: string; groupId: string; groupLabel: string }>();

  for (const group of getWishPlaces()) {
    const keys = new Set<string>();
    for (const place of group.places) {
      keys.add(place.key);
      placeMeta.set(place.key, {
        label: place.label,
        groupId: group.id,
        groupLabel: group.label,
      });
    }
    groupPlaceKeys.set(group.id, keys);
  }
  return { groupPlaceKeys, placeMeta };
}

function testDimension(
  wish: DecryptedWish,
  key: WishFilterKey,
  value: string,
  nowMs: number,
  groupPlaceKeys: Map<string, Set<string>>,
): boolean {
  if (!value || (key === "periode" && value === "all")) {
    return true;
  }

  switch (key) {
    case "tema": {
      if (value === "ingen") {
        return wish.placeKey === "former" || wish.placeKey === "ny-side";
      }
      if (value.startsWith("gruppe:")) {
        const groupId = value.slice("gruppe:".length);
        const members = groupPlaceKeys.get(groupId);
        return members ? members.has(wish.placeKey) : false;
      }
      return wish.placeKey === value;
    }
    case "meldt": {
      return wish.reporter.toLowerCase() === value.toLowerCase();
    }
    case "type": {
      return wish.kind === value;
    }
    case "viktighet": {
      return wish.importance === value;
    }
    case "status": {
      if (value === "apne") return isWishOpenStatus(wish.status);
      if (value === "avsluttet") return isWishClosedStatus(wish.status);
      return wish.status === value;
    }
    case "periode": {
      const days = PERIOD_DAYS[value as Exclude<WishPeriod, "all">];
      if (!days) return true;
      const createdMs = Date.parse(wish.createdAt);
      if (!Number.isFinite(createdMs)) return false;
      return createdMs >= nowMs - days * 86_400_000;
    }
    case "lenke": {
      const needle = value.toLowerCase();
      return wish.link.toLowerCase().includes(needle);
    }
    case "sok": {
      const terms = foldNorwegianAware(value).split(" ").filter(Boolean);
      if (terms.length === 0) return true;
      const haystack = foldNorwegianAware(`${wish.publicId} ${wish.title} ${wish.description}`);
      return terms.every((term) => haystack.includes(term));
    }
  }
}

export function matchesWishFilter(
  wish: DecryptedWish,
  filter: NormalizedWishFilter,
  opts?: { except?: WishFilterKey; nowMs?: number; groupPlaceKeys?: Map<string, Set<string>> },
): boolean {
  const nowMs = opts?.nowMs ?? Date.now();
  const groupPlaceKeys = opts?.groupPlaceKeys ?? buildPlaceGroupMembership().groupPlaceKeys;
  const keys: WishFilterKey[] = [
    "tema",
    "meldt",
    "sok",
    "lenke",
    "type",
    "viktighet",
    "status",
    "periode",
  ];

  for (const key of keys) {
    if (key === opts?.except) continue;
    const val = filter[key];
    if (!testDimension(wish, key, val, nowMs, groupPlaceKeys)) {
      return false;
    }
  }
  return true;
}

function countFacetOptions(
  allWishes: readonly DecryptedWish[],
  filter: NormalizedWishFilter,
  key: WishFilterKey,
  candidates: Array<{ value: string; label: string; group?: string }>,
  nowMs: number,
  groupPlaceKeys: Map<string, Set<string>>,
): FacetOption[] {
  // Filter wishes by all OTHER dimensions (excluding `key`)
  const rest = allWishes.filter((w) =>
    matchesWishFilter(w, filter, { except: key, nowMs, groupPlaceKeys }),
  );
  const selected = filter[key];
  const out: FacetOption[] = [];

  for (const cand of candidates) {
    let count = 0;
    for (const wish of rest) {
      if (testDimension(wish, key, cand.value, nowMs, groupPlaceKeys)) {
        count++;
      }
    }
    if (count > 0 || (selected !== "" && selected === cand.value)) {
      out.push({
        value: cand.value,
        label: cand.label,
        count,
        ...(cand.group ? { group: cand.group } : {}),
      });
    }
  }

  return out;
}

export function applyWishFilter(
  allWishes: readonly DecryptedWish[],
  filter: NormalizedWishFilter,
  nowMs = Date.now(),
): WishFilterResult {
  const { groupPlaceKeys } = buildPlaceGroupMembership();
  const items = allWishes.filter((w) =>
    matchesWishFilter(w, filter, { nowMs, groupPlaceKeys }),
  );

  // Build candidate lists for each facet dimension
  const temaCandidates: Array<{ value: string; label: string; group?: string }> = [];
  for (const group of getWishPlaces()) {
    if (group.id !== "generelt") {
      temaCandidates.push({
        value: `gruppe:${group.id}`,
        label: `Alle i ${group.label}`,
        group: group.label,
      });
    }
    for (const place of group.places) {
      temaCandidates.push({
        value: place.key,
        label: place.label,
        group: group.label,
      });
    }
  }
  // Include any historical place_keys present in wishes that may no longer be in manifest
  const knownTemaValues = new Set(temaCandidates.map((c) => c.value));
  for (const wish of allWishes) {
    if (!knownTemaValues.has(wish.placeKey)) {
      knownTemaValues.add(wish.placeKey);
      temaCandidates.push({
        value: wish.placeKey,
        label: wish.placeKey,
        group: "Annet",
      });
    }
  }

  const reporters = Array.from(new Set(allWishes.map((w) => w.reporter))).sort((a, b) =>
    a.localeCompare(b),
  );
  const meldtCandidates = reporters.map((r) => ({ value: r, label: r }));

  const typeCandidates = (Object.keys(KIND_LABELS) as WishKind[]).map((k) => ({
    value: k,
    label: KIND_LABELS[k],
  }));

  const viktighetCandidates = (Object.keys(IMPORTANCE_LABELS) as WishImportance[]).map((imp) => ({
    value: imp,
    label: IMPORTANCE_LABELS[imp],
  }));

  const statusOrder: Array<Exclude<WishStatusFilter, "">> = [
    "apne",
    "avsluttet",
    "new",
    "needs_answer",
    "in_progress",
    "done",
    "declined",
  ];
  const statusCandidates = statusOrder.map((s) => ({
    value: s,
    label: STATUS_LABELS[s],
  }));

  const periodeOrder: WishPeriod[] = ["7d", "30d", "90d", "all"];
  const periodeCandidates = periodeOrder.map((p) => ({
    value: p,
    label: PERIOD_LABELS[p],
  }));

  const facets: WishFacets = {
    tema: countFacetOptions(allWishes, filter, "tema", temaCandidates, nowMs, groupPlaceKeys),
    meldt: countFacetOptions(allWishes, filter, "meldt", meldtCandidates, nowMs, groupPlaceKeys),
    type: countFacetOptions(allWishes, filter, "type", typeCandidates, nowMs, groupPlaceKeys),
    viktighet: countFacetOptions(
      allWishes,
      filter,
      "viktighet",
      viktighetCandidates,
      nowMs,
      groupPlaceKeys,
    ),
    status: countFacetOptions(allWishes, filter, "status", statusCandidates, nowMs, groupPlaceKeys),
    periode: countFacetOptions(
      allWishes,
      filter,
      "periode",
      periodeCandidates,
      nowMs,
      groupPlaceKeys,
    ),
  };

  return {
    items,
    total: items.length,
    totalUnfiltered: allWishes.length,
    filter,
    facets,
  };
}
