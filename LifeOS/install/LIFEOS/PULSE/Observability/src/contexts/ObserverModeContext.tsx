"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export const OBSERVER_STORAGE_KEY = "pulse-observer-mode";

export interface ServerReadOnlyState {
  active: boolean;
  permanent: boolean;
  expiresAt: string | null;
  remainingSeconds: number;
  startedBy: string | null;
}

const DEFAULT_READONLY_STATE: ServerReadOnlyState = {
  active: false,
  permanent: false,
  expiresAt: null,
  remainingSeconds: 0,
  startedBy: null,
};

export interface ObserverModeContextValue {
  /** Client visual observer/privacy blur mode. */
  observerMode: boolean;
  toggleObserverMode: () => void;
  /** Server-enforced read-only / Demo Lock mode (F-134). */
  readOnly: boolean;
  readOnlyState: ServerReadOnlyState;
  readOnlyBusy: boolean;
  readOnlyError: string | null;
  /** True when either Observer blur mode OR server Read-only mode is active. */
  isLocked: boolean;
  enableReadOnlyMode: (minutes?: number) => Promise<boolean>;
  disableReadOnlyMode: () => Promise<boolean>;
  refreshReadOnly: () => Promise<void>;
}

const ObserverModeContext = createContext<ObserverModeContextValue>({
  observerMode: false,
  toggleObserverMode: () => {},
  readOnly: false,
  readOnlyState: DEFAULT_READONLY_STATE,
  readOnlyBusy: false,
  readOnlyError: null,
  isLocked: false,
  enableReadOnlyMode: async () => false,
  disableReadOnlyMode: async () => false,
  refreshReadOnly: async () => {},
});

function parseServerReadOnly(raw: unknown): ServerReadOnlyState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const target =
    obj.readOnly && typeof obj.readOnly === "object"
      ? (obj.readOnly as Record<string, unknown>)
      : obj;
  if (typeof target.active !== "boolean") return null;
  return {
    active: target.active,
    permanent: Boolean(target.permanent),
    expiresAt: typeof target.expiresAt === "string" ? target.expiresAt : null,
    remainingSeconds:
      typeof target.remainingSeconds === "number" && Number.isFinite(target.remainingSeconds)
        ? Math.max(0, Math.floor(target.remainingSeconds))
        : 0,
    startedBy: typeof target.startedBy === "string" ? target.startedBy : null,
  };
}

export function ObserverModeProvider({ children }: { children: ReactNode }) {
  const [observerMode, setObserverMode] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [readOnlyState, setReadOnlyState] = useState<ServerReadOnlyState>(DEFAULT_READONLY_STATE);
  const [readOnlyBusy, setReadOnlyBusy] = useState(false);
  const [readOnlyError, setReadOnlyError] = useState<string | null>(null);

  // Hydrate Observer mode from localStorage (pre-paint script already set html class).
  useEffect(() => {
    try {
      setObserverMode(localStorage.getItem(OBSERVER_STORAGE_KEY) === "1");
    } catch {
      /* ignore */
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    document.documentElement.classList.toggle("observer-active", observerMode);
    try {
      localStorage.setItem(OBSERVER_STORAGE_KEY, observerMode ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [observerMode, hydrated]);

  // Reflect server read-only state on <html> for styling hooks.
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.classList.toggle("readonly-active", readOnlyState.active);
  }, [readOnlyState.active]);

  const refreshReadOnly = useCallback(async () => {
    try {
      const res = await fetch("/api/system/readonly", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      const parsed = parseServerReadOnly(json);
      if (parsed) {
        setReadOnlyState(parsed);
        setReadOnlyError(null);
      }
    } catch {
      /* fail soft if daemon is offline or older */
    }
  }, []);

  // Poll server read-only status every 30s
  useEffect(() => {
    void refreshReadOnly();
    const timer = window.setInterval(() => {
      void refreshReadOnly();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refreshReadOnly]);

  // Live 1s countdown while a timed Demo Lock session is active
  useEffect(() => {
    if (!readOnlyState.active || readOnlyState.permanent || !readOnlyState.expiresAt) return;
    const expiresMs = Date.parse(readOnlyState.expiresAt);
    if (Number.isNaN(expiresMs)) return;

    const tick = () => {
      const remaining = Math.max(0, Math.ceil((expiresMs - Date.now()) / 1000));
      setReadOnlyState((prev) => {
        if (!prev.active || prev.permanent) return prev;
        if (remaining <= 0) {
          void refreshReadOnly();
          return { ...DEFAULT_READONLY_STATE };
        }
        if (prev.remainingSeconds === remaining) return prev;
        return { ...prev, remainingSeconds: remaining };
      });
    };

    const interval = window.setInterval(tick, 1000);
    return () => window.clearInterval(interval);
  }, [readOnlyState.active, readOnlyState.permanent, readOnlyState.expiresAt, refreshReadOnly]);

  const enableReadOnlyMode = useCallback(async (minutes = 30): Promise<boolean> => {
    setReadOnlyBusy(true);
    setReadOnlyError(null);
    try {
      const res = await fetch("/api/system/readonly", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, minutes }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setReadOnlyError(
          typeof json?.message === "string" ? json.message : "Kunne ikke aktivere lesemodus.",
        );
        return false;
      }
      const parsed = parseServerReadOnly(json);
      if (parsed) setReadOnlyState(parsed);
      return true;
    } catch {
      setReadOnlyError("Nettverksfeil ved aktivering av lesemodus.");
      return false;
    } finally {
      setReadOnlyBusy(false);
    }
  }, []);

  const disableReadOnlyMode = useCallback(async (): Promise<boolean> => {
    setReadOnlyBusy(true);
    setReadOnlyError(null);
    try {
      const res = await fetch("/api/system/readonly", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        setReadOnlyError(
          typeof json?.message === "string" ? json.message : "Kunne ikke avslutte lesemodus.",
        );
        return false;
      }
      const parsed = parseServerReadOnly(json);
      if (parsed) setReadOnlyState(parsed);
      return true;
    } catch {
      setReadOnlyError("Nettverksfeil ved avslutning av lesemodus.");
      return false;
    } finally {
      setReadOnlyBusy(false);
    }
  }, []);

  const toggleObserverMode = useCallback(() => {
    setObserverMode((prev) => !prev);
  }, []);

  const value = useMemo<ObserverModeContextValue>(
    () => ({
      observerMode,
      toggleObserverMode,
      readOnly: readOnlyState.active,
      readOnlyState,
      readOnlyBusy,
      readOnlyError,
      isLocked: observerMode || readOnlyState.active,
      enableReadOnlyMode,
      disableReadOnlyMode,
      refreshReadOnly,
    }),
    [
      observerMode,
      toggleObserverMode,
      readOnlyState,
      readOnlyBusy,
      readOnlyError,
      enableReadOnlyMode,
      disableReadOnlyMode,
      refreshReadOnly,
    ],
  );

  return (
    <ObserverModeContext.Provider value={value}>
      {children}
    </ObserverModeContext.Provider>
  );
}

export function useObserverMode() {
  return useContext(ObserverModeContext);
}
