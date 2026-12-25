"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { Camera, ClipboardPaste, Trash2, Upload } from "lucide-react";
import { DocumentLink, FileInput } from "@/components/controls";
import { formatCaptureTimestamp, useScreenCapture } from "@/hooks/useScreenCapture";
import { cn } from "@/lib/utils";

export const MAX_ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILES_PER_UPLOAD = 5;
export const MAX_ATTACHMENTS_PER_WISH = 10;

export const ALLOWED_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "csv",
  "txt",
] as const;

const ALLOWED_EXT_SET = new Set<string>(ALLOWED_EXTENSIONS);
const DISALLOWED_LEGACY_OFFICE = new Set(["doc", "xls", "ppt"]);
const DISALLOWED_MARKUP_OR_EXEC = new Set([
  "html",
  "htm",
  "svg",
  "exe",
  "dll",
  "bat",
  "sh",
  "cmd",
  "msi",
  "dmg",
  "app",
  "js",
  "mjs",
  "cjs",
]);

const IMAGE_MIME_SET = new Set(["image/png", "image/jpeg", "image/webp"]);
const IMAGE_EXT_SET = new Set(["png", "jpg", "jpeg", "webp"]);

export const ATTACHMENT_ACCEPT_ATTR =
  ".png,.jpg,.jpeg,.webp,.pdf,.docx,.xlsx,.pptx,.csv,.txt,image/png,image/jpeg,image/webp,application/pdf,text/csv,text/plain";

export interface Base64AttachmentPayload {
  filename: string;
  contentBase64: string;
}

