"use client";

/**
 * Unified visualization tooltip engine (F-028).
 *
 * Mounts a single portal-based `.viz-tooltip` into `anchor.closest("dialog[open]") ?? document.body`
 * so tooltips remain visible above native `<dialog>` top-layers, appear with 0ms delay on
 * pointerenter / focusin, hide immediately on pointerleave / blur / Escape / scroll, and clamp
 * inside the viewport without shadows.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  VizTipContext,
  resolveToneColor,
  type VizTipController,
  type VizTipData,
  type VizTipShowOptions,
} from "@/lib/viz-types";

export interface RectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface VizTooltipPositionOptions {
  side?: "auto" | "below";
  followPointer?: boolean;
  pointer?: { x: number; y: number } | null;
  viewport: { width: number; height: number };
  margin?: number;
  gap?: number;
}

export interface VizTooltipCoords {
  top: number;
  left: number;
  placement: "right" | "left" | "top" | "bottom" | "pointer";
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

/**
 * Compute fixed viewport coordinates for `.viz-tooltip`.
 * - `side === "below"`: 10px below anchor, right-aligned, 6px margin.
 * - `followPointer`: 12px offset from pointer with edge flip.
 * - `side === "auto"`: prefers right → left → top → bottom, clamped within 6px margin.
 */
export function computeVizTooltipPosition(
  anchorRect: RectLike,
  tipSize: { width: number; height: number },
  opts: VizTooltipPositionOptions
): VizTooltipCoords {
  const margin = opts.margin ?? 6;
  const gap = opts.gap ?? 10;
  const vw = opts.viewport.width;
  const vh = opts.viewport.height;
  const w = Math.min(tipSize.width, Math.max(0, vw - margin * 2));
  const h = tipSize.height;

  if (opts.followPointer && opts.pointer) {
    const pointerGap = 12;
    let left = opts.pointer.x + pointerGap;
    if (left + w > vw - margin) {
      left = opts.pointer.x - w - pointerGap;
    }
    let top = opts.pointer.y + pointerGap;
    if (top + h > vh - margin) {
      top = opts.pointer.y - h - pointerGap;
    }
    return {
      left: clamp(left, margin, vw - w - margin),
      top: clamp(top, margin, vh - h - margin),
      placement: "pointer",
    };
  }

  if (opts.side === "below") {
    const left = clamp(anchorRect.right - w, margin, vw - w - margin);
    let top = anchorRect.bottom + gap;
    if (top + h > vh - margin && anchorRect.top - h - gap >= margin) {
      top = anchorRect.top - h - gap;
      return { left, top: clamp(top, margin, vh - h - margin), placement: "top" };
    }
    return {
      left,
      top: clamp(top, margin, vh - h - margin),
      placement: "bottom",
    };
  }

  const centerY = anchorRect.top + anchorRect.height / 2 - h / 2;
  const centerX = anchorRect.left + anchorRect.width / 2 - w / 2;

  // 1. Right
  if (anchorRect.right + gap + w <= vw - margin) {
    return {
      left: anchorRect.right + gap,
      top: clamp(centerY, margin, vh - h - margin),
      placement: "right",
    };
  }
  // 2. Left
  if (anchorRect.left - gap - w >= margin) {
    return {
      left: anchorRect.left - gap - w,
      top: clamp(centerY, margin, vh - h - margin),
      placement: "left",
    };
  }
  // 3. Above
  if (anchorRect.top - gap - h >= margin) {
    return {
      left: clamp(centerX, margin, vw - w - margin),
      top: anchorRect.top - gap - h,
      placement: "top",
    };
  }
  // 4. Below (fallback)
  return {
    left: clamp(centerX, margin, vw - w - margin),
    top: clamp(anchorRect.bottom + gap, margin, vh - h - margin),
    placement: "bottom",
  };
}

interface ActiveTipState {
  anchor: Element;
  data: VizTipData;
  followPointer: boolean;
  pointer: { x: number; y: number } | null;
}

