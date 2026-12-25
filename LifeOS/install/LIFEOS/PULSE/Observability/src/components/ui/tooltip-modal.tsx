"use client";

/**
 * Portal-based floating primitives with dynamic viewport clamping:
 * - InfoTip: inline (i) trigger with instant clamped .viz-tooltip; optionally opens TechDetailsModal on click.
 * - ColumnTip: table/board column header label + inline (i) InfoTip.
 * - TechDetailsModal: accessible portal modal for structured technical breakdowns.
 * - ConfirmDialog: accessible replacement for window.confirm().
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface TechDetailSection {
  heading: string;
  body: ReactNode;
  mono?: string;
}

export interface TechDetailTab {
  id: string;
  label: string;
  content: ReactNode;
}

export interface TechDetailTerm {
  term: string;
  definition: ReactNode;
}

export interface TechDetailsModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: string;
  summary?: ReactNode;
  sections?: TechDetailSection[];
  /** Expand modal width to 880px (F-034) */
  wide?: boolean;
  /** Optional tabbed panels with arrow-key navigation */
  tabs?: TechDetailTab[];
  /** Optional glossary definition list rendered as `<dl className="help-terms">` */
  terms?: TechDetailTerm[];
  children?: ReactNode;
  footer?: ReactNode;
}

export interface InfoTipProps {
  text: ReactNode;
  title?: string;
  details?: ReactNode;
  detailsSections?: TechDetailSection[];
  detailsEyebrow?: string;
  label?: string;
  size?: "sm" | "md";
  className?: string;
}

export interface ColumnTipProps {
  label: ReactNode;
  tip: ReactNode;
  title?: string;
  details?: ReactNode;
  align?: "left" | "right";
  className?: string;
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const VIEWPORT_PAD = 12;
const TOOLTIP_GAP = 8;

function useIsMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return mounted;
}

/** Compute viewport-clamped fixed coordinates for a floating tooltip anchored to a trigger element. */
export function computeClampedPosition(
  triggerRect: DOMRect,
  tipRect: { width: number; height: number },
  preferredAlign: "center" | "right" | "left" = "center"
): { top: number; left: number; placement: "bottom" | "top" } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(tipRect.width, vw - VIEWPORT_PAD * 2);
  const height = tipRect.height;

  let left: number;
  if (preferredAlign === "right") {
    left = triggerRect.right - width;
  } else if (preferredAlign === "left") {
    left = triggerRect.left;
  } else {
    left = triggerRect.left + triggerRect.width / 2 - width / 2;
  }
  left = Math.max(VIEWPORT_PAD, Math.min(left, vw - width - VIEWPORT_PAD));

  const belowTop = triggerRect.bottom + TOOLTIP_GAP;
  const aboveTop = triggerRect.top - height - TOOLTIP_GAP;

  let top = belowTop;
  let placement: "bottom" | "top" = "bottom";

  if (belowTop + height > vh - VIEWPORT_PAD && aboveTop >= VIEWPORT_PAD) {
    top = aboveTop;
    placement = "top";
  } else if (belowTop + height > vh - VIEWPORT_PAD) {
    top = Math.max(VIEWPORT_PAD, vh - height - VIEWPORT_PAD);
  }

  return { top, left, placement };
}

/* ── TechDetailsModal ── */

