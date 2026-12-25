"use client";

import { useEffect, useRef } from "react";
import {
  DEFAULT_THEME,
  LIGHT_THEME_KEY,
  THEME_EVENT,
  VALID_THEMES,
  applyThemeDom,
  getTheme,
  isDarkTheme,
  type Theme,
} from "@/lib/theme";

const VALID_SET: ReadonlySet<string> = new Set(VALID_THEMES);

function resolveLightPrintTheme(): Theme {
  try {
    const remembered = localStorage.getItem(LIGHT_THEME_KEY);
    if (remembered && VALID_SET.has(remembered) && !isDarkTheme(remembered as Theme)) {
      return remembered as Theme;
    }
  } catch {
    /* private mode: fall back to canonical light-green default */
  }
  return DEFAULT_THEME;
}

/**
 * Temporarily switches dark themes (dark / paper) to a light theme on beforeprint
 * so Canvas, D3, and Recharts redraw with high-contrast light tokens, then restores
 * the user's active theme on afterprint.
 */
export function PrintThemeGuard() {
  const restoreRef = useRef<Theme | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const enterPrint = () => {
      if (restoreRef.current) return;
      const d = document.documentElement;
      if (d.getAttribute("data-print-theme") === "keep") return;

      const current = getTheme();
      if (!isDarkTheme(current)) return;

      restoreRef.current = current;
      applyThemeDom(resolveLightPrintTheme());
      window.dispatchEvent(new Event(THEME_EVENT));
    };

    const exitPrint = () => {
      const saved = restoreRef.current;
      if (!saved) return;
      restoreRef.current = null;

      applyThemeDom(saved);
      window.dispatchEvent(new Event(THEME_EVENT));
    };

    window.addEventListener("beforeprint", enterPrint);
    window.addEventListener("afterprint", exitPrint);

    const mql = typeof window.matchMedia === "function" ? window.matchMedia("print") : null;
    const onMediaChange = (e: MediaQueryListEvent) => {
      if (e.matches) enterPrint();
      else exitPrint();
    };
    mql?.addEventListener?.("change", onMediaChange);

    return () => {
      window.removeEventListener("beforeprint", enterPrint);
      window.removeEventListener("afterprint", exitPrint);
      mql?.removeEventListener?.("change", onMediaChange);
      exitPrint();
    };
  }, []);

  return null;
}

export default PrintThemeGuard;
