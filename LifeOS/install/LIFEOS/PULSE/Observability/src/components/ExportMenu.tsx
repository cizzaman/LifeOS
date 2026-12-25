"use client";

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Download, FileJson, FileSpreadsheet, FileText, Printer } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  downloadBlob,
  sanitizeFilename,
  toCsv,
  toJsonExport,
  toSpreadsheetXml,
  toTsv,
  type ExportColumn,
} from "@/lib/export";

export interface ExportMenuProps<T = Record<string, unknown>> {
  /** Base filename without extension */
  filename: string;
  /** Optional report title included in JSON and Spreadsheet exports */
  title?: string;
  /** Active filter metadata included in JSON export */
  filters?: Record<string, unknown>;
  /** Column schema for built-in CSV, TSV, JSON, and Spreadsheet exports */
  columns?: readonly ExportColumn<T>[];
  /** Row data for built-in CSV, TSV, JSON, and Spreadsheet exports */
  rows?: readonly T[];
  /** Optional server endpoint returning an OOXML .xlsx file */
  xlsxUrl?: string;
  /** Optional custom action overrides */
  onExportCsv?: () => void;
  onExportTsv?: () => void;
  onExportJson?: () => void;
  onExportXlsx?: () => void;
  onPrint?: () => void;
  /** Include "Skriv ut / Lagre PDF" item (default true) */
  showPrint?: boolean;
  /** Include Excel item (defaults to true when xlsxUrl, onExportXlsx, or tabular data is provided) */
  showXlsx?: boolean;
  label?: string;
  align?: "left" | "right";
  disabled?: boolean;
  className?: string;
}

interface MenuActionItem {
  id: string;
  label: string;
  ext?: string;
  icon: "csv" | "tsv" | "json" | "xlsx" | "print";
  dividerBefore?: boolean;
  run: () => void;
}

function MenuIcon({ kind }: { kind: MenuActionItem["icon"] }) {
  switch (kind) {
    case "xlsx":
      return <FileSpreadsheet className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />;
    case "json":
      return <FileJson className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />;
    case "print":
      return <Printer className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />;
    default:
      return <FileText className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} />;
  }
}

