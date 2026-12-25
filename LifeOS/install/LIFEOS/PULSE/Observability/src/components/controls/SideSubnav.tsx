"use client";

/**
 * In-page section anchor navigation for the sidebar (F-024).
 * - Renders section links beside a `1px` vertical hairline with a `3px` primary marker on the
 *   active section (`aria-current="location"`).
 * - Automatically hidden when the sidebar is collapsed to icon rail (`collapsed === true`).
 */

import { cn } from "@/lib/utils";

export interface SideSubnavItem {
  id: string;
  label: string;
  href?: string;
}

export interface SideSubnavProps {
  items: readonly SideSubnavItem[];
  activeId?: string | null;
  collapsed?: boolean;
  onSelect?: (id: string) => void;
  ariaLabel?: string;
  className?: string;
}

export function SideSubnav({
  items,
  activeId,
  collapsed = false,
  onSelect,
  ariaLabel = "På denne siden",
  className,
}: SideSubnavProps) {
  if (collapsed || items.length === 0) return null;

  return (
    <nav aria-label={ariaLabel} className={cn("side-subnav", className)}>
      <ul className="side-subnav-list">
        {items.map((item) => {
          const isActive = activeId === item.id;
          return (
            <li key={item.id} className="side-subnav-item">
              <a
                href={item.href ?? `#${item.id}`}
                aria-current={isActive ? "location" : undefined}
                onClick={() => onSelect?.(item.id)}
                className={cn("side-subnav-link", isActive && "is-active")}
              >
                {item.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export default SideSubnav;
