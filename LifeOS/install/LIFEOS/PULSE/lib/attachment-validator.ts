/**
 * Magic-byte attachment validator, quota enforcer, and safe download header builder.
 *
 * Security invariants:
 *   - File type is ALWAYS decided from actual bytes (magic bytes + structure), never
 *     by trusting browser MIME types or file extensions alone.
 *   - Explicitly rejects HTML, SVG, executables (MZ/PE, ELF, Mach-O), and legacy binary
 *     Office files (.doc/.xls/.ppt OLE2 D0 CF 11 E0).
 *   - Enforces per-file (10 MB), per-upload (5), per-wish (10), and global storage
 *     (200 MB) quotas plus SHA-256 deduplication per wish.
 *   - Download headers enforce `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`,
 *     sandbox CSP, and `Content-Disposition: inline` ONLY for PNG/JPEG/WebP/PDF.
 */

import { sha256Hex } from "./crypto";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILES_PER_UPLOAD = 5;
export const MAX_ATTACHMENTS_PER_WISH = 10;
export const MAX_TOTAL_STORAGE_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_FILENAME_LENGTH = 180;

export type AttachmentKind =
  | "png"
  | "jpeg"
  | "webp"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "csv"
  | "txt";

export const ATTACHMENT_MIMES: Record<AttachmentKind, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  txt: "text/plain",
};

export const INLINE_MIMES = new Set<string>([
  ATTACHMENT_MIMES.png,
  ATTACHMENT_MIMES.jpeg,
  ATTACHMENT_MIMES.webp,
  ATTACHMENT_MIMES.pdf,
]);

export const IMAGE_MIMES = new Set<string>([
  ATTACHMENT_MIMES.png,
  ATTACHMENT_MIMES.jpeg,
  ATTACHMENT_MIMES.webp,
]);

export interface AttachmentValidationLimits {
  maxFileBytes?: number;
  maxFilesPerUpload?: number;
  maxAttachmentsPerWish?: number;
  maxTotalStorageBytes?: number;
}

export interface ValidatedAttachment {
  filename: string;
  kind: AttachmentKind;
  mime: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  bytes: Uint8Array;
}

export interface AttachmentInput {
  filename: string;
  bytes: Uint8Array;
}

export class AttachmentValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "AttachmentValidationError";
    this.code = code;
    this.status = status;
  }
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR_TAG = [0x49, 0x48, 0x44, 0x52] as const;
const OLE2_SIG = [0xd0, 0xcf, 0x11, 0xe0] as const;
const ELF_SIG = [0x7f, 0x45, 0x4c, 0x46] as const;
const ZIP_LOCAL_SIG = [0x50, 0x4b, 0x03, 0x04] as const;
const PDF_SIG = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-

const MACHO_SIGS: readonly (readonly number[])[] = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
  [0xbe, 0xba, 0xfe, 0xca],
];

// Strips C0/C1 control characters, path separators, and Unicode bidi overrides.
const UNSAFE_NAME_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]+/g;

const ACTIVE_MARKUP_RE =
  /^(?:\uFEFF)?\s*(?:<\?xml[\s\S]{0,256}?\?>\s*)?(?:<!doctype\s+html\b|<html\b|<script\b|<svg\b|<iframe\b|<object\b|<embed\b|<head\b|<body\b)/i;

const EMBEDDED_DANGEROUS_TAG_RE = /<(?:!doctype\s+html|html|script|svg)\b/i;

function startsWithBytes(bytes: Uint8Array, sig: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.length) return "";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function getExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function sanitizeFilename(rawName: string, fallbackExt: string): string {
  const base = (rawName || "").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(UNSAFE_NAME_CHARS, "-")
    .replace(/^\.+/, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    return `vedlegg.${fallbackExt}`;
  }

  if (cleaned.length <= MAX_FILENAME_LENGTH) {
    return cleaned;
  }

  const ext = getExtension(cleaned);
  if (ext && ext.length <= 12) {
    const stemMax = Math.max(1, MAX_FILENAME_LENGTH - ext.length - 1);
    const stem = cleaned.slice(0, cleaned.length - ext.length - 1).slice(0, stemMax).trim();
    return `${stem || "vedlegg"}.${ext}`;
  }
  return cleaned.slice(0, MAX_FILENAME_LENGTH).trim() || `vedlegg.${fallbackExt}`;
}