export function ExportMenu<T = Record<string, unknown>>({
  filename,
  title,
  filters,
  columns,
  rows,
  xlsxUrl,
  onExportCsv,
  onExportTsv,
  onExportJson,
  onExportXlsx,
  onPrint,
  showPrint = true,
  showXlsx,
  label = "Eksporter",
  align = "right",
  disabled = false,
  className,
}: ExportMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusFirstOnOpenRef = useRef(false);

  const hasTabular = Boolean(columns && columns.length > 0 && rows);
  const canCsv = Boolean(onExportCsv || hasTabular);
  const canTsv = Boolean(onExportTsv || hasTabular);
  const canJson = Boolean(onExportJson || rows);
  const includeXlsx = showXlsx ?? Boolean(onExportXlsx || xlsxUrl || hasTabular);

  const handleCsv = useCallback(() => {
    if (onExportCsv) {
      onExportCsv();
      return;
    }
    if (!rows || !columns) return;
    const csv = toCsv(rows, columns);
    downloadBlob(csv, sanitizeFilename(filename, "csv"), "text/csv;charset=utf-8");
  }, [onExportCsv, rows, columns, filename]);

  const handleTsv = useCallback(() => {
    if (onExportTsv) {
      onExportTsv();
      return;
    }
    if (!rows || !columns) return;
    const tsv = toTsv(rows, columns);
    downloadBlob(tsv, sanitizeFilename(filename, "tsv"), "text/tab-separated-values;charset=utf-8");
  }, [onExportTsv, rows, columns, filename]);

  const handleJson = useCallback(() => {
    if (onExportJson) {
      onExportJson();
      return;
    }
    if (!rows) return;
    const json = toJsonExport(rows, { title, filters });
    downloadBlob(json, sanitizeFilename(filename, "json"), "application/json;charset=utf-8");
  }, [onExportJson, rows, title, filters, filename]);

  const handleXlsx = useCallback(() => {
    if (onExportXlsx) {
      onExportXlsx();
      return;
    }
    if (xlsxUrl) {
      const anchor = document.createElement("a");
      anchor.href = xlsxUrl;
      anchor.download = sanitizeFilename(filename, "xlsx");
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      return;
    }
    if (!rows || !columns) return;
    const xml = toSpreadsheetXml([
      {
        name: title || "Data",
        columns,
        rows,
      },
    ]);
    downloadBlob(xml, sanitizeFilename(filename, "xls"), "application/vnd.ms-excel;charset=utf-8");
  }, [onExportXlsx, xlsxUrl, rows, columns, title, filename]);

  const handlePrint = useCallback(() => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== "undefined") {
      window.print();
    }
  }, [onPrint]);

  const items: MenuActionItem[] = [];
  if (canCsv) {
    items.push({ id: "csv", label: "CSV", ext: ".csv", icon: "csv", run: handleCsv });
  }
  if (canTsv) {
    items.push({ id: "tsv", label: "TSV", ext: ".tsv", icon: "tsv", run: handleTsv });
  }
  if (canJson) {
    items.push({ id: "json", label: "JSON", ext: ".json", icon: "json", run: handleJson });
  }
  if (includeXlsx) {
    items.push({
      id: "xlsx",
      label: "Excel",
      ext: xlsxUrl || onExportXlsx ? ".xlsx" : ".xls",
      icon: "xlsx",
      run: handleXlsx,
    });
  }
  if (showPrint) {
    items.push({
      id: "print",
      label: "Skriv ut / Lagre PDF",
      icon: "print",
      dividerBefore: items.length > 0,
      run: handlePrint,
    });
  }

  useEffect(() => {
    if (!open) return;

    if (focusFirstOnOpenRef.current) {
      focusFirstOnOpenRef.current = false;
      requestAnimationFrame(() => {
        itemRefs.current[0]?.focus();
      });
    }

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

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onDocKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onDocKeyDown);
    };
  }, [open]);

  if (items.length === 0) return null;

  const focusItem = (index: number) => {
    const count = items.length;
    const next = ((index % count) + count) % count;
    itemRefs.current[next]?.focus();
  };

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        focusFirstOnOpenRef.current = true;
        setOpen(true);
      } else if (!open && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        focusFirstOnOpenRef.current = true;
        setOpen(true);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => {
        itemRefs.current[items.length - 1]?.focus();
      });
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const activeIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusItem(activeIndex < 0 ? 0 : activeIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusItem(activeIndex < 0 ? items.length - 1 : activeIndex - 1);
        break;
      case "Home":
        e.preventDefault();
        focusItem(0);
        break;
      case "End":
        e.preventDefault();
        focusItem(items.length - 1);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        break;
      case "Tab":
        setOpen(false);
        break;
    }
  };

  return (
    <div ref={rootRef} className={cn("relative inline-block print-hidden", className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onTriggerKeyDown}
        className={cn(
          "inline-flex items-center gap-2 px-2.5 py-1.5 min-h-[34px] rounded-[10px] border mono text-[12px] font-normal tracking-[0.04em] bg-[color:var(--surface)] text-ink-1 cursor-pointer",
          open
            ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)]"
            : "border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]",
          disabled && "opacity-50 cursor-not-allowed"
        )}
      >
        <Download className="w-3.5 h-3.5 text-ink-2 shrink-0" strokeWidth={1.5} />
        <span>{label}</span>
        <ChevronDown
          className={cn("w-3.5 h-3.5 text-ink-3 shrink-0", open && "rotate-180")}
          strokeWidth={1.5}
        />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          className={cn(
            "absolute top-full mt-1.5 z-[130] min-w-[220px] p-1.5 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] shadow-none",
            align === "right" ? "right-0" : "left-0"
          )}
          style={{ boxShadow: "none" }}
        >
          {items.map((item, idx) => (
            <div key={item.id}>
              {item.dividerBefore && (
                <div role="separator" className="my-1.5 border-t border-[color:var(--border)]" />
              )}
              <button
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  item.run();
                }}
                className="flex items-center justify-between gap-3 w-full px-2.5 py-1.5 rounded-[10px] border border-transparent hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] focus-visible:border-[color:var(--primary)] focus-visible:bg-[color:var(--primary-soft)] mono text-[12px] font-normal tracking-[0.03em] text-ink-1 text-left cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <MenuIcon kind={item.icon} />
                  <span>{item.label}</span>
                </span>
                {item.ext && <span className="text-ink-3 shrink-0">{item.ext}</span>}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default ExportMenu;