export interface WishAttachmentsFieldProps {
  files: File[];
  onChange: (files: File[]) => void;
  /** Optional sanitized local route path for fullscreen same-origin screenshot capture. */
  capturePath?: string | null;
  /** Max files allowed in this upload batch (default 5). */
  maxFiles?: number;
  /** Number of attachments already saved on the wish (for total 10/wish cap). */
  existingCount?: number;
  /** Disable all inputs and paste/drop listeners (e.g. during submit or read-only/Observer mode). */
  disabled?: boolean;
  /** Attach document-level paste listener while this field is active (default true). */
  listenDocumentPaste?: boolean;
  className?: string;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toLocaleString("nb-NO", { maximumFractionDigits: kb < 10 ? 1 : 0 })} kB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toLocaleString("nb-NO", { maximumFractionDigits: 1 })} MB`;
}

function getFileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function isImageFile(file: File): boolean {
  if (IMAGE_MIME_SET.has(file.type.toLowerCase())) return true;
  return IMAGE_EXT_SET.has(getFileExtension(file.name));
}

function fileSignature(file: File): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

function documentTagForFile(file: File): string {
  const ext = getFileExtension(file.name).toUpperCase();
  if (ext === "XLSX") return "XLS";
  if (ext === "DOCX") return "DOCX";
  if (ext === "PPTX") return "PPTX";
  if (ext === "PDF" || ext === "CSV" || ext === "TXT") return ext;
  if (isImageFile(file)) return "IMG";
  return ext || "FIL";
}

function isEditablePasteTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = ((target as HTMLInputElement).type || "text").toLowerCase();
    return !["file", "checkbox", "radio", "button", "submit", "reset"].includes(type);
  }
  return false;
}

function normalizePastedFile(file: File): File {
  const ext = getFileExtension(file.name);
  const mime = file.type.toLowerCase();
  const isGenericImageName = !file.name || /^image\.\w+$/i.test(file.name) || /^blob$/i.test(file.name);
  if (IMAGE_MIME_SET.has(mime) && isGenericImageName) {
    const fallbackExt =
      ext ||
      (mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg");
    return new File([file], `utklipp-${formatCaptureTimestamp()}.${fallbackExt}`, {
      type: file.type,
    });
  }
  return file;
}

export async function fileToBase64Attachment(file: File): Promise<Base64AttachmentPayload> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return {
    filename: file.name || "vedlegg",
    contentBase64: btoa(binary),
  };
}

export function WishAttachmentsField({
  files,
  onChange,
  capturePath = null,
  maxFiles = MAX_FILES_PER_UPLOAD,
  existingCount = 0,
  disabled = false,
  listenDocumentPaste = true,
  className,
}: WishAttachmentsFieldProps) {
  const screenCapture = useScreenCapture();
  const [validationError, setValidationError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [isDragging, setIsDragging] = useState(false);
  const [previews, setPreviews] = useState<Record<string, string>>({});

  const dragDepthRef = useRef(0);
  const filesRef = useRef(files);
  filesRef.current = files;

  const remainingWishSlots = Math.max(0, MAX_ATTACHMENTS_PER_WISH - existingCount);
  const effectiveLimit = Math.min(maxFiles, remainingWishSlots);

  // Build DataURL thumbnails for selected image files (CSP-safe without requiring blob: URLs)
  useEffect(() => {
    const activeKeys = new Set(files.map(fileSignature));
    setPreviews((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (activeKeys.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    const readers: FileReader[] = [];
    for (const file of files) {
      if (!isImageFile(file)) continue;
      const key = fileSignature(file);
      if (previews[key]) continue;

      const reader = new FileReader();
      readers.push(reader);
      reader.onload = () => {
        if (typeof reader.result === "string") {
          setPreviews((prev) => (prev[key] ? prev : { ...prev, [key]: reader.result as string }));
        }
      };
      reader.readAsDataURL(file);
    }

    return () => {
      for (const r of readers) {
        if (r.readyState === FileReader.LOADING) {
          try {
            r.abort();
          } catch {
            // ignore
          }
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files]);

  const addCandidateFiles = useCallback(
    (incoming: File[], sourceLabel?: string) => {
      if (disabled || incoming.length === 0) return;

      const current = filesRef.current;
      const next = [...current];
      const existingSigs = new Set(current.map(fileSignature));
      const errors: string[] = [];
      let addedCount = 0;

      for (const rawFile of incoming) {
        if (next.length >= effectiveLimit) {
          errors.push(
            effectiveLimit < maxFiles
              ? `Maks ${MAX_ATTACHMENTS_PER_WISH} vedlegg totalt per ønske (${effectiveLimit} ledige plasser).`
              : `Du kan legge ved maks ${effectiveLimit} filer per opplasting.`,
          );
          break;
        }

        const ext = getFileExtension(rawFile.name);
        if (DISALLOWED_LEGACY_OFFICE.has(ext)) {
          errors.push(
            `${rawFile.name}: Eldre Office-format (.doc/.xls/.ppt) støttes ikke. Bruk .docx, .xlsx, .pptx eller PDF.`,
          );
          continue;
        }
        if (DISALLOWED_MARKUP_OR_EXEC.has(ext)) {
          errors.push(`${rawFile.name}: HTML, SVG og kjørbare filer tillates ikke som vedlegg.`);
          continue;
        }

        const mimeOk = IMAGE_MIME_SET.has(rawFile.type.toLowerCase());
        const extOk = ext !== "" && ALLOWED_EXT_SET.has(ext);
        if (!extOk && !mimeOk) {
          errors.push(
            `${rawFile.name}: Filtypen støttes ikke. Tillatt: PNG, JPEG, WebP, PDF, DOCX, XLSX, PPTX, CSV og TXT.`,
          );
          continue;
        }

        if (rawFile.size <= 0) {
          errors.push(`${rawFile.name}: Filen er tom.`);
          continue;
        }

        if (rawFile.size > MAX_ATTACHMENT_FILE_BYTES) {
          errors.push(`${rawFile.name}: Filen er over grensen på 10 MB.`);
          continue;
        }

        const sig = fileSignature(rawFile);
        if (existingSigs.has(sig)) {
          errors.push(`${rawFile.name}: Filen er allerede lagt til.`);
          continue;
        }

        existingSigs.add(sig);
        next.push(rawFile);
        addedCount++;
      }

      if (addedCount > 0) {
        onChange(next);
        setStatusMessage(
          sourceLabel
            ? `${addedCount} ${addedCount === 1 ? "vedlegg" : "vedlegg"} lagt til (${sourceLabel}).`
            : `${addedCount} ${addedCount === 1 ? "fil" : "filer"} lagt til.`,
        );
      }

      setValidationError(errors.length > 0 ? errors.join(" ") : null);
    },
    [disabled, effectiveLimit, maxFiles, onChange],
  );

  // Ctrl/⌘+V clipboard image paste — preserves plain text pasting in text fields 100%
  useEffect(() => {
    if (disabled || !listenDocumentPaste) return;

    const handlePaste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;

      const pastedFiles: File[] = [];
      if (data.files && data.files.length > 0) {
        for (let i = 0; i < data.files.length; i++) {
          const f = data.files[i];
          if (f) pastedFiles.push(f);
        }
      } else if (data.items && data.items.length > 0) {
        for (let i = 0; i < data.items.length; i++) {
          const item = data.items[i];
          if (item && item.kind === "file") {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }

      if (pastedFiles.length === 0) return;

      // Keep normal text pasting (including Excel/rich text carrying a bitmap preview) untouched in editable fields.
      const hasPlainText = Array.from(data.types ?? []).includes("text/plain");
      if (hasPlainText && isEditablePasteTarget(event.target)) {
        return;
      }

      event.preventDefault();
      const normalized = pastedFiles.map(normalizePastedFile);
      addCandidateFiles(normalized, "utklippstavle");
    };

    document.addEventListener("paste", handlePaste);
    return () => {
      document.removeEventListener("paste", handlePaste);
    };
  }, [disabled, listenDocumentPaste, addCandidateFiles]);

  const handleRemove = (index: number) => {
    const removed = files[index];
    const next = files.filter((_, i) => i !== index);
    onChange(next);
    setValidationError(null);
    if (removed) {
      setStatusMessage(`Fjernet ${removed.name}.`);
    }
  };

  const handleTakeScreenshot = async () => {
    if (disabled || screenCapture.capturing) return;
    if (files.length >= effectiveLimit) {
      setValidationError(`Du har allerede nådd grensen på ${effectiveLimit} filer.`);
      return;
    }
    setValidationError(null);
    screenCapture.clearError();
    const file = await screenCapture.capture(capturePath);
    if (file) {
      addCandidateFiles([file], "skjermbilde");
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      addCandidateFiles(dropped, "dra-og-slipp");
    }
  };

  const combinedError = validationError ?? screenCapture.error;
  const atQuota = files.length >= effectiveLimit;

  return (
    <div className={cn("flex flex-col gap-3 min-w-0", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label-caps text-ink-2">Vedlegg</span>
        <span className="mono text-[12px] text-ink-3 tabular-nums">
          {files.length} / {effectiveLimit} per opplasting · maks 10 MB per fil
          {existingCount > 0 ? ` · ${existingCount + files.length} / ${MAX_ATTACHMENTS_PER_WISH} totalt` : ""}
        </span>
      </div>

      {/* Drag-and-drop surface + 4 input methods */}
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-drop-active={isDragging ? "true" : "false"}
        className={cn(
          "rounded-[10px] border p-4 flex flex-col gap-3 min-w-0",
          disabled && "opacity-60 pointer-events-none",
        )}
        style={{
          borderColor: isDragging ? "var(--primary)" : "var(--border)",
          borderStyle: isDragging ? "solid" : "dashed",
          background: isDragging ? "var(--primary-soft)" : "var(--surface)",
        }}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          {screenCapture.supported && (
            <button
              type="button"
              disabled={disabled || screenCapture.capturing || atQuota}
              onClick={handleTakeScreenshot}
              className="inline-flex items-center gap-2 px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>{screenCapture.capturing ? "Tar skjermbilde…" : "Ta skjermbilde"}</span>
            </button>
          )}

          <FileInput
            label="Velg filer"
            accept={ATTACHMENT_ACCEPT_ATTR}
            multiple
            disabled={disabled || atQuota}
            emptyText="Ingen nye filer valgt"
            onFilesChange={(picked) => addCandidateFiles(picked, "filvelger")}
          />
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-ink-2 leading-relaxed">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Upload className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Slipp filer her</span>
          </span>
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <ClipboardPaste className="w-3.5 h-3.5 text-ink-3 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Lim inn skjermbilde med Ctrl/⌘+V (tekstliming i skrivefelt forblir uendret)</span>
          </span>
        </div>

        <p className="mono text-[12px] text-ink-3 leading-relaxed">
          Tillatte typer: PNG, JPEG, WebP, PDF, DOCX, XLSX, PPTX, CSV og TXT. HTML, SVG, kjørbare filer og eldre .doc/.xls avvises.
        </p>
      </div>

      {/* Live status & validation feedback */}
      <div className="sr-only" aria-live="polite" role="status">
        {statusMessage}
      </div>

      {combinedError && (
        <div
          role="alert"
          className="px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed break-words"
          style={{ borderLeftColor: "var(--err)", borderLeftWidth: "2px" }}
        >
          {combinedError}
        </div>
      )}

      {/* Selected attachments list */}
      {files.length > 0 && (
        <ul className="flex flex-col gap-2 list-none p-0 m-0" aria-label="Valgte vedlegg">
          {files.map((file, idx) => {
            const sig = fileSignature(file);
            const img = isImageFile(file);
            const thumbUrl = previews[sig];
            const sizeLabel = formatFileSize(file.size);

            return (
              <li
                key={sig}
                className="flex flex-wrap items-center justify-between gap-3 p-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] min-w-0"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  {img ? (
                    <>
                      <div className="w-14 h-10 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] overflow-hidden shrink-0 flex items-center justify-center">
                        {thumbUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={thumbUrl}
                            alt={`Forhåndsvisning av ${file.name}`}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span className="mono text-[12px] text-ink-3">IMG</span>
                        )}
                      </div>
                      <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                        <span className="text-[13px] font-medium text-ink-1 break-words">
                          {file.name}
                        </span>
                        <span className="mono text-[12px] text-ink-3 tabular-nums">
                          Bilde · {sizeLabel}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="min-w-0 flex-1">
                      <DocumentLink
                        label={file.name}
                        fileType={documentTagForFile(file)}
                        meta={sizeLabel}
                        variant="chip"
                        unavailable
                      />
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => handleRemove(idx)}
                  aria-label={`Fjern ${file.name}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>Fjern</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export default WishAttachmentsField;
