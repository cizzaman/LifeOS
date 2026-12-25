"use client";

/**
 * Shared visualization tone & tooltip contract for Wave 1 parallel builds
 * (O-004 figures and O-005 charts + VizTooltipProvider).
 */

import { createContext, useContext, useMemo, type FocusEvent, type PointerEvent } from "react";

export type FigureTone =
  | "primary"
  | "good"
  | "bad"
  | "muted"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8";

export const TONE_VAR: Record<FigureTone, string> = {
  primary: "var(--primary)",
  good: "var(--viz-good)",
  bad: "var(--red)",
  muted: "var(--muted)",
  "1": "var(--viz-1)",
  "2": "var(--viz-2)",
  "3": "var(--viz-3)",
  "4": "var(--viz-4)",
  "5": "var(--viz-5)",
  "6": "var(--viz-6)",
  "7": "var(--viz-7)",
  "8": "var(--viz-8)",
};

export function resolveToneColor(tone?: FigureTone | string): string | undefined {
  if (!tone) return undefined;
  return (TONE_VAR as Record<string, string>)[tone] ?? tone;
}

export interface VizTipRow {
  label: string;
  value: string;
  color?: FigureTone | string;
  outline?: boolean;
  muted?: boolean;
}

export interface VizTipData {
  title: string;
  subtitle?: string;
  rows?: VizTipRow[];
  hint?: string;
  side?: "auto" | "below";
}

export interface VizTipShowOptions {
  anchor: Element;
  data: VizTipData;
  followPointer?: boolean;
  pointer?: { x: number; y: number };
}

export interface VizTipController {
  show: (opts: VizTipShowOptions) => void;
  move: (pointer: { x: number; y: number }) => void;
  hide: (anchor?: Element) => void;
}

const NOOP_CONTROLLER: VizTipController = {
  show: () => {},
  move: () => {},
  hide: () => {},
};

export const VizTipContext = createContext<VizTipController | null>(null);

/** Returns the mounted VizTipController or a stable no-op fallback if no provider is present. */
export function useVizTip(): VizTipController {
  return useContext(VizTipContext) ?? NOOP_CONTROLLER;
}

export interface VizTipEventProps {
  onPointerEnter?: (e: PointerEvent<Element>) => void;
  onPointerMove?: (e: PointerEvent<Element>) => void;
  onPointerLeave?: (e: PointerEvent<Element>) => void;
  onFocus?: (e: FocusEvent<Element>) => void;
  onBlur?: (e: FocusEvent<Element>) => void;
}

/** Returns ready-to-spread pointer and keyboard focus handlers for HTML or SVG elements. */
export function useVizTipProps(
  tip?: VizTipData,
  opts?: { followPointer?: boolean }
): VizTipEventProps {
  const ctrl = useVizTip();
  const followPointer = opts?.followPointer ?? false;

  return useMemo<VizTipEventProps>(() => {
    if (!tip) return {};
    return {
      onPointerEnter: (e) => {
        ctrl.show({
          anchor: e.currentTarget,
          data: tip,
          followPointer,
          pointer: { x: e.clientX, y: e.clientY },
        });
      },
      onPointerMove: followPointer
        ? (e) => {
            ctrl.move({ x: e.clientX, y: e.clientY });
          }
        : undefined,
      onPointerLeave: (e) => {
        ctrl.hide(e.currentTarget);
      },
      onFocus: (e) => {
        ctrl.show({
          anchor: e.currentTarget,
          data: tip,
          followPointer: false,
        });
      },
      onBlur: (e) => {
        ctrl.hide(e.currentTarget);
      },
    };
  }, [ctrl, tip, followPointer]);
}