export function VizTooltipProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<ActiveTipState | null>(null);
  const [coords, setCoords] = useState<VizTooltipCoords | null>(null);
  const [mounted, setMounted] = useState(false);

  const tipRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<ActiveTipState | null>(null);
  const pendingPointerRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    setMounted(true);
    return () => {
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const reposition = useCallback((state: ActiveTipState | null) => {
    if (!state || typeof window === "undefined") {
      setCoords(null);
      return;
    }
    const tipEl = tipRef.current;
    if (!tipEl) return;
    const anchorRect = state.anchor.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();
    const next = computeVizTooltipPosition(
      anchorRect,
      { width: tipRect.width || 240, height: tipRect.height || 64 },
      {
        side: state.data.side ?? "auto",
        followPointer: state.followPointer,
        pointer: state.pointer,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }
    );
    setCoords(next);
  }, []);

  const show = useCallback((opts: VizTipShowOptions) => {
    const next: ActiveTipState = {
      anchor: opts.anchor,
      data: opts.data,
      followPointer: Boolean(opts.followPointer),
      pointer: opts.pointer ?? null,
    };
    activeRef.current = next;
    setActive(next);
  }, []);

  const move = useCallback(
    (pointer: { x: number; y: number }) => {
      const current = activeRef.current;
      if (!current || !current.followPointer) return;
      pendingPointerRef.current = pointer;
      if (rafRef.current !== null || typeof window === "undefined") return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const latest = activeRef.current;
        const pt = pendingPointerRef.current;
        if (!latest || !pt) return;
        const updated: ActiveTipState = { ...latest, pointer: pt };
        activeRef.current = updated;
        reposition(updated);
      });
    },
    [reposition]
  );

  const hide = useCallback((anchor?: Element) => {
    if (anchor && activeRef.current && activeRef.current.anchor !== anchor) {
      return;
    }
    if (rafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    activeRef.current = null;
    setActive(null);
    setCoords(null);
  }, []);

  useLayoutEffect(() => {
    if (!active || !mounted) {
      setCoords(null);
      return;
    }
    reposition(active);
  }, [active, mounted, reposition]);

  useEffect(() => {
    if (!active || typeof window === "undefined") return;

    const onEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        hide();
      }
    };
    const onScrollOrResize = () => {
      hide();
    };
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (target && activeRef.current && !activeRef.current.anchor.contains(target)) {
        hide();
      }
    };

    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    document.addEventListener("pointerdown", onPointerDown, true);

    return () => {
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [active, hide]);

  const controller = useMemo<VizTipController>(
    () => ({ show, move, hide }),
    [show, move, hide]
  );

  const portalHost =
    mounted && active && typeof document !== "undefined"
      ? (active.anchor.closest("dialog[open]") ?? document.body)
      : null;

  return (
    <VizTipContext.Provider value={controller}>
      {children}
      {portalHost &&
        active &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            className="viz-tooltip"
            data-placement={coords?.placement ?? "auto"}
            style={{
              top: coords ? coords.top : -9999,
              left: coords ? coords.left : -9999,
              visibility: coords ? "visible" : "hidden",
            }}
          >
            <div className="viz-tooltip-title">{active.data.title}</div>
            {active.data.subtitle && (
              <div className="viz-tooltip-subtitle">{active.data.subtitle}</div>
            )}
            {active.data.rows && active.data.rows.length > 0 && (
              <div className="viz-tooltip-rows">
                {active.data.rows.map((row, idx) => {
                  const toneColor = resolveToneColor(row.color);
                  return (
                    <div
                      key={`${row.label}-${idx}`}
                      className={row.muted ? "viz-tooltip-row is-muted" : "viz-tooltip-row"}
                    >
                      <span className="viz-tooltip-key">
                        {toneColor && (
                          <span
                            aria-hidden="true"
                            className="fig-key"
                            style={{
                              color: toneColor,
                              ...(row.outline ? { background: "transparent" } : {}),
                            }}
                          />
                        )}
                        <span>{row.label}</span>
                      </span>
                      <span className="viz-tooltip-val">{row.value}</span>
                    </div>
                  );
                })}
              </div>
            )}
            {active.data.hint && <div className="viz-tooltip-hint">{active.data.hint}</div>}
          </div>,
          portalHost
        )}
    </VizTipContext.Provider>
  );
}

export default VizTooltipProvider;
