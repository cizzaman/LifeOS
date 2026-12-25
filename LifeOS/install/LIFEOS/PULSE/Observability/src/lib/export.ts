/**
 * Client-side data export library for LifeOS Pulse Observability.
 * Provides formula-injection-safe CSV, TSV, JSON, SpreadsheetML XML, filename sanitization,
 * and leak-free Blob downloads.
 */

export interface ExportColumn<T = Record<string, unknown>> {
  key: string;
  label: string;
  get?: (row: T) => unknown;
}

export interface CsvOptions {
  /** Column separator (default ";") */
  delimiter?: string;
  /** Prepend UTF-8 BOM "\uFEFF" for Excel compatibility (default true) */
  bom?: boolean;
  /** Line terminator (default "\r\n" per RFC 4180) */
  lineEnding?: "\r\n" | "\n";
}

export interface JsonExportMeta {
  title?: string;
  exportedAt?: string;
  filters?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SpreadsheetSheet<T = Record<string, unknown>> {
  name: string;
  columns: readonly ExportColumn<T>[];
  rows: readonly T[];
}

/**
 * Matches ASCII formula triggers (=, +, -, @, tab, CR, LF), optional leading whitespace before them,
 * and Unicode fullwidth equivalents (＝ \uFF1D, ＋ \uFF0B, － \uFF0D, ＠ \uFF20).
 */
const FORMULA_LEAD_RE =
  /^[\t\r\n]|^[ \u00A0\u2000-\u200B\uFEFF]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20\t\r\n]/;

/** XML 1.0 disallowed control characters plus non-characters U+FFFE/U+FFFF. */
const XML_INVALID_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

export function stripXmlInvalidChars(input: string): string {
  return input.replace(XML_INVALID_CONTROL_RE, "");
}

export function escapeXml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatCellValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (raw instanceof Date) return raw.toISOString();
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return String(raw);
}

/**
 * Neutralize spreadsheet formula injection by prefixing dangerous leading characters
 * (ASCII = + - @ \t \r \n, optional leading spaces, and Unicode fullwidth ＝ ＋ － ＠) with "'".
 */
export function sanitizeFormulaCell(raw: unknown): string {
  const str = formatCellValue(raw);
  if (!str) return "";
  return FORMULA_LEAD_RE.test(str) ? `'${str}` : str;
}

function readCell<T>(row: T, col: ExportColumn<T>): unknown {
  if (col.get) return col.get(row);
  if (row && typeof row === "object") {
    return (row as Record<string, unknown>)[col.key];
  }
  return undefined;
}

function quoteCsvField(value: string, delimiter: string): string {
  const needsQuotes =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\r") ||
    value.includes("\n");
  if (!needsQuotes) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/** Serialize tabular rows to RFC 4180 CSV with UTF-8 BOM, ";" default delimiter, and formula guard. */
export function toCsv<T = Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly ExportColumn<T>[],
  opts: CsvOptions = {}
): string {
  const delimiter = opts.delimiter ?? ";";
  const bom = opts.bom ?? true;
  const lineEnding = opts.lineEnding ?? "\r\n";

  const lines: string[] = [];
  lines.push(
    columns.map((c) => quoteCsvField(sanitizeFormulaCell(c.label), delimiter)).join(delimiter)
  );
  for (const row of rows) {
    lines.push(
      columns
        .map((c) => quoteCsvField(sanitizeFormulaCell(readCell(row, c)), delimiter))
        .join(delimiter)
    );
  }
  return (bom ? "\uFEFF" : "") + lines.join(lineEnding) + lineEnding;
}

function sanitizeTsvCell(raw: unknown): string {
  const guarded = sanitizeFormulaCell(raw);
  return guarded.replace(/\r\n|\r|\n|\t/g, " ");
}

/** Serialize tabular rows to tab-separated text with formula guard and newline/tab stripping. */
export function toTsv<T = Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly ExportColumn<T>[]
): string {
  const lines: string[] = [];
  lines.push(columns.map((c) => sanitizeTsvCell(c.label)).join("\t"));
  for (const row of rows) {
    lines.push(columns.map((c) => sanitizeTsvCell(readCell(row, c))).join("\t"));
  }
  return lines.join("\n") + "\n";
}

