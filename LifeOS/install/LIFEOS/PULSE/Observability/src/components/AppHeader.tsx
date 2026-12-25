"use client";

/**
 * Pulse Application Shell Sidebar & Mobile Top Bar v2
 * (F-009, F-013, F-022, F-023, F-024, F-070, F-078, F-089, F-100, F-134).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  HelpCircle,
  Lock,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sparkles,
  Unlock,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { usePageSectionsState } from "@/contexts/PageSectionsContext";
import { ThemeSwitch } from "@/components/ThemeSwitch";
import { NotificationBell } from "@/components/NotificationBell";
import { SideGroup, type SideGroupItem } from "@/components/controls/SideGroup";
import { SideSubnav } from "@/components/controls/SideSubnav";
import {
  SUBGROUP_NB,
  isNavHrefActive,
  navGroups,
  pageTitleForPath,
  sectionForPath,
  type NavItem,
  type NavSectionId,
} from "@/lib/nav-manifest";
import {
  SIDEBAR_TOGGLE_EVENT,
  openAskPanel,
  openPalette,
  openShortcutsModal,
} from "@/lib/palette/events";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import { detectIsMac, formatModKey } from "@/lib/shortcuts/kit";
import { SIDEBAR_COLLAPSED_KEY } from "@/lib/theme-script";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { apneNyVisning, useHarNyVisning, useVisning } from "@/lib/visning";
import { useVizTipProps, type VizTipData } from "@/lib/viz-types";

const NAV_GROUPS_STORAGE_KEY = "shell-nav-groups";
const NAV_SUBGROUPS_STORAGE_KEY = "shell-nav-subgroups";
const DESKTOP_MEDIA = "(min-width: 960px)";

type CollapsedGroupsMap = Partial<Record<NavSectionId, boolean>>;
type SubgroupOpenMap = Record<string, boolean>;
type ConnectionStatus = "checking" | "live" | "offline";

interface NavPartitionBlock {
  kind: "item" | "subgroup";
  subgroupKey?: string;
  subgroupLabel?: string;
  items: NavItem[];
}

function partitionBySubgroup(
  sectionId: NavSectionId,
  items: readonly NavItem[],
): NavPartitionBlock[] {
  const blocks: NavPartitionBlock[] = [];
  for (const item of items) {
    if (!item.subgroup) {
      blocks.push({ kind: "item", items: [item] });
      continue;
    }
    const key = `${sectionId}:${item.subgroup}`;
    const last = blocks[blocks.length - 1];
    if (last && last.kind === "subgroup" && last.subgroupKey === key) {
      last.items.push(item);
    } else {
      blocks.push({
        kind: "subgroup",
        subgroupKey: key,
        subgroupLabel: item.subgroup,
        items: [item],
      });
    }
  }
  return blocks;
}

/** Individual sidebar link with VizTip support when collapsed to the 64px icon rail (F-022). */
function SidebarNavLink({
  item,
  href,
  active,
  isCompact,
  onNavigate,
  navn = item.label,
}: {
  item: NavItem;
  href: string;
  active: boolean;
  isCompact: boolean;
  onNavigate?: () => void;
  navn?: string;
}) {
  const Icon = item.icon;
  const railTip = useMemo<VizTipData | undefined>(() => {
    if (!isCompact) return undefined;
    return {
      title: item.label,
      subtitle: item.goKey ? `Snarvei: g ${item.goKey}` : item.href,
      side: "auto",
    };
  }, [isCompact, item.label, item.goKey, item.href]);

  const tipProps = useVizTipProps(railTip);

  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      aria-label={isCompact ? item.label : undefined}
      {...tipProps}
      className={cn(
        "shell-nav-item",
        active && "is-active",
        isCompact && "justify-center px-0 h-9 w-10 mx-auto",
      )}
    >
      <Icon className="w-4 h-4 shrink-0" strokeWidth={1.5} />
      {!isCompact && <span className="break-words min-w-0">{navn}</span>}
    </Link>
  );
}

