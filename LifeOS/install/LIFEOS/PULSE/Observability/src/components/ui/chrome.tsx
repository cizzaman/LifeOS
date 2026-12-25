"use client";

/**
 * Pulse chrome primitives — single surface with hairline 1px borders, 10px radius,
 * zero panel shadows, Outfit 500 for page titles and large figures, Albert Sans
 * 400/500 for body and panel titles, Fira Code 400 (>= 12px) for labels, tabs,
 * badges, and tooltips.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type CSSProperties,
} from "react";
import Link from "next/link";
import { Info, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  InfoTip,
  ColumnTip,
  TechDetailsModal,
  ConfirmDialog,
  type InfoTipProps,
  type ColumnTipProps,
  type TechDetailsModalProps,
  type TechDetailSection,
  type TechDetailTab,
  type TechDetailTerm,
  type ConfirmDialogProps,
} from "./tooltip-modal";
import {
  PageEmblem,
  PipelineDiagram,
  DefenseLayersDiagram,
  ChartGlyph,
  type PageArtKey,
  type PipelineStage,
  type DefenseLayer,
  type ChartGlyphKind,
  type ChartGlyphProps,
} from "./illustrations";
import {
  StatTile,
  type StatTileDelta,
  type StatTileDim,
  type StatTileProps,
  type StatTileSparklineInput,
  type StatTileTarget,
} from "@/components/viz/StatTile";
import {
  Breadcrumbs,
  type BreadcrumbItem,
  type BreadcrumbsProps,
} from "@/components/controls/Breadcrumbs";

export {
  InfoTip,
  ColumnTip,
  TechDetailsModal,
  ConfirmDialog,
  PageEmblem,
  PipelineDiagram,
  DefenseLayersDiagram,
  ChartGlyph,
  StatTile,
  Breadcrumbs,
  type InfoTipProps,
  type ColumnTipProps,
  type TechDetailsModalProps,
  type TechDetailSection,
  type TechDetailTab,
  type TechDetailTerm,
  type ConfirmDialogProps,
  type PageArtKey,
  type PipelineStage,
  type DefenseLayer,
  type ChartGlyphKind,
  type ChartGlyphProps,
  type StatTileDelta,
  type StatTileDim,
  type StatTileProps,
  type StatTileSparklineInput,
  type StatTileTarget,
  type BreadcrumbItem,
  type BreadcrumbsProps,
};

/* ── Dimension + status tint tables ── */

export type Dim =
  | "health" | "money" | "freedom" | "creative" | "relationships" | "rhythms"
  | "blue" | "ok" | "warn" | "err" | "neutral";

const DIM_COLOR: Record<Dim, string> = {
  health: "var(--health)",
  money: "var(--money)",
  freedom: "var(--freedom)",
  creative: "var(--creative)",
  relationships: "var(--relationships)",
  rhythms: "var(--rhythms)",
  blue: "var(--primary)",
  ok: "var(--ok)",
  warn: "var(--warn)",
  err: "var(--err)",
  neutral: "var(--muted-2)",
};

const STATUS: ReadonlySet<Dim> = new Set(["ok", "warn", "err"]);
export const isStatusDim = (dim?: Dim) => dim != null && STATUS.has(dim);

/** Active chips use primary hairline on primary-soft; inactive stay transparent on border. */
export function dimStyle(_dim: Dim, active = true): CSSProperties {
  return active
    ? { background: "var(--primary-soft)", color: "var(--ink)", border: "1px solid var(--primary)" }
    : { background: "transparent", color: "var(--muted)", border: "1px solid var(--border)" };
}

/** Data colour behind a dim: 7px keys, left category rules, progress and chart marks. */
export const dimColor = (dim: Dim) => DIM_COLOR[dim];

/** 7px square (or circle) status/category key. */
export function Marker({
  dim = "neutral",
  shape = "square",
  filled = false,
  colored = true,
}: {
  dim?: Dim;
  shape?: "square" | "circle";
  filled?: boolean;
  colored?: boolean;
}) {
  const color = colored || isStatusDim(dim) ? DIM_COLOR[dim] : "var(--muted-2)";
  return (
    <span
      aria-hidden
      className={cn("fig-key", shape === "circle" && "is-round")}
      style={{ color, ...(filled ? { background: color } : {}) }}
    />
  );
}