/** Serialize rows to pretty JSON with export timestamp, count, and optional filter metadata. */
export function toJsonExport<T = Record<string, unknown>>(
  rows: readonly T[],
  meta?: JsonExportMeta
): string {
  const exportedAt = meta?.exportedAt ?? new Date().toISOString();
  const extra: Record<string, unknown> = {};
  if (meta) {
    for (const [k, v] of Object.entries(meta)) {
      if (k === "exportedAt" || k === "rows" || k === "count") continue;
      extra[k] = v;
    }
  }
  return JSON.stringify(
    {
      exportedAt,
      ...extra,
      count: rows.length,
      rows,
    },
    null,
    2
  );
}

function sanitizeWorksheetName(raw: string, used: Set<string>, fallbackIdx: number): string {
  let clean = stripXmlInvalidChars(raw)
    .replace(/[:\\/?*\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "");
  if (!clean) clean = `Ark ${fallbackIdx + 1}`;
  if (clean.length > 31) clean = clean.slice(0, 31).trim();

  let candidate = clean;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const tag = ` (${suffix++})`;
    candidate = clean.slice(0, Math.max(1, 31 - tag.length)) + tag;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Serialize one or more sheets to SpreadsheetML 2003 XML (client-side Excel fallback).
 * Every cell is explicitly typed as ss:Type="String" with formula-trigger sanitization and zero formulas.
 */
export function toSpreadsheetXml(sheets: readonly SpreadsheetSheet<any>[]): string {
  const usedNames = new Set<string>();
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?mso-application progid="Excel.Sheet"?>',
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">',
  ];

  const effectiveSheets: readonly SpreadsheetSheet<any>[] =
    sheets.length > 0 ? sheets : [{ name: "Data", columns: [], rows: [] }];

  effectiveSheets.forEach((sheet, idx) => {
    const name = sanitizeWorksheetName(sheet.name, usedNames, idx);
    parts.push(`<Worksheet ss:Name="${escapeXml(name)}"><Table>`);

    if (sheet.columns.length > 0) {
      parts.push("<Row>");
      for (const col of sheet.columns) {
        const text = escapeXml(sanitizeFormulaCell(stripXmlInvalidChars(col.label)));
        parts.push(`<Cell><Data ss:Type="String">${text}</Data></Cell>`);
      }
      parts.push("</Row>");

      for (const row of sheet.rows) {
        parts.push("<Row>");
        for (const col of sheet.columns) {
          const val = stripXmlInvalidChars(formatCellValue(readCell(row, col)));
          const text = escapeXml(sanitizeFormulaCell(val));
          parts.push(`<Cell><Data ss:Type="String">${text}</Data></Cell>`);
        }
        parts.push("</Row>");
      }
    }

    parts.push("</Table></Worksheet>");
  });

  parts.push("</Workbook>");
  return parts.join("\n");
}

/**
 * Sanitize a download filename: strips path separators, traversal sequences, control characters,
 * and filesystem-unsafe symbols while keeping readable names (including æ, ø, å).
 */
export function sanitizeFilename(base: string, ext?: string): string {
  const cleanExt = ext ? ext.replace(/^\.+/, "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase() : "";

  let name = String(base ?? "")
    .replace(/[\x00-\x1F\x7F]/g, "")
    .replace(/[/\\]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/[<>:"|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-_]+|[.\-_]+$/g, "");

  if (cleanExt && name.toLowerCase().endsWith(`.${cleanExt}`)) {
    name = name.slice(0, -(cleanExt.length + 1)).replace(/[.\-_]+$/g, "");
  }

  if (!name) name = "export";
  if (name.length > 120) {
    name = name.slice(0, 120).replace(/[.\-_]+$/g, "") || "export";
  }

  return cleanExt ? `${name}.${cleanExt}` : name;
}

/** Trigger a client-side file download from a BlobPart and revoke the object URL immediately. */
export function downloadBlob(content: BlobPart, filename: string, mime: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = sanitizeFilename(filename);
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}