export default function AppHeader() {
  const pathname = usePathname() || "/";
  const isEnabled = useEnabledModules();
  const {
    observerMode,
    toggleObserverMode,
    readOnly,
    readOnlyState,
    readOnlyBusy,
    enableReadOnlyMode,
    disableReadOnlyMode,
  } = useObserverMode();
  const { sections: pageSections, activeId: activeSectionId, setActiveId } =
    usePageSectionsState();

  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const ny = useVisning() === "ny";
  const harNyVisning = useHarNyVisning();
  const [smal, setSmal] = useState(false);
  // I den nye visningen er menyen skjult til den blir hentet, også på en bred skjerm. Da gjelder skuffen fra mobilen.
  const isMobile = smal || ny;
  const [isMac, setIsMac] = useState(true);
  const [closedGroups, setClosedGroups] = useState<CollapsedGroupsMap>({});
  const [openSubgroups, setOpenSubgroups] = useState<SubgroupOpenMap>({});
  const [connStatus, setConnStatus] = useState<ConnectionStatus>("checking");

  const sidebarRef = useRef<HTMLElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const wasDrawerOpenRef = useRef(false);

  // Hydrate persisted sidebar collapse, group/subgroup preferences, platform, and breakpoint.
  useEffect(() => {
    try {
      const storedCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
      const nextCollapsed = storedCollapsed === "1" || storedCollapsed === "true";
      setCollapsed(nextCollapsed);
      if (nextCollapsed) {
        document.documentElement.setAttribute("data-sidebar-collapsed", "true");
      } else {
        document.documentElement.removeAttribute("data-sidebar-collapsed");
      }

      const storedGroups = localStorage.getItem(NAV_GROUPS_STORAGE_KEY);
      if (storedGroups) {
        const parsed = JSON.parse(storedGroups) as CollapsedGroupsMap;
        if (parsed && typeof parsed === "object") setClosedGroups(parsed);
      }

      const storedSubgroups = localStorage.getItem(NAV_SUBGROUPS_STORAGE_KEY);
      if (storedSubgroups) {
        const parsed = JSON.parse(storedSubgroups) as SubgroupOpenMap;
        if (parsed && typeof parsed === "object") setOpenSubgroups(parsed);
      }
    } catch {
      /* ignore storage errors */
    }

    setIsMac(detectIsMac());

    const mq = window.matchMedia(DESKTOP_MEDIA);
    const updateMedia = () => {
      setSmal(!mq.matches);
    };
    updateMedia();
    mq.addEventListener("change", updateMedia);
    return () => mq.removeEventListener("change", updateMedia);
  }, []);

  const applyCollapsed = useCallback((next: boolean) => {
    setCollapsed(next);
    if (next) {
      document.documentElement.setAttribute("data-sidebar-collapsed", "true");
    } else {
      document.documentElement.removeAttribute("data-sidebar-collapsed");
    }
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);

  const handleToggleCollapse = useCallback(() => {
    applyCollapsed(!collapsed);
  }, [applyCollapsed, collapsed]);

  // Listen for Ctrl/⌘+B, '[' shortcut, and palette "Collapse/Expand sidebar" action.
  useEffect(() => {
    const onToggle = () => {
      if (!isMobile) {
        setCollapsed((prev) => {
          const next = !prev;
          if (next) {
            document.documentElement.setAttribute("data-sidebar-collapsed", "true");
          } else {
            document.documentElement.removeAttribute("data-sidebar-collapsed");
          }
          try {
            localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
          } catch {
            /* ignore */
          }
          return next;
        });
      } else {
        setDrawerOpen((prev) => !prev);
      }
    };
    window.addEventListener(SIDEBAR_TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(SIDEBAR_TOGGLE_EVENT, onToggle);
  }, [isMobile]);

  // Close mobile drawer on route change.
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname, isMobile]);

  // Manage inert attribute, body scroll lock, and focus trap when mobile drawer is open.
  useEffect(() => {
    const el = sidebarRef.current;
    if (el) {
      el.inert = isMobile && !drawerOpen;
    }
    if (!isMobile) {
      document.body.style.overflow = "";
      return;
    }

    if (drawerOpen) {
      wasDrawerOpenRef.current = true;
      document.body.style.overflow = "hidden";
      const focusableSelector =
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';
      const firstFocusable = el?.querySelector<HTMLElement>(focusableSelector);
      firstFocusable?.focus();

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          setDrawerOpen(false);
          return;
        }
        if (e.key === "Tab" && el) {
          const focusables = Array.from(el.querySelectorAll<HTMLElement>(focusableSelector)).filter(
            (node) => node.offsetParent !== null,
          );
          if (focusables.length === 0) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      };

      document.addEventListener("keydown", onKeyDown);
      return () => {
        document.body.style.overflow = "";
        document.removeEventListener("keydown", onKeyDown);
      };
    } else {
      document.body.style.overflow = "";
      if (wasDrawerOpenRef.current) {
        wasDrawerOpenRef.current = false;
        menuBtnRef.current?.focus();
      }
    }
  }, [isMobile, drawerOpen]);

  // Canonical document.title from nav-manifest.ts (F-013)
  useEffect(() => {
    const want = pageTitleForPath(pathname);
    const assert = () => {
      if (document.title !== want) document.title = want;
    };
    assert();
    const obs = new MutationObserver(assert);
    obs.observe(document.head, { childList: true, characterData: true, subtree: true });
    const settle = window.setTimeout(() => obs.disconnect(), 3000);
    return () => {
      obs.disconnect();
      window.clearTimeout(settle);
    };
  }, [pathname]);

  // Compact live Pulse connection check.
  useEffect(() => {
    let cancelled = false;
    const ping = async () => {
      try {
        const res = await fetch("/api/config/modules", { cache: "no-store" });
        if (!cancelled) setConnStatus(res.ok ? "live" : "offline");
      } catch {
        if (!cancelled) setConnStatus("offline");
      }
    };
    void ping();
    const timer = window.setInterval(() => void ping(), 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const toggleGroup = (id: NavSectionId) => {
    setClosedGroups((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        localStorage.setItem(NAV_GROUPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const toggleSubgroup = useCallback((key: string, nextOpen: boolean) => {
    setOpenSubgroups((prev) => {
      const next = { ...prev, [key]: nextOpen };
      try {
        localStorage.setItem(NAV_SUBGROUPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const visibleGroups = useMemo(
    () =>
      navGroups
        .map((g) => ({ ...g, items: g.items.filter(isEnabled) }))
        .filter((g) => g.items.length > 0),
    [isEnabled],
  );

  const activeSection = useMemo(() => sectionForPath(pathname), [pathname]);
  const askEnabled = isEnabled({ module: "ask" });

  // Build smart `?fra=` destination for `/wishes` link (F-089)
  const resolveItemHref = useCallback(
    (item: NavItem): string => {
      if (item.href !== "/wishes") return item.href;
      if (pathname === "/wishes" || pathname.startsWith("/wishes/")) return "/wishes";
      const fullPath =
        typeof window !== "undefined"
          ? safeLocalUrl(`${window.location.pathname}${window.location.search}`, pathname)
          : safeLocalUrl(pathname, "/");
      return `/wishes?fra=${encodeURIComponent(fullPath)}`;
    },
    [pathname],
  );

  // Inside the mobile drawer, always render full expanded layout.
  const isCompact = !isMobile && collapsed;
  const mod = formatModKey(isMac);
  const modSep = isMac ? "" : "+";
  const searchKeyLabel = `${mod}${modSep}K`;
  const askKeyLabel = `${mod}${modSep}J`;
  const sidebarKeyLabel = `${mod}${modSep}B`;

  const statusDotColor =
    connStatus === "live"
      ? "var(--ok)"
      : connStatus === "offline"
        ? "var(--err)"
        : "var(--muted-2)";

  const renderNavItemWithSubnav = (item: NavItem) => {
    const active = isNavHrefActive(item.href, pathname);
    const resolvedHref = resolveItemHref(item);
    return (
      <div key={item.href}>
        <SidebarNavLink
          item={item}
          href={resolvedHref}
          active={active}
          isCompact={isCompact}
          onNavigate={isMobile ? () => setDrawerOpen(false) : undefined}
          navn={ny ? item.labelNb : item.label}
        />
        {active && !isCompact && pageSections.length > 0 && (
          <SideSubnav
            items={pageSections}
            activeId={activeSectionId}
            collapsed={isCompact}
            onSelect={(id) => {
              setActiveId(id);
              if (isMobile) setDrawerOpen(false);
            }}
          />
        )}
      </div>
    );
  };

  return (
    <>
      {/* Mobile sticky top bar (< 960px) */}
      <header className="shell-mobile-bar print-hidden">
        <button
          ref={menuBtnRef}
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          aria-label={drawerOpen ? "Lukk navigasjon" : "Åpne navigasjon"}
          aria-expanded={drawerOpen}
          aria-controls="pulse-sidebar"
          className="inline-flex items-center justify-center w-11 h-11 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 cursor-pointer"
        >
          <Menu className="w-5 h-5" strokeWidth={1.5} />
        </button>

        <Link href="/" className="flex items-center gap-2.5 text-ink-1 no-underline">
          <span className="fig-hub" aria-hidden>
            <i />
          </span>
          <span
            className="text-[17px] text-ink-1"
            style={{ fontFamily: "var(--font-display)", fontWeight: 500, letterSpacing: "-0.015em" }}
          >
            Pulse
          </span>
        </Link>

        <div className="flex items-center gap-1">
          <NotificationBell compact />
          {askEnabled && (
            <button
              type="button"
              onClick={() => openAskPanel()}
              aria-label={`Spør AI (${askKeyLabel})`}
              className="inline-flex items-center justify-center w-10 h-10 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" strokeWidth={1.5} />
            </button>
          )}
          <button
            type="button"
            onClick={() => openPalette(null)}
            aria-label={`Åpne søk (${searchKeyLabel})`}
            className="inline-flex items-center justify-center w-10 h-10 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 cursor-pointer"
          >
            <Search className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>
      </header>

      {/* Mobile drawer backdrop */}
      <div
        aria-hidden="true"
        onClick={() => setDrawerOpen(false)}
        className={cn("shell-drawer-backdrop print-hidden", drawerOpen && "is-open")}
      />

      {/* Sidebar (240px desktop / 64px collapsed rail / slide-out drawer on mobile) */}
      <aside
        id="pulse-sidebar"
        ref={sidebarRef}
        aria-label="Hovednavigasjon"
        aria-hidden={isMobile && !drawerOpen ? true : undefined}
        className={cn("shell-sidebar print-hidden", drawerOpen && "is-drawer-open")}
      >
        {/* Top brand bar + NotificationBell + collapse button */}
        <div
          className={cn(
            "flex items-center border-b border-[color:var(--border)] shrink-0",
            isCompact ? "flex-col gap-2 py-3 px-2" : "justify-between gap-2 px-3.5 py-3",
          )}
        >
          <Link
            href="/"
            className={cn(
              "flex items-center gap-2.5 min-w-0 text-ink-1 no-underline",
              isCompact && "justify-center",
            )}
            title="Pulse — LifeOS"
          >
            <span className="fig-hub" aria-hidden>
              <i />
            </span>
            {!isCompact && (
              <span className="flex items-baseline gap-2 min-w-0">
                <span
                  className="text-[17px] text-ink-1 leading-none"
                  style={{
                    fontFamily: "var(--font-display)",
                    fontWeight: 500,
                    letterSpacing: "-0.015em",
                  }}
                >
                  Pulse
                </span>
                <span className="mono text-[12px] text-ink-3 tracking-[0.04em]">LifeOS</span>
              </span>
            )}
          </Link>

          <div className={cn("flex items-center gap-1 shrink-0", isCompact && "flex-col")}>
            <NotificationBell compact={isCompact} />

            {isMobile ? (
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Lukk navigasjon"
                className="inline-flex items-center justify-center w-11 h-11 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                <X className="w-5 h-5" strokeWidth={1.5} />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleToggleCollapse}
                aria-label={collapsed ? "Utvid sidemeny" : "Kollaps sidemeny"}
                aria-expanded={!collapsed}
                title={
                  collapsed
                    ? `Utvid sidemeny (${sidebarKeyLabel} eller [)`
                    : `Kollaps sidemeny (${sidebarKeyLabel} eller [)`
                }
                className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-2 hover:text-ink-1 cursor-pointer shrink-0"
              >
                {collapsed ? (
                  <PanelLeftOpen className="w-4 h-4" strokeWidth={1.5} />
                ) : (
                  <PanelLeftClose className="w-4 h-4" strokeWidth={1.5} />
                )}
              </button>
            )}
          </div>
        </div>

        {/* Scrollable nav groups with active-section lock (F-022), SideGroup (F-023), SideSubnav (F-024) */}
        <nav
          className={cn(
            "shell-sidebar-nav pt-3",
            isCompact ? "px-2 space-y-2.5" : "px-2.5 space-y-3",
          )}
        >
          {visibleGroups.map((group, groupIdx) => {
            const storedClosed = Boolean(closedGroups[group.id]);
            const isActiveSection = group.id === activeSection;
            // Active section lock: force open visually without mutating localStorage (F-022)
            const effectiveClosed = !isCompact && storedClosed && !isActiveSection;
            const blocks = partitionBySubgroup(group.id, group.items);

            return (
              <div
                key={group.id}
                data-active-section={isActiveSection ? "true" : "false"}
                className={cn(
                  isCompact && groupIdx > 0 && "pt-2.5 border-t border-[color:var(--line-1)]",
                )}
              >
                {!isCompact && (
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.id)}
                    aria-expanded={!effectiveClosed}
                    className="shell-group-btn mb-1"
                  >
                    <span>{ny ? group.labelNb : group.label}</span>
                    {effectiveClosed ? (
                      <ChevronRight className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-ink-3" strokeWidth={1.5} />
                    )}
                  </button>
                )}

                {!effectiveClosed && (
                  <div className="flex flex-col gap-0.5">
                    {blocks.map((block) => {
                      if (block.kind === "item") {
                        return renderNavItemWithSubnav(block.items[0]!);
                      }

                      const subKey = block.subgroupKey!;
                      const subItems: SideGroupItem[] = block.items.map((item) => ({
                        href: resolveItemHref(item),
                        label: item.label,
                        active: isNavHrefActive(item.href, pathname),
                      }));

                      // Default subgroups open until explicitly toggled closed
                      const storedSubOpen = openSubgroups[subKey] !== false;

                      return (
                        <SideGroup
                          key={subKey}
                          id={subKey}
                          label={ny ? (SUBGROUP_NB[block.subgroupLabel!] ?? block.subgroupLabel!) : block.subgroupLabel!}
                          items={subItems}
                          open={storedSubOpen}
                          onToggle={(nextOpen) => toggleSubgroup(subKey, nextOpen)}
                          collapsed={isCompact}
                          renderItem={(sgItem) => {
                            const matched = block.items.find(
                              (entry) => resolveItemHref(entry) === sgItem.href,
                            );
                            if (!matched) return null;
                            return renderNavItemWithSubnav(matched);
                          }}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        {/* Bottom utility rows: Search + Shortcuts, Spør AI (⌘J), Theme + Motion, Observer + ReadOnly + Live */}
        <div
          className={cn(
            "shrink-0 border-t border-[color:var(--border)] flex flex-col gap-2",
            isCompact ? "p-2 items-center" : "p-2.5",
          )}
        >
          {/* Row 1: Search + Ask + Shortcuts */}
          {isCompact ? (
            <div className="flex flex-col items-center gap-1.5">
              <button
                type="button"
                onClick={() => openPalette(null)}
                aria-label={`Søk (${searchKeyLabel})`}
                title={`Søk (${searchKeyLabel})`}
                className="grid place-items-center w-10 h-9 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
              >
                <Search className="w-4 h-4" strokeWidth={1.5} />
              </button>
              {askEnabled && (
                <button
                  type="button"
                  onClick={() => openAskPanel()}
                  aria-label={`Spør AI (${askKeyLabel})`}
                  title={`Spør AI (${askKeyLabel})`}
                  className="grid place-items-center w-10 h-9 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4" strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                onClick={openShortcutsModal}
                aria-label="Tastatursnarveier (?)"
                title="Tastatursnarveier (?)"
                className="grid place-items-center w-10 h-9 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
              >
                <HelpCircle className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    openPalette(null);
                  }}
                  className="flex items-center gap-2 flex-1 min-w-0 px-2.5 py-2 max-[959px]:min-h-[44px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                  <span className="flex-1 text-left tracking-[0.04em]">Søk</span>
                  <kbd className="mono text-[12px] text-ink-3 shrink-0">{searchKeyLabel}</kbd>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    openShortcutsModal();
                  }}
                  aria-label="Tastatursnarveier (?)"
                  title="Tastatursnarveier (?)"
                  className="grid place-items-center w-9 h-9 max-[959px]:w-11 max-[959px]:h-11 shrink-0 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                >
                  ?
                </button>
              </div>

              {askEnabled && (
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    openAskPanel();
                  }}
                  className="flex items-center gap-2 w-full px-2.5 py-2 max-[959px]:min-h-[44px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                  <span className="flex-1 text-left tracking-[0.04em]">Spør</span>
                  <kbd className="mono text-[12px] text-ink-3 shrink-0">{askKeyLabel}</kbd>
                </button>
              )}
            </div>
          )}

          {/* Row 2: Theme selector + Motion toggle */}
          {!ny && <ThemeSwitch collapsed={isCompact} />}
          {(ny || harNyVisning) && (
            <button
              type="button"
              data-innstillinger={ny ? "" : undefined}
              onClick={() => (ny ? setDrawerOpen(false) : apneNyVisning())}
              title={ny ? "Innstillinger, også for å åpne den gamle visningen (,)" : "Åpne denne siden i den nye visningen"}
              className="flex items-center justify-center gap-2 w-full px-2.5 py-2 max-[959px]:min-h-[44px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              {!isCompact && <span className="flex-1 text-left tracking-[0.04em]">{ny ? "Innstillinger" : "Ny visning"}</span>}
              <kbd className="mono text-[12px] text-ink-3 shrink-0">{ny ? "," : "→"}</kbd>
            </button>
          )}

          {/* Row 3: Observer blur + Server Read-only Demo Lock + live Pulse status */}
          {isCompact ? (
            <div className="flex flex-col items-center gap-1.5">
              <button
                type="button"
                onClick={toggleObserverMode}
                aria-pressed={observerMode}
                aria-label={observerMode ? "Observer-modus på" : "Observer-modus av"}
                title={
                  observerMode
                    ? "Observer-modus PÅ — sensitive felt skjult"
                    : "Slå på Observer-modus"
                }
                className={cn(
                  "grid place-items-center w-10 h-9 rounded-[10px] border cursor-pointer",
                  observerMode
                    ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                    : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1",
                )}
              >
                {observerMode ? (
                  <EyeOff className="w-4 h-4" strokeWidth={1.5} />
                ) : (
                  <Eye className="w-4 h-4" strokeWidth={1.5} />
                )}
              </button>
              {!readOnlyState.permanent && (
                <button
                  type="button"
                  disabled={readOnlyBusy}
                  onClick={() => {
                    if (readOnly) void disableReadOnlyMode();
                    else void enableReadOnlyMode(30);
                  }}
                  aria-pressed={readOnly}
                  aria-label={readOnly ? "Avslutt server-lesemodus" : "Aktiver 30-min lesemodus"}
                  title={readOnly ? "Lesemodus PÅ — klikk for å avslutte" : "Aktiver 30-min lesemodus (Demo Lock)"}
                  className={cn(
                    "grid place-items-center w-10 h-9 rounded-[10px] border cursor-pointer",
                    readOnly
                      ? "border-[color:var(--warn)] bg-[color:var(--surface-subtle)] text-ink-1"
                      : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1",
                  )}
                >
                  {readOnly ? (
                    <Lock className="w-4 h-4" strokeWidth={1.5} />
                  ) : (
                    <Unlock className="w-4 h-4" strokeWidth={1.5} />
                  )}
                </button>
              )}
              <span
                title={`Pulse-tjeneste: ${connStatus}`}
                aria-label={`Pulse-tjeneste: ${connStatus}`}
                className="inline-flex items-center justify-center py-1"
              >
                <span className="fig-key" style={{ color: statusDotColor }} aria-hidden />
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={toggleObserverMode}
                aria-pressed={observerMode}
                title={
                  observerMode
                    ? "Observer-modus PÅ — sensitive felt skjult"
                    : "Slå på Observer-modus"
                }
                className={cn(
                  "flex items-center gap-1.5 flex-1 min-w-0 px-2 py-2 max-[959px]:min-h-[44px] rounded-[10px] border mono text-[12px] tracking-[0.03em] cursor-pointer",
                  observerMode
                    ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                    : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1",
                )}
              >
                {observerMode ? (
                  <EyeOff className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                ) : (
                  <Eye className="w-3.5 h-3.5 shrink-0 text-ink-3" strokeWidth={1.5} />
                )}
                <span className="flex-1 text-left">Observer</span>
                <span className="uppercase text-[12px] text-ink-3">
                  {observerMode ? "På" : "Av"}
                </span>
              </button>

              {!readOnlyState.permanent && (
                <button
                  type="button"
                  disabled={readOnlyBusy}
                  onClick={() => {
                    if (readOnly) void disableReadOnlyMode();
                    else void enableReadOnlyMode(30);
                  }}
                  aria-pressed={readOnly}
                  aria-label={readOnly ? "Avslutt lesemodus" : "Aktiver 30-min lesemodus"}
                  title={readOnly ? "Lesemodus aktiv — klikk for å avslutte" : "Aktiver 30-min server-lesemodus"}
                  className={cn(
                    "grid place-items-center w-9 h-9 max-[959px]:w-11 max-[959px]:h-11 shrink-0 rounded-[10px] border cursor-pointer",
                    readOnly
                      ? "border-[color:var(--warn)] bg-[color:var(--surface-subtle)] text-ink-1"
                      : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1",
                  )}
                >
                  {readOnly ? (
                    <Lock className="w-3.5 h-3.5" strokeWidth={1.5} />
                  ) : (
                    <Unlock className="w-3.5 h-3.5" strokeWidth={1.5} />
                  )}
                </button>
              )}

              <span
                title={`Pulse-tjeneste: ${connStatus}`}
                aria-label={`Pulse-tjeneste: ${connStatus}`}
                className="inline-flex items-center gap-1.5 px-2 py-2 max-[959px]:min-h-[44px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 shrink-0"
              >
                <span className="fig-key" style={{ color: statusDotColor }} aria-hidden />
                <span>{connStatus === "offline" ? "Av" : "Live"}</span>
              </span>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