/* ── HelpTip — delegates to portal-based, viewport-clamped InfoTip ── */

export function HelpTip({
  text,
  label = "More information",
  className,
}: {
  text: ReactNode;
  label?: string;
  className?: string;
}) {
  return <InfoTip text={text} label={label} className={className} size="md" />;
}

/* ── PageShell — outer frame inside <main id="innhold"> (no duplicated padding) ── */

export function PageShell({
  children,
  fullBleed = false,
  className,
}: {
  children: ReactNode;
  /** Full-bleed dashboards — stretches edge to edge inside main. */
  fullBleed?: boolean;
  className?: string;
}) {
  if (fullBleed) {
    return <div className={cn("flex flex-col flex-1 min-h-0 w-full", className)}>{children}</div>;
  }
  return (
    <div className={cn("w-full flex flex-col gap-6 min-w-0", className)}>
      {children}
    </div>
  );
}

/* ── PageHeader — Outfit 500 title, optional PageEmblem, HelpTip / Details modal, subtitle, actions ── */

export function PageHeader({
  title,
  subtitle,
  help,
  art,
  techTitle,
  techEyebrow,
  techDetails,
  techSections,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  help?: ReactNode;
  icon?: LucideIcon;
  art?: PageArtKey;
  techTitle?: string;
  techEyebrow?: string;
  techDetails?: ReactNode;
  techSections?: TechDetailSection[];
  actions?: ReactNode;
  className?: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const hasTechModal = Boolean(techDetails || (techSections && techSections.length > 0));
  const resolvedTechTitle =
    techTitle ?? (typeof title === "string" ? `${title} — Technical details` : "Technical details");

  return (
    <>
      <div
        className={cn(
          "flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pb-4 border-b border-line-1",
          className
        )}
      >
        <div className="flex items-start gap-3.5 min-w-0">
          {art && <PageEmblem art={art} size={44} className="mt-0.5" />}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="page-title text-ink-1">{title}</h1>
              {help && (
                <InfoTip
                  text={help}
                  title={techTitle ?? (typeof title === "string" ? title : undefined)}
                  details={techDetails}
                  detailsSections={techSections}
                  detailsEyebrow={techEyebrow}
                />
              )}
              {hasTechModal && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDetailsOpen(true);
                  }}
                  aria-haspopup="dialog"
                  className="print-hidden inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
                >
                  <Info className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>Details</span>
                </button>
              )}
            </div>
            {subtitle && (
              <p className="mt-1.5 text-[14px] leading-relaxed text-ink-2">{subtitle}</p>
            )}
          </div>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 max-w-full">{actions}</div>}
      </div>

      {hasTechModal && (
        <TechDetailsModal
          open={detailsOpen}
          onClose={() => setDetailsOpen(false)}
          title={resolvedTechTitle}
          eyebrow={techEyebrow ?? (typeof title === "string" ? title : undefined)}
          summary={help}
          sections={techSections}
        >
          {techDetails}
        </TechDetailsModal>
      )}
    </>
  );
}

/* ── Panel — single surface, 1px hairline border, 10px radius, zero shadow ── */

export function Panel({
  children,
  className,
  hover = false,
  as: Tag = "div",
  style,
  dim,
  onClick,
}: {
  children?: ReactNode;
  className?: string;
  hover?: boolean;
  as?: "div" | "section" | "article" | "li";
  style?: CSSProperties;
  /** Opt-in left category hairline; the other three borders stay neutral. */
  dim?: Dim;
  onClick?: () => void;
}) {
  const interactive = onClick
    ? {
        role: "button" as const,
        tabIndex: 0,
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onClick();
          }
        },
      }
    : {};
  return (
    <Tag
      className={cn(
        "bg-[color:var(--surface)] border border-[color:var(--border)] rounded-[10px] p-5 max-sm:p-4 min-w-0",
        dim && "category-panel",
        hover && "hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]",
        onClick && "cursor-pointer",
        className
      )}
      style={dim ? ({ "--category-color": dimColor(dim), ...style } as CSSProperties) : style}
      onClick={onClick}
      {...interactive}
    >
      {children}
    </Tag>
  );
}