function detectBlockedBinarySignature(bytes: Uint8Array): string | null {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return "Executable (MZ/PE) files are not allowed.";
  }
  if (startsWithBytes(bytes, ELF_SIG)) {
    return "Executable (ELF) files are not allowed.";
  }
  for (const sig of MACHO_SIGS) {
    if (startsWithBytes(bytes, sig)) {
      return "Executable (Mach-O) files are not allowed.";
    }
  }
  if (startsWithBytes(bytes, OLE2_SIG)) {
    return "Legacy binary Office (.doc/.xls/.ppt) files are not allowed. Use modern .docx/.xlsx/.pptx or PDF.";
  }
  return null;
}

function detectBlockedMarkup(bytes: Uint8Array): string | null {
  const sampleLen = Math.min(bytes.length, 4096);
  const sample = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, sampleLen));
  if (ACTIVE_MARKUP_RE.test(sample)) {
    return "HTML and SVG files are not allowed as attachments.";
  }
  // Catch HTML/SVG wrapped after short comments or whitespace in text files
  if (EMBEDDED_DANGEROUS_TAG_RE.test(sample.slice(0, 512))) {
    return "HTML and SVG markup is not allowed in attachments.";
  }
  return null;
}

function inspectPng(bytes: Uint8Array): { width: number; height: number } | null {
  if (!startsWithBytes(bytes, PNG_SIG)) return null;
  // Minimum PNG header: 8 sig + 4 IHDR length + 4 'IHDR' + 13 IHDR data = 29 bytes
  // (we require at least 24 bytes so width/height are present and IHDR length === 13)
  if (bytes.length < 24) {
    throw new AttachmentValidationError(
      "invalid_png",
      "Invalid PNG file: missing or truncated IHDR chunk.",
    );
  }
  const ihdrLen = readUint32BE(bytes, 8);
  if (ihdrLen !== 13 || !startsWithBytes(bytes, IHDR_TAG, 12)) {
    throw new AttachmentValidationError(
      "invalid_png",
      "Invalid PNG file: IHDR chunk must immediately follow PNG signature.",
    );
  }
  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  if (width === 0 || height === 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new AttachmentValidationError(
      "invalid_png_dimensions",
      `Invalid PNG dimensions (${width}x${height}). Must be between 1 and ${MAX_IMAGE_DIMENSION}px.`,
    );
  }
  return { width, height };
}

function inspectJpeg(bytes: Uint8Array): { width: number | null; height: number | null } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return null;
  }
  if (bytes[3]! < 0xc0 || bytes[3]! === 0xff) {
    throw new AttachmentValidationError("invalid_jpeg", "Invalid JPEG marker structure.");
  }

  let offset = 2;
  let markersSeen = 0;
  while (offset + 3 < bytes.length && markersSeen < 512) {
    markersSeen++;
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset++;

    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // Standalone markers
    if (offset + 1 >= bytes.length) break;

    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7 && offset + 6 < bytes.length) {
      const height = readUint16BE(bytes, offset + 3);
      const width = readUint16BE(bytes, offset + 5);
      if (
        width === 0 ||
        height === 0 ||
        width > MAX_IMAGE_DIMENSION ||
        height > MAX_IMAGE_DIMENSION
      ) {
        throw new AttachmentValidationError(
          "invalid_jpeg_dimensions",
          `Invalid JPEG dimensions (${width}x${height}).`,
        );
      }
      return { width, height };
    }
    offset += segLen;
  }

  return { width: null, height: null };
}

