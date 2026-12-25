"use client";

/**
 * Pulse themes & motion preference — six canonical themes with Light green
 * (#f0f5ec) as the :root default, plus explicit Motion toggle (shell-motion).
 * Tokens live in globals.css; canvas/graph consumers read CSS vars at draw
 * time and re-render on useTheme().
 */

import { useSyncExternalStore } from "react";
import {
  DEFAULT_THEME,
  FARGER_KEY,
  LEGACY_THEME_KEY,
  LIGHT_THEME_KEY,
  MOTION_KEY,
  THEME_BG,
  THEME_KEY,
  VALID_THEMES,
  type MotionPref,
  type PulseTheme,
  type StudioTheme,
  type Theme,
} from "./theme-script";

export {
  DEFAULT_THEME,
  LEGACY_THEME_KEY,
  LIGHT_THEME_KEY,
  MOTION_KEY,
  THEME_BG,
  THEME_KEY,
  VALID_THEMES,
  type MotionPref,
  type PulseTheme,
  type StudioTheme,
  type Theme,
};

export interface ThemeOption {
  id: PulseTheme;
  label: string;
  altLabel: string;
  group: "light" | "dark";
  ground: string;
  accent: string;
  primary: string;
  onPrimary: string;
  accentTone: string;
  ink: string;
  muted: string;
  border: string;
  borderStrong: string;
}

export const THEMES: ThemeOption[] = [
  {
    id: "light-green",
    label: "Light green",
    altLabel: "Lys grønn",
    group: "light",
    ground: "#f0f5ec",
    accent: "#0e768e",
    primary: "#0e768e",
    onPrimary: "#ffffff",
    accentTone: "#e0a94f",
    ink: "#1e2b22",
    muted: "#4d5a50",
    border: "#cad1c8",
    borderStrong: "#b5bcb3",
  },
  {
    id: "dark",
    label: "Dark",
    altLabel: "Mørk",
    group: "dark",
    ground: "#111111",
    accent: "#3fb2c9",
    primary: "#3fb2c9",
    onPrimary: "#06232a",
    accentTone: "#f5c451",
    ink: "#f0e8d8",
    muted: "#98a8b3",
    border: "#393835",
    borderStrong: "#4f4d49",
  },
  {
    id: "light",
    label: "Light yellow",
    altLabel: "Lys gul",
    group: "light",
    ground: "#fff7ed",
    accent: "#9a5800",
    primary: "#9a5800",
    onPrimary: "#fff7ed",
    accentTone: "#efaf5d",
    ink: "#292524",
    muted: "#57534e",
    border: "#d8d1c9",
    borderStrong: "#c3bcb5",
  },
  {
    id: "light-pink",
    label: "Light pink",
    altLabel: "Lys rosa",
    group: "light",
    ground: "#fcf2f5",
    accent: "#8e3563",
    primary: "#8e3563",
    onPrimary: "#fcf2f5",
    accentTone: "#e8a45c",
    ink: "#2c2127",
    muted: "#5e4f57",
    border: "#d7ccd0",
    borderStrong: "#c2b7bb",
  },
  {
    id: "paper",
    label: "Paper",
    altLabel: "Papir",
    group: "dark",
    ground: "#191919",
    accent: "#ebebea",
    primary: "#ebebea",
    onPrimary: "#191919",
    accentTone: "#ca9849",
    ink: "#e3e2e0",
    muted: "#9b9b9b",
    border: "#3d3d3d",
    borderStrong: "#525151",
  },
  {
    id: "paper-light",
    label: "Light paper",
    altLabel: "Lys papir",
    group: "light",
    ground: "#ffffff",
    accent: "#191919",
    primary: "#191919",
    onPrimary: "#ffffff",
    accentTone: "#cb912f",
    ink: "#252525",
    muted: "#6b6b6b",
    border: "#d8d8d8",
    borderStrong: "#c2c2c2",
  },
];

export const THEME_EVENT = "shell-theme-change";
export const MOTION_EVENT = "shell-motion-change";

const THEME_SET: ReadonlySet<string> = new Set(VALID_THEMES);

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => { finished?: Promise<unknown> };
};

export function isDarkTheme(theme: Theme): boolean {
  return theme === "dark" || theme === "paper" || theme.endsWith("-mork");
}

function erPulseTheme(value: unknown): value is PulseTheme {
  return typeof value === "string" && THEME_SET.has(value);
}

function erNy(): boolean {
  return document.documentElement.getAttribute("data-visning") === "ny";
}

