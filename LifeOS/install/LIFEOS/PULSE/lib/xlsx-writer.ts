/**
 * Zero-dependency OOXML (.xlsx) writer for LifeOS Pulse.
 *
 * Security & fidelity guarantees:
 *  - Every cell uses inline strings (t="inlineStr"), making formula evaluation impossible in Excel/LibreOffice.
 *  - Strips XML 1.0 disallowed control characters (\x00-\x08, \x0B, \x0C, \x0E-\x1F, \uFFFE-\uFFFF).
 *  - Applies formula-trigger neutralization on all cell text (ASCII = + - @ \t \r \n and fullwidth equivalents).
 *  - Frozen header row (ySplit="1"), Excel autoFilter, and optional "Utvalg" cover sheet for filter metadata.
 *  - Pure TypeScript minimal ZIP archive backed by node:zlib deflateRawSync + IEEE 802.3 CRC-32.
 */

import { deflateRawSync } from "node:zlib";
import {
  escapeXml,
  formatCellValue,
  sanitizeFormulaCell,
  stripXmlInvalidChars,
} from "./export";

export const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface XlsxColumn<T = Record<string, unknown>> {
  key: string;
  label: string;
  width?: number;
  get?: (row: T) => unknown;
}

export interface XlsxSheet<T = Record<string, unknown>> {
  name: string;
  columns: readonly XlsxColumn<T>[];
  rows: readonly T[];
  /** Freeze row 1 (default true) */
  freezeHeader?: boolean;
  /** Add Excel autoFilter across the table range (default true) */
  autoFilter?: boolean;
}

export interface XlsxSelectionMeta {
  title?: string;
  exportedAt?: string;
  filters?: Array<{ label: string; value: unknown }> | Record<string, unknown>;
  notes?: string[];
  /** Cover sheet name (default "Utvalg") */
  sheetName?: string;
}

export interface XlsxOptions {
  /** Optional cover sheet ("Utvalg") listing export title, timestamp, and active filter metadata */
  selection?: XlsxSelectionMeta;
}

const encoder = new TextEncoder();

/* ── IEEE 802.3 CRC-32 ── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* ── Minimal ZIP archive builder (DEFLATE via node:zlib) ── */

interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

function buildZip(entries: readonly ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  // Deterministic DOS timestamp: 1980-01-01 00:00:00
  const modTime = 0x0000;
  const modDate = 0x0021;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const uncompressed = entry.data;
    const compressed = new Uint8Array(deflateRawSync(uncompressed));
    const checksum = crc32(uncompressed);

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true);         // Version needed (2.0)
    lv.setUint16(6, 0x0800, true);     // General purpose bit flag: UTF-8 filename
    lv.setUint16(8, 8, true);          // Compression method: DEFLATE
    lv.setUint16(10, modTime, true);
    lv.setUint16(12, modDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, uncompressed.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);         // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, compressed);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true);         // Version made by
    cv.setUint16(6, 20, true);         // Version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 8, true);         // Compression method: DEFLATE
    cv.setUint16(12, modTime, true);
    cv.setUint16(14, modDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, uncompressed.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // Extra field length
    cv.setUint16(32, 0, true);         // File comment length
    cv.setUint16(34, 0, true);         // Disk number start
    cv.setUint16(36, 0, true);         // Internal file attributes
    cv.setUint32(38, 0, true);         // External file attributes
    cv.setUint32(42, offset, true);    // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  let centralSize = 0;
  for (const p of centralParts) centralSize += p.length;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

/* ── OOXML helpers ── */

/** Convert 1-based column index to Excel column letters (1 -> A, 26 -> Z, 27 -> AA). */
export function colIndexToLetter(index: number): string {
  let n = Math.max(1, Math.floor(index));
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/** Sanitize a worksheet name to Excel limits (<= 31 chars, no : \ / ? * [ ], unique). */
export function sanitizeSheetName(raw: string, used: Set<string>, fallbackIdx: number): string {
  let clean = stripXmlInvalidChars(String(raw ?? ""))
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

function readCell<T>(row: T, col: XlsxColumn<T>): unknown {
  if (col.get) return col.get(row);
  if (row && typeof row === "object") {
    return (row as Record<string, unknown>)[col.key];
  }
  return undefined;
}

function safeInlineText(raw: unknown): string {
  const cleaned = stripXmlInvalidChars(formatCellValue(raw));
  const guarded = sanitizeFormulaCell(cleaned);
  return escapeXml(guarded);
}

function renderInlineCell(ref: string, raw: unknown, styleIdx: number): string {
  const text = safeInlineText(raw);
  return `<c r="${ref}" t="inlineStr" s="${styleIdx}"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function buildWorksheetXml<T>(sheet: XlsxSheet<T>, isFirst: boolean): string {
  const cols = sheet.columns;
  const rows = sheet.rows;
  const freezeHeader = sheet.freezeHeader ?? true;
  const autoFilter = sheet.autoFilter ?? true;

  // Estimate column widths (clamped 10..48)
  const widths = cols.map((c) => {
    if (typeof c.width === "number" && c.width > 0) return Math.min(60, Math.max(8, c.width));
    let maxLen = c.label.length;
    const sampleCount = Math.min(rows.length, 200);
    for (let i = 0; i < sampleCount; i++) {
      const len = formatCellValue(readCell(rows[i], c)).length;
      if (len > maxLen) maxLen = len;
    }
    return Math.min(48, Math.max(10, maxLen + 3));
  });

  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
  ];

  // Sheet views (frozen header row)
  const tabAttr = isFirst ? ' tabSelected="1"' : "";
  if (freezeHeader) {
    parts.push(
      `<sheetViews><sheetView${tabAttr} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    );
  } else {
    parts.push(`<sheetViews><sheetView${tabAttr} workbookViewId="0"/></sheetViews>`);
  }

  parts.push('<sheetFormatPr defaultRowHeight="18"/>');

  if (cols.length > 0) {
    parts.push("<cols>");
    widths.forEach((w, i) => {
      parts.push(`<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`);
    });
    parts.push("</cols>");
  }

  parts.push("<sheetData>");

  if (cols.length > 0) {
    // Row 1: header
    const headerCells = cols.map((c, idx) =>
      renderInlineCell(`${colIndexToLetter(idx + 1)}1`, c.label, 1)
    );
    parts.push(`<row r="1">${headerCells.join("")}</row>`);

    // Data rows (2..N+1)
    for (let r = 0; r < rows.length; r++) {
      const rowNum = r + 2;
      const rowCells = cols.map((c, idx) =>
        renderInlineCell(`${colIndexToLetter(idx + 1)}${rowNum}`, readCell(rows[r], c), 0)
      );
      parts.push(`<row r="${rowNum}">${rowCells.join("")}</row>`);
    }
  }

  parts.push("</sheetData>");

  if (autoFilter && cols.length > 0) {
    const lastCol = colIndexToLetter(cols.length);
    const lastRow = Math.max(1, rows.length + 1);
    parts.push(`<autoFilter ref="A1:${lastCol}${lastRow}"/>`);
  }

  parts.push("</worksheet>");
  return parts.join("");
}

function buildSelectionSheet(meta: XlsxSelectionMeta): XlsxSheet<{ field: string; value: string }> {
  const rows: Array<{ field: string; value: string }> = [];
  if (meta.title) {
    rows.push({ field: "Rapport", value: meta.title });
  }
  rows.push({ field: "Eksportert", value: meta.exportedAt ?? new Date().toISOString() });

  if (Array.isArray(meta.filters)) {
    for (const item of meta.filters) {
      rows.push({ field: item.label, value: formatCellValue(item.value) });
    }
  } else if (meta.filters && typeof meta.filters === "object") {
    for (const [key, val] of Object.entries(meta.filters)) {
      rows.push({ field: key, value: formatCellValue(val) });
    }
  }

  if (meta.notes && meta.notes.length > 0) {
    meta.notes.forEach((note, idx) => {
      rows.push({ field: idx === 0 ? "Merknad" : `Merknad ${idx + 1}`, value: note });
    });
  }

  return {
    name: meta.sheetName ?? "Utvalg",
    columns: [
      { key: "field", label: "Felt", width: 24 },
      { key: "value", label: "Verdi", width: 48 },
    ],
    rows,
    freezeHeader: true,
    autoFilter: false,
  };
}

function buildStylesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<fonts count="2">',
    '<font><sz val="11"/><name val="Albert Sans"/></font>',
    '<font><sz val="11"/><name val="Albert Sans"/></font>',
    "</fonts>",
    '<fills count="3">',
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE9F0E4"/><bgColor indexed="64"/></patternFill></fill>',
    "</fills>",
    '<borders count="2">',
    "<border><left/><right/><top/><bottom/><diagonal/></border>",
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCAD1C8"/></bottom><diagonal/></border>',
    "</borders>",
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '<cellXfs count="2">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    "</cellXfs>",
    "</styleSheet>",
  ].join("");
}