function inspectWebp(bytes: Uint8Array): { width: number | null; height: number | null } | null {
  if (bytes.length < 16) return null;
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WEBP") {
    return null;
  }
  const chunk = readAscii(bytes, 12, 4);
  if (chunk !== "VP8 " && chunk !== "VP8L" && chunk !== "VP8X") {
    throw new AttachmentValidationError("invalid_webp", "Unsupported or malformed WebP container.");
  }

  let width: number | null = null;
  let height: number | null = null;

  if (chunk === "VP8X" && bytes.length >= 30) {
    width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
  } else if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = readUint32LE(bytes, 21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
  } else if (
    chunk === "VP8 " &&
    bytes.length >= 30 &&
    bytes[23] === 0x9d &&
    bytes[24] === 0x01 &&
    bytes[25] === 0x2a
  ) {
    width = readUint16LE(bytes, 26) & 0x3fff;
    height = readUint16LE(bytes, 28) & 0x3fff;
  }

  if (
    width !== null &&
    height !== null &&
    (width <= 0 || height <= 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION)
  ) {
    throw new AttachmentValidationError(
      "invalid_webp_dimensions",
      `Invalid WebP dimensions (${width}x${height}).`,
    );
  }

  return { width, height };
}

function extractZipEntryNames(bytes: Uint8Array): string[] {
  const names = new Set<string>();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const maxEntries = 10_000;

  // 1. Try End of Central Directory (EOCD) near end of file (most accurate for ZIPs)
  const minEocdPos = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minEocdPos; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const totalEntries = readUint16LE(bytes, i + 10);
      const cdSize = readUint32LE(bytes, i + 12);
      const cdOffset = readUint32LE(bytes, i + 16);
      if (cdOffset + cdSize <= bytes.length && totalEntries <= maxEntries) {
        let pos = cdOffset;
        let count = 0;
        while (pos + 46 <= cdOffset + cdSize && count < totalEntries) {
          if (
            bytes[pos] !== 0x50 ||
            bytes[pos + 1] !== 0x4b ||
            bytes[pos + 2] !== 0x01 ||
            bytes[pos + 3] !== 0x02
          ) {
            break;
          }
          const nameLen = readUint16LE(bytes, pos + 28);
          const extraLen = readUint16LE(bytes, pos + 30);
          const commentLen = readUint16LE(bytes, pos + 32);
          const nextPos = pos + 46 + nameLen + extraLen + commentLen;
          if (nextPos > bytes.length) break;
          const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
          names.add(name);
          pos = nextPos;
          count++;
        }
        if (names.size > 0) {
          return Array.from(names);
        }
      }
      break;
    }
  }

  // 2. Fallback: walk Local File Headers sequentially
  let pos = 0;
  let count = 0;
  while (pos + 30 <= bytes.length && count < maxEntries) {
    if (
      bytes[pos] !== 0x50 ||
      bytes[pos + 1] !== 0x4b ||
      bytes[pos + 2] !== 0x03 ||
      bytes[pos + 3] !== 0x04
    ) {
      break;
    }
    const flags = readUint16LE(bytes, pos + 6);
    const compressedSize = readUint32LE(bytes, pos + 18);
    const nameLen = readUint16LE(bytes, pos + 26);
    const extraLen = readUint16LE(bytes, pos + 28);
    const dataStart = pos + 30 + nameLen + extraLen;
    if (dataStart > bytes.length) break;
    const name = decoder.decode(bytes.subarray(pos + 30, pos + 30 + nameLen));
    names.add(name);
    count++;
    // If data descriptor bit (bit 3) is set and compressedSize is 0, cannot skip safely without EOCD
    if ((flags & 0x08) !== 0 && compressedSize === 0) break;
    pos = dataStart + compressedSize;
  }

  return Array.from(names);
}