export function TechDetailsModal({
  open,
  onClose,
  title,
  eyebrow,
  summary,
  sections,
  wide = false,
  tabs,
  terms,
  children,
  footer,
}: TechDetailsModalProps) {
  const mounted = useIsMounted();
  const titleId = useId();
  const tabBaseId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeTabId, setActiveTabId] = useState<string>(tabs?.[0]?.id ?? "");

  useEffect(() => {
    if (tabs && tabs.length > 0 && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[0].id);
    }
  }, [tabs, activeTabId]);

  useEffect(() => {
    if (!open) return;

    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusTimer = window.setTimeout(() => {
      closeBtnRef.current?.focus();
    }, 15);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
      prevFocusRef.current?.focus?.();
    };
  }, [open, onClose]);

  if (!open || !mounted) return null;

  const hasTabs = Boolean(tabs && tabs.length > 0);
  const currentTab = hasTabs
    ? tabs!.find((t) => t.id === activeTabId) ?? tabs![0]
    : null;

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!tabs || tabs.length < 2) return;
    const idx = tabs.findIndex((t) => t.id === (currentTab?.id ?? ""));
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      setActiveTabId(tabs[nextIdx].id);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  return createPortal(
    <div
      className="shell-modal-scrim print-hidden"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      data-tech-modal
      data-wide={wide ? "true" : "false"}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn(
          "palette-dialog relative w-full max-h-[84vh] flex flex-col overflow-hidden",
          wide ? "max-w-[880px]" : "max-w-2xl"
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-[color:var(--border)] shrink-0">
          <div className="min-w-0">
            {eyebrow && <div className="label-caps text-ink-3 mb-1">{eyebrow}</div>}
            <h2 id={titleId} className="panel-title text-ink-1">
              {title}
            </h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            aria-label="Close details"
            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        {/* Optional modal tabs */}
        {hasTabs && (
          <div
            role="tablist"
            aria-label={`${title} faner`}
            onKeyDown={handleTabKeyDown}
            className="flex items-center gap-4 flex-wrap px-5 pt-2 border-b border-[color:var(--border)] shrink-0"
          >
            {tabs!.map((tab, idx) => {
              const selected = tab.id === currentTab?.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  id={`${tabBaseId}-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`${tabBaseId}-panel-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setActiveTabId(tab.id)}
                  className={cn(
                    "inline-flex items-center pb-2.5 pt-1 -mb-px mono text-[12px] uppercase tracking-[0.08em] cursor-pointer whitespace-nowrap bg-transparent border-0 border-b",
                    selected
                      ? "text-ink-1 border-[color:var(--primary)]"
                      : "text-ink-2 border-transparent hover:text-ink-1"
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Scrollable body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5 text-[14px] text-ink-2 leading-relaxed">
          {summary && (
            <div className="p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1">
              {summary}
            </div>
          )}

          {currentTab && (
            <div
              id={`${tabBaseId}-panel-${currentTab.id}`}
              role="tabpanel"
              aria-labelledby={`${tabBaseId}-tab-${currentTab.id}`}
            >
              {currentTab.content}
            </div>
          )}

          {sections && sections.length > 0 && (
            <div className="flex flex-col gap-4">
              {sections.map((section, idx) => (
                <section
                  key={`${section.heading}-${idx}`}
                  className={cn(idx > 0 && "pt-4 border-t border-line-1")}
                >
                  <div className="label-caps text-ink-3 mb-2">{section.heading}</div>
                  <div className="text-[14px] text-ink-2 leading-relaxed">{section.body}</div>
                  {section.mono && (
                    <pre className="mt-2.5 p-3 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 overflow-x-auto whitespace-pre-wrap break-words">
                      {section.mono}
                    </pre>
                  )}
                </section>
              ))}
            </div>
          )}

          {terms && terms.length > 0 && (
            <dl className="help-terms">
              {terms.map((item, idx) => (
                <div key={`${item.term}-${idx}`} className="help-terms-row">
                  <dt className="help-terms-dt">{item.term}</dt>
                  <dd className="help-terms-dd">{item.definition}</dd>
                </div>
              ))}
            </dl>
          )}

          {children}
        </div>

        {/* Optional footer */}
        {footer && (
          <div className="px-5 py-3 border-t border-[color:var(--border)] flex flex-wrap items-center justify-end gap-2 shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/* ── InfoTip ── */

export function InfoTip({
  text,
  title,
  details,
  detailsSections,
  detailsEyebrow,
  label = "More information",
  size = "md",
  className,
}: InfoTipProps) {
  const mounted = useIsMounted();
  const [open, setOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tipId = useId();

  const hasDetails = Boolean(details || (detailsSections && detailsSections.length > 0));

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const tip = tooltipRef.current;
    if (!trigger || !tip) return;
    const triggerRect = trigger.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const next = computeClampedPosition(triggerRect, tipRect, "center");
    setPos({ top: next.top, left: next.left });
  }, []);

  useLayoutEffect(() => {
    if (!open || !mounted) {
      setPos(null);
      return;
    }
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.addEventListener("resize", updatePosition);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, mounted, updatePosition, text, title]);

  // Dismiss tooltip when clicking outside or pressing Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (triggerRef.current && !triggerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (hasDetails) {
      setOpen(false);
      setModalOpen(true);
    } else {
      setOpen((prev) => !prev);
    }
  };

  return (
    <>
      <span className={cn("help-tip print-hidden inline-flex items-center align-middle shrink-0", className)}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={hasDetails ? `${label} (opens details)` : label}
          aria-describedby={open ? tipId : undefined}
          aria-haspopup={hasDetails ? "dialog" : undefined}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onClick={handleClick}
          className={cn(
            "inline-flex items-center justify-center rounded-full border border-transparent text-ink-3 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 focus-visible:border-[color:var(--primary)] focus-visible:text-ink-1 cursor-pointer transition-colors",
            size === "sm" ? "w-5 h-5" : "w-6 h-6"
          )}
        >
          <Info className={size === "sm" ? "w-3.5 h-3.5" : "w-3.5 h-3.5"} strokeWidth={1.6} />
        </button>
      </span>

      {open &&
        mounted &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tipId}
            role="tooltip"
            className="viz-tooltip normal-case tracking-normal text-left"
            style={{
              position: "fixed",
              top: pos ? pos.top : -9999,
              left: pos ? pos.left : -9999,
              width: "max-content",
              maxWidth: "min(312px, calc(100vw - 24px))",
              visibility: pos ? "visible" : "hidden",
              pointerEvents: "none",
              zIndex: 140,
            }}
          >
            {title && <div className="viz-tooltip-title">{title}</div>}
            <div className="text-[12px] leading-relaxed text-ink-1 break-words">{text}</div>
            {hasDetails && (
              <div className="viz-tooltip-meta">Click for technical details</div>
            )}
          </div>,
          document.body
        )}

      {hasDetails && (
        <TechDetailsModal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          title={title ?? label}
          eyebrow={detailsEyebrow}
          summary={text}
          sections={detailsSections}
        >
          {details}
        </TechDetailsModal>
      )}
    </>
  );
}

/* ── ColumnTip ── */

export function ColumnTip({
  label,
  tip,
  title,
  details,
  align = "left",
  className,
}: ColumnTipProps) {
  const ariaLabel = typeof label === "string" ? `About ${label}` : "Column information";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 min-w-0",
        align === "right" && "justify-end",
        className
      )}
    >
      <span>{label}</span>
      <InfoTip
        size="sm"
        text={tip}
        title={title ?? (typeof label === "string" ? label : undefined)}
        details={details}
        label={ariaLabel}
      />
    </span>
  );
}

/* ── ConfirmDialog ── */

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const mounted = useIsMounted();
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusTimer = window.setTimeout(() => {
      cancelBtnRef.current?.focus();
    }, 15);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onCancel]);

  if (!open || !mounted) return null;

  return createPortal(
    <div
      className="shell-modal-scrim"
      onClick={onCancel}
      data-confirm-dialog
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="palette-dialog relative w-full max-w-md overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[color:var(--border)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            {destructive && (
              <span className="fig-key" style={{ color: "var(--err)" }} aria-hidden />
            )}
            <h2 id={titleId} className="panel-title text-ink-1">
              {title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        <div id={descId} className="p-5 text-[14px] text-ink-2 leading-relaxed">
          {description}
        </div>

        <div className="px-5 py-3 border-t border-[color:var(--border)] flex items-center justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={cn(
              "px-3.5 py-2 rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
              destructive
                ? "text-ink-1 hover:opacity-90"
                : "border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] hover:opacity-90"
            )}
            style={
              destructive
                ? {
                    borderColor: "var(--err)",
                    background: "color-mix(in srgb, var(--err) 14%, transparent)",
                    color: "var(--ink)",
                  }
                : undefined
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
