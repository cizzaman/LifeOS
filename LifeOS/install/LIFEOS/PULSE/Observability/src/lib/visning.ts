"use client";

/**
 * Visningen (ny eller gammel) og hvor mange rader boksene på forsiden viser. Adressen avgjør visningen: themeScript()
 * setter data-visning før siden tegnes. Radene velges i «Innstillinger», og panelet fra settet lagrer verdien.
 */

import { useSyncExternalStore } from "react";
import { NY_PORT } from "./theme-script";

export type Visning = "ny" | "gammel";

const RADER_KEY = "studio_pulse_rader";
const RADER_STANDARD = 3;
const RADER_EVENT = "pulse:rader";

const aldri = () => () => {};

/** Den gamle er styrende, også i de ferdige HTML-filene. */
export function useVisning(): Visning {
  return useSyncExternalStore(
    aldri,
    () => (document.documentElement.getAttribute("data-visning") === "ny" ? "ny" : "gammel"),
    () => "gammel",
  );
}

/** Den nye visningen av siden du står på. Uten https er det ingen adresse å gå til, for bare Tailscale Serve har den. */
export function apneNyVisning() {
  const { hostname, pathname, search, hash } = window.location;
  window.location.href = `https://${hostname}:${NY_PORT}${pathname}${search}${hash}`;
}

export function useHarNyVisning(): boolean {
  return useSyncExternalStore(aldri, () => window.location.protocol === "https:" && window.location.port !== NY_PORT, () => false);
}

function lesRader(): number {
  try {
    const n = Number(localStorage.getItem(RADER_KEY));
    return n === 5 || n === 7 ? n : RADER_STANDARD;
  } catch {
    return RADER_STANDARD;
  }
}

export function meldRader() {
  window.dispatchEvent(new Event(RADER_EVENT));
}

function lyttRader(endret: () => void) {
  const fraFane = (e: StorageEvent) => e.key === RADER_KEY && endret();
  window.addEventListener(RADER_EVENT, endret);
  window.addEventListener("storage", fraFane);
  return () => {
    window.removeEventListener(RADER_EVENT, endret);
    window.removeEventListener("storage", fraFane);
  };
}

export function useRader(): number {
  return useSyncExternalStore(lyttRader, lesRader, () => RADER_STANDARD);
}
