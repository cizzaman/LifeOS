"use client";

/**
 * Active page & selected-row context for the global Ask panel (F-080).
 *
 * Collects live `pathname`, active tab label, and any currently highlighted
 * table row (`.is-key-row` managed by `KeyboardProvider`) so `Ctrl/⌘+Shift+J`
 * and `a` can attach grounded page/row context to Ask queries.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { getActiveTabLabel, type SelectedRowSnapshot } from "@/lib/shortcuts";

export interface AskContextSnapshot {
  path: string;
  tab: string | null;
  selectedRow: SelectedRowSnapshot | null;
}

export interface AskContextValue {
  pathname: string;
  activeTab: string | null;
  selectedRow: SelectedRowSnapshot | null;
  setActiveTab: (tab: string | null) => void;
  setSelectedRow: (row: SelectedRowSnapshot | null) => void;
  clearSelectedRow: () => void;
  getContextSnapshot: () => AskContextSnapshot;
}

const AskContext = createContext<AskContextValue>({
  pathname: "/",
  activeTab: null,
  selectedRow: null,
  setActiveTab: () => {},
  setSelectedRow: () => {},
  clearSelectedRow: () => {},
  getContextSnapshot: () => ({ path: "/", tab: null, selectedRow: null }),
});

export function AskProvider({ children }: { children: ReactNode }) {
  const rawPathname = usePathname();
  const pathname = rawPathname || "/";
  const [explicitTab, setExplicitTab] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<SelectedRowSnapshot | null>(null);

  // Clear row and explicit tab overrides on route navigation
  useEffect(() => {
    setExplicitTab(null);
    setSelectedRow(null);
  }, [pathname]);

  const clearSelectedRow = useCallback(() => {
    setSelectedRow(null);
  }, []);

  const getContextSnapshot = useCallback((): AskContextSnapshot => {
    const domTab = typeof document !== "undefined" ? getActiveTabLabel(document) : null;
    return {
      path: pathname,
      tab: explicitTab ?? domTab,
      selectedRow,
    };
  }, [pathname, explicitTab, selectedRow]);

  const value = useMemo<AskContextValue>(
    () => ({
      pathname,
      activeTab: explicitTab,
      selectedRow,
      setActiveTab: setExplicitTab,
      setSelectedRow,
      clearSelectedRow,
      getContextSnapshot,
    }),
    [pathname, explicitTab, selectedRow, clearSelectedRow, getContextSnapshot],
  );

  return <AskContext.Provider value={value}>{children}</AskContext.Provider>;
}

export function useAskContext() {
  return useContext(AskContext);
}