/* ── PanelHeader — Albert Sans 500 15px title or Fira Code 12px uppercase kicker ── */

export function PanelHeader({
  title,
  meta,
  actions,
  variant = "title",
  className,
}: {
  title: ReactNode;
  icon?: LucideIcon;
  meta?: ReactNode;
  actions?: ReactNode;
  variant?: "title" | "caps";
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 mb-4", className)}>
      <span className={variant === "caps" ? "label-caps" : "panel-title"}>{title}</span>
      {meta && (
        <span className="label-caps text-ink-3" style={{ letterSpacing: "0.08em" }}>
          {meta}
        </span>
      )}
      {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
    </div>
  );
}

/* ── Carried filters across tab navigation (F-025) ── */

const CARRIED_STORAGE_PREFIX = "lifeos-carried-filters:";

/** Merge carried filter parameters into a target href while omitting any excluded keys. */
export function mergeCarriedParams(
  href: string,
  params: Record<string, string | undefined>,
  except: readonly string[] = []
): string {
  const skip = new Set(except);
  const [basePart, hashPart] = href.split("#");
  const [pathname, existingQuery] = basePart.split("?");
  const search = new URLSearchParams(existingQuery ?? "");

  for (const [k, v] of Object.entries(params)) {
    if (skip.has(k)) continue;
    if (v === undefined || v === "") continue;
    if (!search.has(k)) {
      search.set(k, v);
    }
  }

  const qs = search.toString();
  const rebuilt = qs ? `${pathname}?${qs}` : pathname;
  return hashPart !== undefined ? `${rebuilt}#${hashPart}` : rebuilt;
}

/**
 * Persist and carry active page filter parameters across tab links in `sessionStorage`,
 * excluding any keys listed in `except`.
 */
export function useCarriedFilters<T extends Record<string, string | undefined>>(
  scopeKey: string,
  params: T,
  except: readonly (keyof T & string)[] = []
): {
  carried: Record<string, string>;
  applyToHref: (href: string) => string;
  clear: () => void;
} {
  const storageKey = `${CARRIED_STORAGE_PREFIX}${scopeKey}`;
  const skipKeySignature = except.join("|");
  const paramsSignature = JSON.stringify(params);

  const sanitized = useMemo(() => {
    const skip = new Set(except);
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (skip.has(k)) continue;
      if (typeof v === "string" && v.length > 0) {
        next[k] = v;
      }
    }
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsSignature, skipKeySignature]);

  const [stored, setStored] = useState<Record<string, string>>(() => sanitized);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const hasCurrent = Object.keys(sanitized).length > 0;
      if (hasCurrent) {
        window.sessionStorage.setItem(storageKey, JSON.stringify(sanitized));
        setStored(sanitized);
      } else {
        const raw = window.sessionStorage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const skip = new Set(except);
          const restored: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (!skip.has(k) && typeof v === "string" && v.length > 0) {
              restored[k] = v;
            }
          }
          setStored(restored);
        }
      }
    } catch {
      setStored(sanitized);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey, sanitized, skipKeySignature]);

  const applyToHref = useCallback(
    (href: string) => mergeCarriedParams(href, stored, except),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stored, skipKeySignature]
  );

  const clear = useCallback(() => {
    setStored({});
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {
        // Ignore restricted storage contexts.
      }
    }
  }, [storageKey]);

  return { carried: stored, applyToHref, clear };
}

/* ── TabBar v2 — monospaced uppercase tabs without boxes; 1px primary underline on active tab ── */

export interface TabSpec<T extends string = string> {
  id: T;
  label: ReactNode;
  href?: string;
  badge?: number | string;
  icon?: LucideIcon;
  dim?: Dim;
  hint?: ReactNode;
}