function inspectOoxml(bytes: Uint8Array, filename: string): AttachmentKind | null {
  if (!startsWithBytes(bytes, ZIP_LOCAL_SIG)) return null;
  const entries = extractZipEntryNames(bytes);
  const entrySet = new Set(entries.map((e) => e.replace(/^\/+/, "")));

  if (!entrySet.has("[Content_Types].xml")) {
    throw new AttachmentValidationError(
      "unsupported_zip",
      "Generic ZIP archives are not allowed. Only OOXML (.docx, .xlsx, .pptx) files are accepted.",
    );
  }

  if (entrySet.has("word/document.xml")) return "docx";
  if (entrySet.has("xl/workbook.xml")) return "xlsx";
  if (entrySet.has("ppt/presentation.xml")) return "pptx";

  const ext = getExtension(filename);
  if (ext === "docx" || ext === "xlsx" || ext === "pptx") {
    return ext;
  }

  throw new AttachmentValidationError(
    "unsupported_ooxml",
    "ZIP file has [Content_Types].xml but is not a recognized .docx, .xlsx, or .pptx document.",
  );
}

function inspectPlainText(bytes: Uint8Array, filename: string): AttachmentKind | null {
  const ext = getExtension(filename);
  if (ext !== "csv" && ext !== "txt") return null;

  // Reject any NUL byte
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x00) {
      throw new AttachmentValidationError(
        "binary_in_text",
        "Text/CSV file contains NUL bytes and cannot be accepted.",
      );
    }
  }

  // Enforce valid UTF-8
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AttachmentValidationError(
      "invalid_utf8",
      "Text/CSV file must be valid UTF-8.",
    );
  }

  return ext;
}

export function validateAttachmentBytes(
  bytes: Uint8Array,
  rawFilename: string,
  limits?: AttachmentValidationLimits,
): ValidatedAttachment {
  const maxFileBytes = limits?.maxFileBytes ?? MAX_FILE_BYTES;

  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new AttachmentValidationError("empty_file", "Attachment file is empty.");
  }

  if (bytes.byteLength > maxFileBytes) {
    throw new AttachmentValidationError(
      "file_too_large",
      `Attachment exceeds maximum allowed size of ${Math.round(maxFileBytes / (1024 * 1024))} MB.`,
      413,
    );
  }

  const blockedBinary = detectBlockedBinarySignature(bytes);
  if (blockedBinary) {
    throw new AttachmentValidationError("disallowed_file_type", blockedBinary);
  }

  // 1. PNG (signature + IHDR + dimension bounds)
  const png = inspectPng(bytes);
  if (png) {
    return {
      filename: sanitizeFilename(rawFilename, "png"),
      kind: "png",
      mime: ATTACHMENT_MIMES.png,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: png.width,
      height: png.height,
      bytes,
    };
  }

  // 2. JPEG
  const jpeg = inspectJpeg(bytes);
  if (jpeg) {
    return {
      filename: sanitizeFilename(rawFilename, "jpg"),
      kind: "jpeg",
      mime: ATTACHMENT_MIMES.jpeg,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: jpeg.width,
      height: jpeg.height,
      bytes,
    };
  }

  // 3. WebP
  const webp = inspectWebp(bytes);
  if (webp) {
    return {
      filename: sanitizeFilename(rawFilename, "webp"),
      kind: "webp",
      mime: ATTACHMENT_MIMES.webp,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: webp.width,
      height: webp.height,
      bytes,
    };
  }

  // 4. PDF
  if (startsWithBytes(bytes, PDF_SIG) && bytes.byteLength >= 8) {
    return {
      filename: sanitizeFilename(rawFilename, "pdf"),
      kind: "pdf",
      mime: ATTACHMENT_MIMES.pdf,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: null,
      height: null,
      bytes,
    };
  }

  // 5. OOXML (.docx / .xlsx / .pptx)
  const ooxml = inspectOoxml(bytes, rawFilename);
  if (ooxml) {
    return {
      filename: sanitizeFilename(rawFilename, ooxml),
      kind: ooxml,
      mime: ATTACHMENT_MIMES[ooxml],
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: null,
      height: null,
      bytes,
    };
  }

  // 6. Reject active web markup (HTML / SVG) before text/CSV check
  const blockedMarkup = detectBlockedMarkup(bytes);
  if (blockedMarkup) {
    throw new AttachmentValidationError("disallowed_file_type", blockedMarkup);
  }

  // 7. CSV / TXT (valid UTF-8 without NUL bytes)
  const textKind = inspectPlainText(bytes, rawFilename);
  if (textKind) {
    return {
      filename: sanitizeFilename(rawFilename, textKind),
      kind: textKind,
      mime: ATTACHMENT_MIMES[textKind],
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: null,
      height: null,
      bytes,
    };
  }

  throw new AttachmentValidationError(
    "unsupported_file_type",
    "File type is not supported. Allowed: PNG, JPEG, WebP, PDF, DOCX, XLSX, PPTX, CSV, TXT.",
  );
}