/** Utseendet fra settet, lest av attributtene studio.js holder oppdatert. */
function studioTheme(): StudioTheme {
  const d = document.documentElement;
  return `${d.getAttribute("data-stil") || "terminal"}-${d.getAttribute("data-base") === "lys" ? "lys" : "mork"}`;
}

/** Det temaet valgene sier at siden skal ha, uansett hva som står på <html> akkurat nå. */
function lagretTema(): Theme {
  try {
    if (erNy()) {
      const farger = localStorage.getItem(FARGER_KEY);
      return erPulseTheme(farger) ? farger : studioTheme();
    }
    const raw = localStorage.getItem(THEME_KEY);
    if (erPulseTheme(raw)) return raw;
    const legacy = localStorage.getItem(LEGACY_THEME_KEY);
    if (erPulseTheme(legacy)) {
      localStorage.setItem(THEME_KEY, legacy);
      return legacy;
    }
  } catch {
    /* privat modus: standarden gjelder */
  }
  return erNy() ? studioTheme() : DEFAULT_THEME;
}

/** Bunnfargen til temaet. Settet har sine egne farger, så den leses av siden. */
export function themeGround(theme: Theme): string {
  return erPulseTheme(theme) ? THEME_BG[theme] : cssVar("--bg", "#282828");
}

function validTheme(value: unknown): PulseTheme {
  return erPulseTheme(value) ? value : DEFAULT_THEME;
}

function validMotion(value: unknown): MotionPref {
  return value === "off" ? "off" : "on";
}

/** Update or create the <meta name="theme-color"> element to match the active ground color. */
export function updateThemeColorMeta(color: string) {
  if (typeof document === "undefined") return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head?.appendChild(meta);
  }
  meta.content = color;
}

/** Swap favicon / apple-touch-icon links to match dark vs light polarity. */
function swapIcons(theme: Theme) {
  const polarity = isDarkTheme(theme) ? "dark" : "light";
  document
    .querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')
    .forEach((link) => {
      const href = link.getAttribute("href") ?? "";
      const next = href.replace(/(pulse-(?:icon|touch))-(?:dark|light)/, `$1-${polarity}`);
      if (next !== href) link.setAttribute("href", next);
    });
}

/** Apply canonical theme attributes, ground color, theme-color meta, and icon polarity to DOM. */
export function applyThemeDom(theme: Theme) {
  const d = document.documentElement;
  const dark = isDarkTheme(theme);
  // Uten data-theme gjelder utseendet fra settet, og da holder studio.js selv styr på lyst og mørkt.
  if (erPulseTheme(theme)) d.setAttribute("data-theme", theme);
  else if (d.hasAttribute("data-theme")) d.removeAttribute("data-theme");
  d.classList.toggle("dark", dark);
  d.style.colorScheme = dark ? "dark" : "light";
  const bg = themeGround(theme);
  d.style.backgroundColor = erPulseTheme(theme) ? bg : "";
  updateThemeColorMeta(bg);
  swapIcons(theme);
}

function applyTheme(theme: Theme, instant = false) {
  const d = document.documentElement;
  if (instant) {
    d.classList.add("theme-switching");
  }
  applyThemeDom(theme);
  if (instant) {
    requestAnimationFrame(() => {
      d.classList.remove("theme-switching");
    });
  }
}

function applyMotion(pref: MotionPref) {
  const d = document.documentElement;
  if (pref === "off") {
    d.setAttribute("data-motion", "off");
  } else {
    d.removeAttribute("data-motion");
  }
}

export function getTheme(): Theme {
  if (typeof document === "undefined") return DEFAULT_THEME;
  const attr = document.documentElement.getAttribute("data-theme");
  if (erPulseTheme(attr)) return attr;
  return erNy() ? studioTheme() : DEFAULT_THEME;
}

export function setTheme(theme: Theme) {
  const next: Theme = erPulseTheme(theme) || !theme.includes("-") ? validTheme(theme) : theme;
  try {
    // Hver visning husker sitt eget valg, så den gamle står slik den var når han går tilbake.
    if (erNy()) localStorage.setItem(FARGER_KEY, erPulseTheme(next) ? next : "studio");
    else localStorage.setItem(THEME_KEY, next);
    if (erPulseTheme(next) && !isDarkTheme(next)) {
      localStorage.setItem(LIGHT_THEME_KEY, next);
    }
  } catch {
    /* private mode: choice persists for current page lifetime */
  }

  if (typeof document === "undefined") return;

  const doc = document as DocumentWithViewTransition;
  const canTransition =
    typeof doc.startViewTransition === "function" &&
    getMotion() !== "off" &&
    !document.hidden;

  if (canTransition) {
    try {
      doc.startViewTransition!(() => {
        applyThemeDom(next);
        window.dispatchEvent(new Event(THEME_EVENT));
      });
      return;
    } catch {
      /* fall through to instant swap if browser rejects transition */
    }
  }

  applyTheme(next, true);
  window.dispatchEvent(new Event(THEME_EVENT));
}

