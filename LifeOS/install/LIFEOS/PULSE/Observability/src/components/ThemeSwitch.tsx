"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsUpDown, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  THEMES,
  setTheme,
  syncStoredTheme,
  toggleMotion,
  useMotion,
  useTheme,
  watchIcons,
  type ThemeOption,
} from "@/lib/theme";

/** 7px square color key (.fig-key): ground + primary diagonal split with 1px hairline border. */
function ThemeKey({ theme }: { theme: ThemeOption }) {
  return (
    <span
      aria-hidden
      className="fig-key"
      style={{
        color: theme.primary,
        borderColor: theme.borderStrong,
        background: `linear-gradient(135deg, ${theme.ground} 50%, ${theme.primary} 50%)`,
      }}
    />
  );
}

export function ThemeSwitch({
  collapsed = false,
  className,
}: {
  collapsed?: boolean;
  className?: string;
}) {
  const activeId = useTheme();
  const motion = useMotion();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [menuPos, setMenuPos] = useState<{ bottom: number; left: number; width: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMounted(true);
    syncStoredTheme();
    return watchIcons();
  }, []);

  const updatePosition = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = Math.max(216, rect.width);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const bottom = window.innerHeight - rect.top + 6;
    setMenuPos({ bottom, left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open || !mounted) {
      setMenuPos(null);
      return;
    }
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, mounted, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        rootRef.current &&
        !rootRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const current = THEMES.find((t) => t.id === activeId) ?? THEMES[0];

  // Compact 64px sidebar mode: vertical 7px color-key column for all 6 themes + motion toggle.
  if (collapsed) {
    return (
      <div className={cn("flex flex-col items-center gap-1.5", className)}>
        <div
          role="radiogroup"
          aria-label="Theme"
          className="flex flex-col items-center gap-1 py-1.5 px-1 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]"
        >
          {THEMES.map((t) => {
            const active = t.id === activeId;
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={`${t.label} theme`}
                title={t.label}
                onClick={() => setTheme(t.id)}
                className={cn(
                  "grid place-items-center w-7 h-5 rounded-[6px] border cursor-pointer",
                  active
                    ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
                    : "border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]"
                )}
              >
                <ThemeKey theme={t} />
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={toggleMotion}
          aria-pressed={motion === "on"}
          aria-label={`Motion: ${motion === "on" ? "On" : "Off"}`}
          title={`Motion: ${motion === "on" ? "On" : "Off"}`}
          className={cn(
            "grid place-items-center w-10 h-9 rounded-[10px] border cursor-pointer",
            motion === "on"
              ? "border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1"
              : "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
          )}
        >
          <Sparkles className="w-4 h-4" strokeWidth={1.5} />
        </button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className={cn("relative w-full", className)}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Theme: ${current.label}`}
        className={cn(
          "flex items-center gap-2.5 w-full px-2.5 py-2 max-[959px]:min-h-[44px] rounded-[10px] border mono text-[12px] font-normal text-ink-1 cursor-pointer bg-transparent",
          open
            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
            : "border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]"
        )}
      >
        <ThemeKey theme={current} />
        <span className="flex-1 text-left tracking-[0.04em]">{current.label}</span>
        <ChevronsUpDown className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
      </button>

      {open &&
        mounted &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Theme and motion"
            className="shell-popover p-1.5 shadow-none"
            style={{
              position: "fixed",
              bottom: menuPos.bottom,
              left: menuPos.left,
              width: menuPos.width,
              zIndex: 130,
              boxShadow: "none",
            }}
          >
            <div className="label-caps px-2.5 py-1 text-ink-3">Theme</div>
            <div className="flex flex-col gap-0.5">
              {THEMES.map((t) => {
                const active = t.id === activeId;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    onClick={() => {
                      setTheme(t.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex items-center gap-2.5 w-full px-2.5 py-1.5 max-[959px]:min-h-[40px] rounded-[10px] border mono text-[12px] font-normal tracking-[0.03em] cursor-pointer text-left",
                      active
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-transparent bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1"
                    )}
                  >
                    <ThemeKey theme={t} />
                    <span className="flex-1">{t.label}</span>
                    {active && <Check className="w-3.5 h-3.5 text-ink-1 shrink-0" strokeWidth={1.5} />}
                  </button>
                );
              })}
            </div>

            <div className="my-1.5 border-t border-[color:var(--border)]" />

            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={motion === "on"}
              onClick={toggleMotion}
              className="flex items-center justify-between gap-2 w-full px-2.5 py-1.5 max-[959px]:min-h-[40px] rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] font-normal text-ink-2 hover:text-ink-1 cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <Sparkles className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
                <span>Motion</span>
              </span>
              <span className="inline-flex items-center gap-1.5 uppercase tracking-[0.08em] text-ink-1">
                <span
                  aria-hidden
                  className="fig-key"
                  style={{
                    color: motion === "on" ? "var(--primary)" : "var(--muted-2)",
                    background: motion === "on" ? "var(--primary)" : "transparent",
                  }}
                />
                {motion === "on" ? "On" : "Off"}
              </span>
            </button>
          </div>,
          document.body
        )}
    </div>
  );
}
