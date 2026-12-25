"use client";

/**
 * Accessible wrapping breadcrumb trail (F-026).
 * - `<nav aria-label="Breadcrumb">`, `Fira Code 400`, `12px`, `/` separator in `--muted-2`.
 * - Final item uses `--ink` with `aria-current="page"`.
 * - Wraps cleanly (`flex-wrap: wrap`) instead of truncating.
 */

import type { ReactNode } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";

export interface BreadcrumbItem {
  label: ReactNode;
  href?: string;
}

export interface BreadcrumbsProps {
  items: readonly BreadcrumbItem[];
  ariaLabel?: string;
  className?: string;
}

export function Breadcrumbs({
  items,
  ariaLabel = "Breadcrumb",
  className,
}: BreadcrumbsProps) {
  if (items.length === 0) return null;

  return (
    <nav aria-label={ariaLabel} className={cn("breadcrumbs-nav", className)}>
      <ol className="breadcrumbs-list">
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          return (
            <li key={idx} className="breadcrumbs-item">
              {idx > 0 && (
                <span aria-hidden="true" className="breadcrumbs-sep">
                  /
                </span>
              )}
              {isLast || !item.href ? (
                <span
                  aria-current={isLast ? "page" : undefined}
                  className={cn("breadcrumbs-text", isLast && "is-current")}
                >
                  {item.label}
                </span>
              ) : (
                <Link href={item.href} className="breadcrumbs-link">
                  {item.label}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export default Breadcrumbs;
