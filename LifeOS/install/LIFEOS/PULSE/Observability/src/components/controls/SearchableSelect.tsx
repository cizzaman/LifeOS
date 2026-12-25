"use client";

/**
 * Searchable combobox / select control (F-031).
 * - `role="combobox"` + `role="listbox"` with `aria-activedescendant`.
 * - Multi-word Norwegian search preserving `æ`, `ø`, `å` as distinct characters while folding
 *   other diacritics (`é -> e`, `ü -> u`).
 * - Supports grouped options (`group` -> `role="group"` equivalent to `<optgroup>`).
 * - Full keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`/`Escape`).
 * - Bottom-sheet layout on narrow viewports (`< 640px`) with `visualViewport` height tracking.
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  hint?: string;
  keywords?: readonly string[];
  disabled?: boolean;
}

export interface SearchableSelectProps {
  options: readonly SelectOption[];
  value: string | null;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  label?: string;
  emptyText?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
}

const RING_A_SENTINEL = "\uE001";

/**
 * Case-insensitive text normalization folding non-Norwegian diacritics (`é -> e`, `ü -> u`)
 * while preserving Norwegian `æ`, `ø`, and `å` as distinct characters.
 */
export function normalizeNorwegianSearch(input: string): string {
  if (!input) return "";
  const lower = input.toLowerCase();
  const preserved = lower
    .replace(/a\u030a/g, RING_A_SENTINEL)
    .replace(/\u00e5/g, RING_A_SENTINEL);
  return preserved
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(new RegExp(RING_A_SENTINEL, "g"), "å")
    .replace(/\s+/g, " ")
    .trim();
}

/** Multi-word filter matching every query token across label, group, hint, and keywords. */
export function filterSelectOptions(
  options: readonly SelectOption[],
  query: string
): SelectOption[] {
  const normQuery = normalizeNorwegianSearch(query);
  if (!normQuery) return [...options];
  const tokens = normQuery.split(" ").filter(Boolean);

  return options.filter((opt) => {
    const haystack = normalizeNorwegianSearch(
      [opt.label, opt.group ?? "", opt.hint ?? "", ...(opt.keywords ?? [])].join(" ")
    );
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export function SearchableSelect({
  options,
  value,
  onChange,
  placeholder = "Velg alternativ",
  searchPlaceholder = "Søk…",
  label,
  emptyText = "Ingen treff",
  disabled = false,
  id,
  className,
}: SearchableSelectProps) {
  const generatedId = useId();
  const baseId = id ?? generatedId;
  const listboxId = `${baseId}-listbox`;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [sheetMaxH, setSheetMaxH] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  const filtered = useMemo(
    () => filterSelectOptions(options, query),
    [options, query]
  );

  const grouped = useMemo(() => {
    const order: string[] = [];
    const buckets = new Map<string, Array<{ option: SelectOption; flatIndex: number }>>();
    filtered.forEach((option, flatIndex) => {
      const key = option.group ?? "";
      if (!buckets.has(key)) {
        order.push(key);
        buckets.set(key, []);
      }
      buckets.get(key)!.push({ option, flatIndex });
    });
    return order.map((group) => ({ group, items: buckets.get(group)! }));
  }, [filtered]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });

    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const syncViewport = () => {
      if (vv && window.innerWidth < 640) {
        setSheetMaxH(Math.max(220, Math.floor(vv.height * 0.72)));
      } else {
        setSheetMaxH(null);
      }
    };
    syncViewport();
    vv?.addEventListener("resize", syncViewport);

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onDocKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      vv?.removeEventListener("resize", syncViewport);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onDocKeyDown);
    };
  }, [open]);

  const moveActive = (delta: number) => {
    if (filtered.length === 0) return;
    let next = activeIndex;
    for (let step = 0; step < filtered.length; step++) {
      next = ((next + delta) % filtered.length + filtered.length) % filtered.length;
      if (!filtered[next].disabled) {
        setActiveIndex(next);
        return;
      }
    }
  };

  const commit = (option: SelectOption) => {
    if (option.disabled) return;
    onChange(option.value);
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  };

  const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      const firstEnabled = filtered.findIndex((o) => !o.disabled);
      if (firstEnabled >= 0) setActiveIndex(firstEnabled);
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = filtered.length - 1; i >= 0; i--) {
        if (!filtered[i].disabled) {
          setActiveIndex(i);
          break;
        }
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[activeIndex];
      if (target) commit(target);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const activeOptionId =
    open && filtered[activeIndex] ? `${baseId}-opt-${activeIndex}` : undefined;

  return (
    <div ref={rootRef} className={cn("select-search-root", className)}>
      {label && (
        <label htmlFor={baseId} className="select-search-label">
          {label}
        </label>
      )}

      <button
        ref={triggerRef}
        id={baseId}
        type="button"
        disabled={disabled}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={cn("select-search-trigger", open && "is-open")}
      >
        <span className={selected ? "select-search-val" : "select-search-placeholder"}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown
          className={cn("w-4 h-4 shrink-0 text-ink-3", open && "rotate-180")}
          strokeWidth={1.5}
        />
      </button>

      {open && (
        <>
          <div
            className="select-search-backdrop print-hidden"
            aria-hidden="true"
            onClick={() => setOpen(false)}
          />
          <div
            className="select-search-panel print-hidden"
            style={sheetMaxH ? { maxHeight: `${sheetMaxH}px` } : undefined}
          >
            <div className="select-search-input-wrap">
              <Search className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                aria-label={searchPlaceholder}
                placeholder={searchPlaceholder}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleInputKeyDown}
                className="select-search-input"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setActiveIndex(0);
                    inputRef.current?.focus();
                  }}
                  aria-label="Tøm søk"
                  className="select-search-clear"
                >
                  <X className="w-3.5 h-3.5" strokeWidth={1.5} />
                </button>
              )}
            </div>

            <div id={listboxId} role="listbox" className="select-search-list">
              {filtered.length === 0 ? (
                <div className="select-search-empty" role="status">
                  {emptyText}
                </div>
              ) : (
                grouped.map(({ group, items }) => {
                  const content = items.map(({ option, flatIndex }) => {
                    const isSelected = option.value === value;
                    const isActive = flatIndex === activeIndex;
                    return (
                      <div
                        key={option.value}
                        id={`${baseId}-opt-${flatIndex}`}
                        role="option"
                        aria-selected={isSelected}
                        aria-disabled={option.disabled || undefined}
                        onMouseEnter={() => {
                          if (!option.disabled) setActiveIndex(flatIndex);
                        }}
                        onClick={() => commit(option)}
                        className={cn(
                          "select-search-option",
                          isActive && "is-active",
                          isSelected && "is-selected",
                          option.disabled && "is-disabled"
                        )}
                      >
                        <div className="select-search-option-body">
                          <span>{option.label}</span>
                          {option.hint && (
                            <span className="select-search-option-hint">{option.hint}</span>
                          )}
                        </div>
                        {isSelected && (
                          <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                        )}
                      </div>
                    );
                  });

                  if (!group) return <div key="__ungrouped__">{content}</div>;
                  return (
                    <div key={group} role="group" aria-label={group} className="select-search-group">
                      <div className="select-search-group-label" aria-hidden="true">
                        {group}
                      </div>
                      {content}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default SearchableSelect;
