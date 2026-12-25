"use client";

/**
 * Collapsible sidebar subgroup (F-023).
 * - Automatically flattens when `items.length <= 1` (renders the single item directly).
 * - Forces open whenever a child is active without overwriting stored preference.
 * - Shows a compact `.nav-badge` when collapsed if `badge` or numeric child badges exist.
 */

import { useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SideGroupItem {
  href: string;
  label: string;
  badge?: number | string;
  active?: boolean;
  icon?: ReactNode;
}

export interface SideGroupProps {
  id?: string;
  label: string;
  items: readonly SideGroupItem[];
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?: (nextOpen: boolean) => void;
  badge?: number | string;
  collapsed?: boolean;
  renderItem?: (item: SideGroupItem) => ReactNode;
  className?: string;
}

function defaultRenderItem(item: SideGroupItem): ReactNode {
  return (
    <Link
      href={item.href}
      aria-current={item.active ? "page" : undefined}
      className={cn("shell-nav-item side-group-link", item.active && "is-active")}
    >
      {item.icon && <span className="shrink-0">{item.icon}</span>}
      <span className="side-group-link-label">{item.label}</span>
      {item.badge !== undefined && item.badge !== 0 && item.badge !== "" && (
        <span className="nav-badge tabular-nums">{item.badge}</span>
      )}
    </Link>
  );
}

export function SideGroup({
  id,
  label,
  items,
  defaultOpen = false,
  open,
  onToggle,
  badge,
  collapsed = false,
  renderItem,
  className,
}: SideGroupProps) {
  const generatedId = useId();
  const listId = `${id ?? generatedId}-items`;
  const [internalOpen, setInternalOpen] = useState(defaultOpen);

  if (items.length === 0) return null;

  const render = renderItem ?? defaultRenderItem;

  // Automatically flatten single-link subgroups so the sidebar stays uncluttered.
  if (items.length === 1 || collapsed) {
    return (
      <div className={cn("side-group-flat", className)} data-flattened="true">
        {items.map((item) => (
          <div key={item.href}>{render(item)}</div>
        ))}
      </div>
    );
  }

  const hasActiveChild = items.some((item) => item.active);
  const storedOpen = open !== undefined ? open : internalOpen;
  // Active child forces open visually without mutating the stored preference.
  const effectiveOpen = hasActiveChild || storedOpen;

  const computedBadge = (() => {
    if (badge !== undefined && badge !== 0 && badge !== "") return badge;
    const sum = items.reduce(
      (acc, item) => acc + (typeof item.badge === "number" ? item.badge : 0),
      0
    );
    return sum > 0 ? sum : null;
  })();

  const handleToggle = () => {
    const next = !storedOpen;
    if (open === undefined) setInternalOpen(next);
    onToggle?.(next);
  };

  return (
    <div
      className={cn("side-group", effectiveOpen && "is-open", className)}
      data-active-locked={hasActiveChild ? "true" : "false"}
    >
      <button
        type="button"
        aria-expanded={effectiveOpen}
        aria-controls={listId}
        onClick={handleToggle}
        className="side-group-trigger"
      >
        <span className="side-group-title">{label}</span>
        <span className="side-group-right">
          {!effectiveOpen && computedBadge !== null && (
            <span className="nav-badge tabular-nums" data-collapsed-badge="true">
              {computedBadge}
            </span>
          )}
          <ChevronRight
            className={cn("side-group-chevron w-3.5 h-3.5 shrink-0", effectiveOpen && "rotate-90")}
            strokeWidth={1.5}
            aria-hidden="true"
          />
        </span>
      </button>

      {effectiveOpen && (
        <div id={listId} className="side-group-items">
          {items.map((item) => (
            <div key={item.href}>{render(item)}</div>
          ))}
        </div>
      )}
    </div>
  );
}

export default SideGroup;
