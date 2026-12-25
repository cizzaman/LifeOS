/**
 * Travel Pulse module — read-only surface over USER/TRAVEL/travel.json
 * (moved from Data Driven Body /travel/).
 *
 * Holds ZERO private data in the repo; reads the private USER JSON file on demand.
 *
 * Routes:
 *   GET /api/travel         → { available, updatedAt, stats, places, visits }
 *   GET /api/travel/status  → module health
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const MODULE_NAME = "travel";
const state = { running: false };

export interface TravelVisit {
  id: number;
  place_id: number;
  visit_key: string;
  arrival_date: string;
  departure_date: string | null;
  title: string;
  purpose: string | null;
  training_focus: string | null;
  notes: string | null;
}

export interface TravelPlace {
  id: number;
  place_key: string;
  label: string;
  country_code: string | null;
  country_name: string | null;
  region: string | null;
  city: string | null;
  latitude: number;
  longitude: number;
  place_type: string;
  status: string;
  first_seen_date: string | null;
  last_seen_date: string | null;
  notes: string | null;
  visits: TravelVisit[];
  aliases: string[];
}

export function defaultTravelPath(): string {
  if (process.env.LIFEOS_TRAVEL_PATH) return resolve(process.env.LIFEOS_TRAVEL_PATH);
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(claudeDir, "LIFEOS", "USER", "TRAVEL", "travel.json");
}

function isVisited(place: { status: string; visits: TravelVisit[] }): boolean {
  if (place.status === "visited" || place.status === "home" || place.status === "lived") return true;
  const today = new Date().toISOString().slice(0, 10);
  return place.visits.some((v) => v.arrival_date && v.arrival_date <= today);
}

function isWishlist(place: { status: string; visits: TravelVisit[] }): boolean {
  return (place.status === "planned" || place.status === "candidate") && !isVisited(place);
}

export function loadTravel(filePath = defaultTravelPath()) {
  if (!existsSync(filePath)) {
    return {
      available: false,
      updatedAt: null,
      stats: {
        places: 0,
        visitedPlaces: 0,
        wishlistPlaces: 0,
        countries: 0,
        visits: 0,
        visitedCountryCodes: [] as string[],
        wishlistCountryCodes: [] as string[],
      },
      places: [] as TravelPlace[],
      visits: [] as TravelVisit[],
    };
  }

  const st = statSync(filePath);
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
    places?: Array<Record<string, any>>;
    visits?: Array<Record<string, any>>;
    aliases?: Array<Record<string, any>>;
  };

  const visitsByPlace = new Map<number, TravelVisit[]>();
  const allVisits: TravelVisit[] = [];
  for (const v of raw.visits ?? []) {
    const visit: TravelVisit = {
      id: Number(v.id ?? 0),
      place_id: Number(v.place_id ?? 0),
      visit_key: String(v.visit_key ?? ""),
      arrival_date: String(v.arrival_date ?? ""),
      departure_date: v.departure_date ? String(v.departure_date) : null,
      title: String(v.title ?? ""),
      purpose: v.purpose ? String(v.purpose) : null,
      training_focus: v.training_focus ? String(v.training_focus) : null,
      notes: v.notes ? String(v.notes) : null,
    };
    allVisits.push(visit);
    if (!visitsByPlace.has(visit.place_id)) visitsByPlace.set(visit.place_id, []);
    visitsByPlace.get(visit.place_id)!.push(visit);
  }
  for (const list of visitsByPlace.values()) {
    list.sort((a, b) => (b.arrival_date || "").localeCompare(a.arrival_date || ""));
  }

  const aliasesByPlace = new Map<number, string[]>();
  for (const a of raw.aliases ?? []) {
    const pid = Number(a.place_id ?? 0);
    const alias = String(a.alias ?? "").trim();
    if (!alias) continue;
    if (!aliasesByPlace.has(pid)) aliasesByPlace.set(pid, []);
    aliasesByPlace.get(pid)!.push(alias);
  }

  const places: TravelPlace[] = (raw.places ?? [])
    .filter((p) => Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude)))
    .map((p) => {
      const id = Number(p.id ?? 0);
      return {
        id,
        place_key: String(p.place_key ?? id),
        label: String(p.label ?? p.city ?? p.place_key ?? ""),
        country_code: p.country_code ? String(p.country_code).toUpperCase() : null,
        country_name: p.country_name ? String(p.country_name) : null,
        region: p.region ? String(p.region) : null,
        city: p.city ? String(p.city) : null,
        latitude: Number(p.latitude),
        longitude: Number(p.longitude),
        place_type: String(p.place_type ?? "city"),
        status: String(p.status ?? "visited"),
        first_seen_date: p.first_seen_date ? String(p.first_seen_date) : null,
        last_seen_date: p.last_seen_date ? String(p.last_seen_date) : null,
        notes: p.notes ? String(p.notes) : null,
        visits: visitsByPlace.get(id) ?? [],
        aliases: aliasesByPlace.get(id) ?? [],
      };
    });

  const visitedPlaces = places.filter(isVisited);
  const wishlistPlaces = places.filter(isWishlist);
  const visitedCountryCodes = [...new Set(visitedPlaces.map((p) => p.country_code).filter((c): c is string => Boolean(c)))].sort();
  const wishlistCountryCodes = [
    ...new Set(
      wishlistPlaces
        .map((p) => p.country_code)
        .filter((c): c is string => Boolean(c) && !visitedCountryCodes.includes(c)),
    ),
  ].sort();

  return {
    available: true,
    updatedAt: st.mtime.toISOString(),
    stats: {
      places: places.length,
      visitedPlaces: visitedPlaces.length,
      wishlistPlaces: wishlistPlaces.length,
      countries: visitedCountryCodes.length,
      visits: allVisits.length,
      visitedCountryCodes,
      wishlistCountryCodes,
    },
    places,
    visits: allVisits,
  };
}

export async function start(): Promise<void> {
  state.running = true;
  console.log(`[${MODULE_NAME}] started`);
}

export async function stop(): Promise<void> {
  state.running = false;
}

export function health(): { status: string; details?: Record<string, unknown> } {
  try {
    const data = loadTravel();
    return {
      status: state.running ? "healthy" : "stopped",
      details: { places: data.stats.places, countries: data.stats.countries, visits: data.stats.visits },
    };
  } catch {
    return { status: "degraded", details: { places: 0 } };
  }
}

export async function handleRequest(_req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/travel/, "") || "/";
  if (sub === "/" || sub === "/list") {
    return Response.json(loadTravel(), { headers: { "Cache-Control": "no-store" } });
  }
  if (sub === "/status" || sub === "/health") {
    return Response.json(health());
  }
  return null;
}
