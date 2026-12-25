"use client";

/**
 * In-page section scrollspy registry (`PageSectionsContext`, F-024).
 *
 * Pages call `usePageSections(sections)` to register anchor targets; `AppHeader`
 * consumes `usePageSectionsState()` and renders `<SideSubnav />` directly below
 * the active sidebar menu item with live scrollspy tracking.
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
import type { SideSubnavItem } from "@/components/controls/SideSubnav";

export type { SideSubnavItem };

interface PageSectionsContextValue {
  sections: readonly SideSubnavItem[];
  activeId: string | null;
  setSections: (items: readonly SideSubnavItem[]) => void;
  setActiveId: (id: string | null) => void;
}

const PageSectionsContext = createContext<PageSectionsContextValue>({
  sections: [],
  activeId: null,
  setSections: () => {},
  setActiveId: () => {},
});

export function PageSectionsProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [sections, setSectionsState] = useState<readonly SideSubnavItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  // Clear stale page sections on route change
  useEffect(() => {
    setSectionsState([]);
    setActiveId(null);
  }, [pathname]);

  const setSections = useCallback((items: readonly SideSubnavItem[]) => {
    setSectionsState(items);
    setActiveId((prev) => {
      if (items.length === 0) return null;
      if (prev && items.some((item) => item.id === prev)) return prev;
      return items[0]?.id ?? null;
    });
  }, []);

  // Scrollspy over registered section DOM elements
  useEffect(() => {
    if (sections.length === 0 || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const resolveElements = () =>
      sections
        .map((s) => ({ id: s.id, el: document.getElementById(s.id) }))
        .filter((entry): entry is { id: string; el: HTMLElement } => Boolean(entry.el));

    const computeActiveByScroll = () => {
      const targets = resolveElements();
      if (targets.length === 0) return;
      const offset = 120;
      let current = targets[0]!.id;
      for (const t of targets) {
        const top = t.el.getBoundingClientRect().top;
        if (top <= offset) {
          current = t.id;
        } else {
          break;
        }
      }
      setActiveId(current);
    };

    computeActiveByScroll();

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      const visibleSet = new Set<string>();
      const targets = resolveElements();
      if (targets.length > 0) {
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const id = entry.target.id;
              if (entry.isIntersecting) visibleSet.add(id);
              else visibleSet.delete(id);
            }
            if (visibleSet.size > 0) {
              const firstVisible = sections.find((s) => visibleSet.has(s.id));
              if (firstVisible) {
                setActiveId(firstVisible.id);
                return;
              }
            }
            computeActiveByScroll();
          },
          { rootMargin: "-15% 0px -65% 0px", threshold: 0 },
        );
        for (const t of targets) observer.observe(t.el);
      }
    }

    window.addEventListener("scroll", computeActiveByScroll, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", computeActiveByScroll);
    };
  }, [sections]);

  const value = useMemo<PageSectionsContextValue>(
    () => ({
      sections,
      activeId,
      setSections,
      setActiveId,
    }),
    [sections, activeId, setSections],
  );

  return (
    <PageSectionsContext.Provider value={value}>
      {children}
    </PageSectionsContext.Provider>
  );
}

/** Hook for pages to register their section headings in the sidebar subnav. */
export function usePageSections(sections: readonly SideSubnavItem[]): void {
  const { setSections } = useContext(PageSectionsContext);

  const key = useMemo(
    () => sections.map((s) => `${s.id}:${s.label}:${s.href ?? ""}`).join("|"),
    [sections],
  );

  useEffect(() => {
    setSections(sections);
    return () => {
      setSections([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, setSections]);
}

/** Read-only + select hook consumed by AppHeader to render `<SideSubnav />`. */
export function usePageSectionsState() {
  const { sections, activeId, setActiveId } = useContext(PageSectionsContext);
  return { sections, activeId, setActiveId };
}
