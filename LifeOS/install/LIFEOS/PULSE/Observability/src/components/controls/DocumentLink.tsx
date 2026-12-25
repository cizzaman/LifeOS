"use client";

/**
 * DocumentLink, GoLink, and FileInput primitives (F-035).
 * - `DocumentLink`: folded-corner SVG sheet with semantic file-type accent tag
 *   (`PDF` --red, `IMG` --viz-4, `CSV/XLS` --viz-good, `MD/JSON/SQL` --viz-1),
 *   `chip` / `card` variants, dashed unavailable state, subtle 3deg hover tilt (disabled when `data-motion="off"`).
 * - `GoLink`: restrained directional link (`.go-link`, `.go-link-away`, `.go-link-down`).
 * - `FileInput`: accessible hairline file picker with `aria-live="polite"` selected-file announcement.
 */

import { useId, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowRight, ArrowUpRight, Upload } from "lucide-react";
import { cn } from "@/lib/utils";

export type DocumentFileType = "PDF" | "IMG" | "CSV" | "XLS" | "MD" | "JSON" | "SQL" | string;

export interface DocumentLinkProps {
  href?: string;
  label: string;
  fileType?: DocumentFileType;
  meta?: string;
  variant?: "chip" | "card";
  unavailable?: boolean;
  download?: boolean | string;
  external?: boolean;
  className?: string;
}

export function inferDocumentType(fileType?: string, href?: string, label?: string): string {
  if (fileType) return fileType.trim().toUpperCase();
  const source = `${href ?? ""} ${label ?? ""}`.toLowerCase();
  if (/\.pdf(?:\b|[?#])/.test(source)) return "PDF";
  if (/\.(?:png|jpe?g|webp|gif|svg|avif)(?:\b|[?#])/.test(source)) return "IMG";
  if (/\.csv(?:\b|[?#])/.test(source)) return "CSV";
  if (/\.xlsx?(?:\b|[?#])/.test(source)) return "XLS";
  if (/\.md(?:\b|[?#])/.test(source)) return "MD";
  if (/\.json(?:\b|[?#])/.test(source)) return "JSON";
  if (/\.sql(?:\b|[?#])/.test(source)) return "SQL";
  return "FIL";
}

function fileTypeAccent(kind: string): string {
  switch (kind) {
    case "PDF":
      return "var(--red)";
    case "IMG":
    case "PNG":
    case "JPG":
    case "JPEG":
    case "WEBP":
    case "SVG":
      return "var(--viz-4)";
    case "CSV":
    case "XLS":
    case "XLSX":
      return "var(--viz-good)";
    case "MD":
    case "JSON":
    case "SQL":
      return "var(--viz-1)";
    default:
      return "var(--muted)";
  }
}

function FoldedSheetIcon({ accent }: { accent: string }) {
  return (
    <svg
      width="20"
      height="24"
      viewBox="0 0 20 24"
      fill="none"
      aria-hidden="true"
      className="doc-link-sheet shrink-0"
    >
      <path
        d="M3 2.5H12.5L17 7V21.5H3V2.5Z"
        stroke="var(--border-strong)"
        fill="var(--surface)"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path
        d="M12.5 2.5V7H17"
        stroke={accent}
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <line x1="6" y1="12" x2="14" y2="12" stroke={accent} strokeWidth="1.5" strokeLinecap="round" />
      <line x1="6" y1="16" x2="12" y2="16" stroke="var(--muted-2)" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

export function DocumentLink({
  href,
  label,
  fileType,
  meta,
  variant = "chip",
  unavailable = false,
  download,
  external = false,
  className,
}: DocumentLinkProps) {
  const resolvedType = inferDocumentType(fileType, href, label);
  const accent = fileTypeAccent(resolvedType);
  const isDisabled = unavailable || !href;

  const body = (
    <>
      <FoldedSheetIcon accent={isDisabled ? "var(--muted-2)" : accent} />
      <span className="doc-link-content">
        <span className="doc-link-title">{label}</span>
        {meta && <span className="doc-link-meta">{meta}</span>}
      </span>
      <span className="doc-link-tag" data-file-type={resolvedType}>
        <span
          aria-hidden="true"
          className="fig-key"
          style={{ color: isDisabled ? "var(--muted-2)" : accent }}
        />
        <span>{resolvedType}</span>
      </span>
    </>
  );

  const classes = cn(
    "doc-link",
    variant === "card" ? "is-card" : "is-chip",
    isDisabled && "is-unavailable",
    className
  );

  if (isDisabled) {
    return (
      <span className={classes} aria-disabled="true" data-unavailable="true">
        {body}
      </span>
    );
  }

  const isNativeAnchor = Boolean(download || external || /^(?:https?:|mailto:|\/api\/)/.test(href));

  if (isNativeAnchor) {
    return (
      <a
        href={href}
        download={download}
        target={external ? "_blank" : undefined}
        rel={external ? "noopener noreferrer" : undefined}
        className={classes}
      >
        {body}
      </a>
    );
  }

  return (
    <Link href={href} className={classes}>
      {body}
    </Link>
  );
}

/* ── GoLink ── */

export interface GoLinkProps {
  href: string;
  children: ReactNode;
  direction?: "right" | "away" | "down";
  external?: boolean;
  className?: string;
}

export function GoLink({
  href,
  children,
  direction = "right",
  external,
  className,
}: GoLinkProps) {
  const isAway = direction === "away" || external;
  const dirClass =
    direction === "down"
      ? "go-link-down"
      : isAway
        ? "go-link-away"
        : "";
  const classes = cn("go-link", dirClass, className);

  const icon =
    direction === "down" ? (
      <ArrowDown className="go-link-icon w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
    ) : isAway ? (
      <ArrowUpRight className="go-link-icon w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
    ) : (
      <ArrowRight className="go-link-icon w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
    );

  if (isAway || href.startsWith("#") || /^(?:https?:|mailto:)/.test(href)) {
    return (
      <a
        href={href}
        target={isAway ? "_blank" : undefined}
        rel={isAway ? "noopener noreferrer" : undefined}
        className={classes}
      >
        <span>{children}</span>
        {icon}
      </a>
    );
  }

  return (
    <Link href={href} className={classes}>
      <span>{children}</span>
      {icon}
    </Link>
  );
}

/* ── FileInput ── */

export interface FileInputProps {
  label?: string;
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  emptyText?: string;
  onFilesChange: (files: File[]) => void;
  id?: string;
  className?: string;
}

export function FileInput({
  label = "Velg fil",
  accept,
  multiple = false,
  disabled = false,
  emptyText = "Ingen fil valgt",
  onFilesChange,
  id,
  className,
}: FileInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const inputRef = useRef<HTMLInputElement>(null);
  const [selectedNames, setSelectedNames] = useState<string[]>([]);

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files ? Array.from(e.target.files) : [];
    setSelectedNames(list.map((f) => f.name));
    onFilesChange(list);
  };

  const statusText =
    selectedNames.length === 0
      ? emptyText
      : selectedNames.length === 1
        ? selectedNames[0]
        : `${selectedNames.length} filer valgt: ${selectedNames.join(", ")}`;

  return (
    <div className={cn("file-input-wrap", className)}>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={handleChange}
        className="sr-only"
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        className="file-input-btn"
      >
        <Upload className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
        <span>{label}</span>
      </button>
      <span className="file-input-status" aria-live="polite">
        {statusText}
      </span>
    </div>
  );
}

export default DocumentLink;