function buildContentTypesXml(sheetCount: number): string {
  const overrides: string[] = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
  ];
  for (let i = 1; i <= sheetCount; i++) {
    overrides.push(
      `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    );
  }
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    ...overrides,
    "</Types>",
  ].join("");
}

function buildRootRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    "</Relationships>",
  ].join("");
}

function buildWorkbookXml(sheetNames: readonly string[]): string {
  const sheetTags = sheetNames.map(
    (name, idx) =>
      `<sheet name="${escapeXml(name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`
  );
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    `<sheets>${sheetTags.join("")}</sheets>`,
    "</workbook>",
  ].join("");
}

function buildWorkbookRelsXml(sheetCount: number): string {
  const rels: string[] = [];
  for (let i = 1; i <= sheetCount; i++) {
    rels.push(
      `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`
    );
  }
  rels.push(
    `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
  );
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ...rels,
    "</Relationships>",
  ].join("");
}

/**
 * Build a valid OOXML (.xlsx) archive as a Uint8Array with inline strings, frozen headers,
 * autoFilter, and an optional "Utvalg" cover sheet.
 */
export function buildXlsx(
  sheets: readonly XlsxSheet<any>[],
  opts: XlsxOptions = {}
): Uint8Array {
  const allSheets: XlsxSheet<any>[] = [];
  if (opts.selection) {
    allSheets.push(buildSelectionSheet(opts.selection));
  }
  for (const s of sheets) {
    allSheets.push(s);
  }
  if (allSheets.length === 0) {
    allSheets.push({ name: "Data", columns: [], rows: [] });
  }

  const usedNames = new Set<string>();
  const resolvedNames = allSheets.map((s, idx) => sanitizeSheetName(s.name, usedNames, idx));

  const zipEntries: ZipEntryInput[] = [
    {
      name: "[Content_Types].xml",
      data: encoder.encode(buildContentTypesXml(allSheets.length)),
    },
    {
      name: "_rels/.rels",
      data: encoder.encode(buildRootRelsXml()),
    },
    {
      name: "xl/workbook.xml",
      data: encoder.encode(buildWorkbookXml(resolvedNames)),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: encoder.encode(buildWorkbookRelsXml(allSheets.length)),
    },
    {
      name: "xl/styles.xml",
      data: encoder.encode(buildStylesXml()),
    },
  ];

  allSheets.forEach((sheet, idx) => {
    zipEntries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: encoder.encode(buildWorksheetXml(sheet, idx === 0)),
    });
  });

  return buildZip(zipEntries);
}