/** Switch between dark and the last remembered light theme (default light-green). */
export function toggleLightDark() {
  const current = getTheme();
  if (!erPulseTheme(current)) {
    window.Studio?.velg({ base: isDarkTheme(current) ? "lys" : "mork" });
    return;
  }
  if (isDarkTheme(current)) {
    let lastLight: Theme = DEFAULT_THEME;
    try {
      const raw = localStorage.getItem(LIGHT_THEME_KEY);
      if (raw && THEME_SET.has(raw) && !isDarkTheme(raw as Theme)) {
        lastLight = raw as Theme;
      }
    } catch {
      /* ignore */
    }
    setTheme(lastLight);
  } else {
    setTheme("dark");
  }
}

export function getMotion(): MotionPref {
  if (typeof document === "undefined") return "on";
  return document.documentElement.getAttribute("data-motion") === "off" ? "off" : "on";
}

export function setMotion(pref: MotionPref) {
  const next = validMotion(pref);
  applyMotion(next);
  try {
    localStorage.setItem(MOTION_KEY, next);
  } catch {
    /* private mode */
  }
  window.dispatchEvent(new Event(MOTION_EVENT));
}

export function toggleMotion() {
  setMotion(getMotion() === "off" ? "on" : "off");
}

/**
 * Re-apply stored theme and motion after client mount (recovers if Next rebuilds <html>
 * after a redirect or error shell).
 */
export function syncStoredTheme() {
  const stored = lagretTema();
  let storedMotion: MotionPref = "on";
  try {
    storedMotion = validMotion(localStorage.getItem(MOTION_KEY));
  } catch {
    /* keep defaults */
  }
  swapIcons(stored);
  const dark = isDarkTheme(stored);
  const expectedBg = themeGround(stored);
  if (
    getTheme() !== stored ||
    document.documentElement.classList.contains("dark") !== dark ||
    (erPulseTheme(stored) && document.documentElement.style.backgroundColor === "")
  ) {
    applyTheme(stored, false);
    window.dispatchEvent(new Event(THEME_EVENT));
  } else {
    updateThemeColorMeta(expectedBg);
  }
  if (getMotion() !== storedMotion) {
    applyMotion(storedMotion);
    window.dispatchEvent(new Event(MOTION_EVENT));
  }
}

/**
 * Følger utseendet fra settet. studio.js kaller lytteren hver gang noe i panelet eller på maskinen endres. Står et av de
 * seks temaene på siden (også mens den skrives ut), er det temaet som avgjør lyst og mørkt, ikke settet.
 */
export function watchStudio(): () => void {
  let sist: Theme = getTheme();
  return (
    window.Studio?.ved(() => {
      const d = document.documentElement;
      const attr = d.getAttribute("data-theme");
      if (erPulseTheme(attr)) {
        d.style.colorScheme = isDarkTheme(attr) ? "dark" : "light";
        return;
      }
      const theme = getTheme();
      applyThemeDom(theme);
      if (theme === sist) return;
      sist = theme;
      window.dispatchEvent(new Event(THEME_EVENT));
    }) ?? (() => {})
  );
}

/** Next re-inserts metadata icon links on hydration and navigation; keep them synced to theme polarity. */
export function watchIcons() {
  const observer = new MutationObserver(() => swapIcons(getTheme()));
  observer.observe(document.head, { childList: true });
  return () => observer.disconnect();
}

function subscribeTheme(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== (erNy() ? FARGER_KEY : THEME_KEY)) return;
    applyTheme(lagretTema(), true);
    onChange();
  };
  window.addEventListener(THEME_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(THEME_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

function subscribeMotion(onChange: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (e.key !== MOTION_KEY) return;
    applyMotion(validMotion(e.newValue));
    onChange();
  };
  window.addEventListener(MOTION_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(MOTION_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Active theme; canvas/graph consumers include this in their redraw deps. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, getTheme, () => DEFAULT_THEME);
}

/** Explicit motion preference ("on" | "off"). */
export function useMotion(): MotionPref {
  return useSyncExternalStore(subscribeMotion, getMotion, () => "on");
}

/** Resolve a CSS custom property to its current value (for canvas and graph libraries). */
export function cssVar(name: string, fallback = ""): string {
  if (typeof document === "undefined") return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