export function TabBar<T extends string>({
  tabs,
  active,
  onChange,
  right,
  className,
}: {
  tabs: TabSpec<T>[];
  active: T;
  onChange?: (id: T) => void;
  right?: ReactNode;
  className?: string;
}) {
  const tabRefs = useRef<Array<HTMLElement | null>>([]);
  const scrollableMobile = tabs.length >= 6;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const count = tabs.length;
    if (count < 2) return;
    const focusedIdx = tabRefs.current.findIndex((el) => el === document.activeElement);
    const currentIdx = focusedIdx >= 0 ? focusedIdx : tabs.findIndex((t) => t.id === active);
    let nextIdx: number | null = null;

    if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (currentIdx - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      tabRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <div
      role="tablist"
      onKeyDown={handleKeyDown}
      data-scrollable-tabs={scrollableMobile ? "true" : "false"}
      className={cn(
        "tab-bar flex items-center gap-4 border-b border-line-1",
        scrollableMobile ? "tab-bar-scroll" : "flex-wrap",
        className
      )}
    >
      {tabs.map(({ id, label, href, badge, hint }, idx) => {
        const isActive = active === id;
        const tabClass = cn(
          "inline-flex items-center gap-2 pb-2.5 pt-1 -mb-px mono text-[12px] uppercase tracking-[0.08em] cursor-pointer whitespace-nowrap bg-transparent border-0 border-b shrink-0 no-underline",
          isActive
            ? "text-ink-1 border-[color:var(--primary)]"
            : "text-ink-2 border-transparent hover:text-ink-1"
        );

        const content = (
          <>
            <span>{label}</span>
            {badge != null && (
              <span className="tab-bar-badge tabular-nums" data-tab-badge="true">
                {badge}
              </span>
            )}
            {hint != null && <span className="text-ink-3 tabular-nums">{hint}</span>}
          </>
        );

        if (href) {
          return (
            <Link
              key={id}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              href={href}
              role="tab"
              aria-selected={isActive}
              aria-current={isActive ? "page" : undefined}
              onClick={() => onChange?.(id)}
              className={tabClass}
            >
              {content}
            </Link>
          );
        }

        return (
          <button
            key={id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange?.(id)}
            className={tabClass}
          >
            {content}
          </button>
        );
      })}
      {right && <div className="ml-auto pb-1.5 flex items-center gap-2 shrink-0">{right}</div>}
    </div>
  );
}

/* ── Pill & StatusBadge — Fira Code 12px uppercase, 1px hairline border, 10px radius, 7px key ── */

export function Pill({
  children,
  dim = "neutral",
  showMarker,
  className,
  title,
}: {
  children: ReactNode;
  dim?: Dim;
  showMarker?: boolean;
  className?: string;
  title?: string;
}) {
  const withKey = showMarker ?? isStatusDim(dim);
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.08em] leading-[1.45] whitespace-nowrap text-ink-2",
        className
      )}
    >
      {withKey && <Marker dim={dim} />}
      {children}
    </span>
  );
}

export function StatusBadge({
  children,
  dim = "neutral",
  className,
  title,
}: {
  children: ReactNode;
  dim?: Dim;
  className?: string;
  title?: string;
}) {
  return (
    <Pill dim={dim} showMarker className={className} title={title}>
      {children}
    </Pill>
  );
}

/* ── EmptyState — consistent nothing-here placeholder (supports inline mode, zero fabricated examples) ── */

export function EmptyState({
  title,
  hint,
  action,
  inline = false,
  className,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  inline?: boolean;
  className?: string;
}) {
  if (inline) {
    return (
      <div
        role="status"
        data-empty-inline="true"
        className={cn(
          "flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]",
          className
        )}
      >
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="label-caps text-ink-1">{title}</div>
          {hint && <div className="text-[13px] text-ink-2 leading-relaxed">{hint}</div>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    );
  }

  return (
    <div
      role="status"
      className={cn("flex flex-col items-center justify-center text-center gap-2.5 py-12", className)}
    >
      <div className="label-caps text-ink-1">{title}</div>
      {hint && <div className="text-[14px] text-ink-2 max-w-md leading-relaxed">{hint}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