export interface ValidateBatchOptions extends AttachmentValidationLimits {
  existingHashes?: Iterable<string>;
  existingWishAttachmentCount?: number;
  existingTotalStorageBytes?: number;
}

export function validateAttachmentBatch(
  files: readonly AttachmentInput[],
  opts?: ValidateBatchOptions,
): ValidatedAttachment[] {
  const maxFilesPerUpload = opts?.maxFilesPerUpload ?? MAX_FILES_PER_UPLOAD;
  const maxAttachmentsPerWish = opts?.maxAttachmentsPerWish ?? MAX_ATTACHMENTS_PER_WISH;
  const maxTotalStorageBytes = opts?.maxTotalStorageBytes ?? MAX_TOTAL_STORAGE_BYTES;

  if (files.length === 0) {
    return [];
  }

  if (files.length > maxFilesPerUpload) {
    throw new AttachmentValidationError(
      "too_many_files_per_upload",
      `At most ${maxFilesPerUpload} files may be uploaded at once.`,
    );
  }

  const existingCount = opts?.existingWishAttachmentCount ?? 0;
  if (existingCount + files.length > maxAttachmentsPerWish) {
    throw new AttachmentValidationError(
      "too_many_attachments",
      `A wish may have at most ${maxAttachmentsPerWish} attachments.`,
    );
  }

  const knownHashes = new Set<string>(opts?.existingHashes ?? []);
  let projectedTotalBytes = opts?.existingTotalStorageBytes ?? 0;
  const validated: ValidatedAttachment[] = [];

  for (const file of files) {
    const item = validateAttachmentBytes(file.bytes, file.filename, opts);
    if (knownHashes.has(item.sha256)) {
      throw new AttachmentValidationError(
        "duplicate_attachment",
        "An identical attachment already exists on this wish.",
        409,
      );
    }
    projectedTotalBytes += item.sizeBytes;
    if (projectedTotalBytes > maxTotalStorageBytes) {
      throw new AttachmentValidationError(
        "storage_quota_exceeded",
        "Total attachment storage limit has been reached.",
        413,
      );
    }
    knownHashes.add(item.sha256);
    validated.push(item);
  }

  return validated;
}

export function isInlineAttachmentMime(mime: string): boolean {
  return INLINE_MIMES.has(mime.toLowerCase());
}

export function isImageAttachmentMime(mime: string): boolean {
  return IMAGE_MIMES.has(mime.toLowerCase());
}

export function buildContentDisposition(filename: string, mime: string): string {
  const fallbackExt =
    Object.entries(ATTACHMENT_MIMES).find(([, value]) => value === mime)?.[0] ?? "bin";
  const safeName = sanitizeFilename(filename, fallbackExt).replace(/"/g, "'");
  const asciiFallback =
    safeName
      .normalize("NFKD")
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\;%]/g, "_")
      .trim() || `vedlegg.${fallbackExt}`;
  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const disposition = isInlineAttachmentMime(mime) ? "inline" : "attachment";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export function buildAttachmentResponseHeaders(
  filename: string,
  mime: string,
  sizeBytes: number,
): Record<string, string> {
  const contentType =
    mime === "text/plain" || mime === "text/csv" ? `${mime}; charset=utf-8` : mime;
  return {
    "Content-Type": contentType,
    "Content-Length": String(sizeBytes),
    "Content-Disposition": buildContentDisposition(filename, mime),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
}
