"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  Lock,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { DocumentLink, SearchableSelect, type SelectOption } from "@/components/controls";
import { ConfirmDialog, Marker, Pill, StatusBadge } from "@/components/ui/chrome";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import { cn } from "@/lib/utils";
import {
  MAX_ATTACHMENTS_PER_WISH,
  WishAttachmentsField,
  fileToBase64Attachment,
  formatFileSize,
} from "./WishAttachmentsField";
import {
  IMPORTANCE_DIM,
  IMPORTANCE_LABELS,
  KIND_LABELS,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  STATUS_DIM,
  STATUS_LABELS,
  WISH_IMPORTANCES,
  WISH_KINDS,
  WISH_STATUSES,
  detectClientLinkMismatch,
  formatWishDateTime,
  validateClientLocalLink,
  type DecryptedWish,
  type WishAttachmentMeta,
  type WishImportance,
  type WishKind,
  type WishPlace,
  type WishStatus,
} from "./WishForm";

interface WishBriefResponse {
  wishId: number;
  publicId: string;
  deliveryMode: "main" | "pull_request";
  sourceFiles: string[];
  linkMismatch: { mismatch: boolean };
  markdown: string;
}

export interface WishDetailDrawerProps {
  wish: DecryptedWish | null;
  places: readonly WishPlace[];
  isManager: boolean;
  onClose: () => void;
  onUpdated: (wish: DecryptedWish) => void;
  onDeleted: (wishId: number) => void;
}

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const PDF_MIME = "application/pdf";

const EVENT_LABELS: Record<string, string> = {
  created: "Opprettet",
  updated: "Redigert",
  status_changed: "Status endret",
  agent_approved: "Godkjent for kodeagent",
  agent_approval_revoked: "Godkjenning trukket tilbake",
  agent_claimed: "Plukket av kodeagent",
  agent_reported_done: "Fullført av kodeagent",
  agent_reported_needs_answer: "Agent ba om avklaring",
  agent_reported_pr: "Pull request åpnet",
  agent_stopped: "Agent stoppet",
  attachment_added: "Vedlegg lagt til",
  attachment_deleted: "Vedlegg fjernet",
};

function isSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("https://")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function fileTagForMime(mime: string, filename: string): string {
  const lower = mime.toLowerCase();
  if (lower === PDF_MIME) return "PDF";
  if (IMAGE_MIMES.has(lower)) return "IMG";
  if (lower.includes("spreadsheet") || filename.toLowerCase().endsWith(".xlsx")) return "XLS";
  if (lower.includes("wordprocessing") || filename.toLowerCase().endsWith(".docx")) return "DOCX";
  if (lower.includes("presentation") || filename.toLowerCase().endsWith(".pptx")) return "PPTX";
  if (lower === "text/csv" || filename.toLowerCase().endsWith(".csv")) return "CSV";
  if (lower === "text/plain" || filename.toLowerCase().endsWith(".txt")) return "TXT";
  return "FIL";
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea fallback
    }
  }
  if (typeof document === "undefined") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "true");
  area.style.position = "fixed";
  area.style.top = "-9999px";
  document.body.appendChild(area);
  try {
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export function WishDetailDrawer({
  wish,
  places,
  isManager,
  onClose,
  onUpdated,
  onDeleted,
}: WishDetailDrawerProps) {
  const { isLocked, observerMode } = useObserverMode();
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const [mounted, setMounted] = useState(false);
  const [detail, setDetail] = useState<DecryptedWish | null>(wish);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");

  // Copy-to-agent state
  const [copyingBrief, setCopyingBrief] = useState(false);
  const [copiedBrief, setCopiedBrief] = useState(false);
  const [briefData, setBriefData] = useState<WishBriefResponse | null>(null);

  // Approval state
  const [approvalBusy, setApprovalBusy] = useState(false);

  // Attachment preview, upload & delete state
  const [previewAttId, setPreviewAttId] = useState<number | null>(null);
  const [showAddAttachments, setShowAddAttachments] = useState(false);
  const [newAttachments, setNewAttachments] = useState<File[]>([]);
  const [uploadingAtts, setUploadingAtts] = useState(false);
  const [confirmDeleteAtt, setConfirmDeleteAtt] = useState<WishAttachmentMeta | null>(null);

  // Inline edit state (new / needs_answer)
  const [editing, setEditing] = useState(false);
  const [editKind, setEditKind] = useState<WishKind>("forbedring");
  const [editImportance, setEditImportance] = useState<WishImportance>("normal");
  const [editPlaceKey, setEditPlaceKey] = useState<string>("");
  const [editLink, setEditLink] = useState<string>("");
  const [editTitle, setEditTitle] = useState<string>("");
  const [editDesc, setEditDesc] = useState<string>("");
  const [savingEdit, setSavingEdit] = useState(false);

  // Manager status transition state
  const [statusTarget, setStatusTarget] = useState<WishStatus>("new");
  const [statusNote, setStatusNote] = useState<string>("");
  const [statusOwnerNote, setStatusOwnerNote] = useState<string>("");
  const [statusDeliveryRef, setStatusDeliveryRef] = useState<string>("");
  const [savingStatus, setSavingStatus] = useState(false);

  // Withdraw / delete confirm dialog
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [deletingWish, setDeletingWish] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Reset state whenever a different wish is opened
  useEffect(() => {
    setDetail(wish);
    setActionError(null);
    setLiveAnnouncement("");
    setCopiedBrief(false);
    setBriefData(null);
    setPreviewAttId(null);
    setShowAddAttachments(false);
    setNewAttachments([]);
    setEditing(false);
    setConfirmWithdraw(false);
    setConfirmDeleteAtt(null);

    if (wish) {
      setStatusTarget(wish.status);
      setStatusNote(wish.agentNote ?? "");
      setStatusOwnerNote(wish.ownerNote ?? "");
      setStatusDeliveryRef(wish.agentDeliveryRef ?? "");
    }
  }, [wish?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch full wish details (with events + fresh attachments) from GET /api/wishes/:id
  const refreshDetail = useCallback(
    async (wishId: number) => {
      if (isLocked) return;
      setLoadingDetail(true);
      try {
        const res = await fetch(`/api/wishes/${wishId}`, { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as { wish?: DecryptedWish };
        if (json.wish) {
          setDetail(json.wish);
          setStatusTarget(json.wish.status);
          setStatusNote(json.wish.agentNote ?? "");
          setStatusOwnerNote(json.wish.ownerNote ?? "");
          setStatusDeliveryRef(json.wish.agentDeliveryRef ?? "");
        }
      } catch {
        // fail soft, keep list copy
      } finally {
        setLoadingDetail(false);
      }
    },
    [isLocked],
  );

  useEffect(() => {
    if (wish && !isLocked) {
      void refreshDetail(wish.id);
    }
  }, [wish, isLocked, refreshDetail]);

  // Body scroll lock & Escape handler while drawer is open
  useEffect(() => {
    if (!wish) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = window.setTimeout(() => closeBtnRef.current?.focus(), 20);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !confirmWithdraw && !confirmDeleteAtt) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [wish, onClose, confirmWithdraw, confirmDeleteAtt]);

  const placeOptions = useMemo<SelectOption[]>(
    () =>
      places.map((p) => ({
        value: p.key,
        label: p.label,
        group: p.groupLabel,
        hint: p.href ?? undefined,
        keywords: p.keywords ? [...p.keywords, p.key] : [p.key],
      })),
    [places],
  );

  const activeWish = detail ?? wish;

  const placeObj = useMemo(
    () => (activeWish ? places.find((p) => p.key === activeWish.placeKey) ?? null : null),
    [places, activeWish],
  );

  const viewLinkMismatch = useMemo(
    () =>
      activeWish
        ? detectClientLinkMismatch(activeWish.placeKey, activeWish.link, places)
        : { mismatch: false },
    [activeWish, places],
  );

  const editLinkValidation = useMemo(() => validateClientLocalLink(editLink), [editLink]);
  const editLinkMismatch = useMemo(
    () =>
      editing && editLinkValidation.valid
        ? detectClientLinkMismatch(editPlaceKey, editLinkValidation.sanitized, places)
        : { mismatch: false },
    [editing, editPlaceKey, editLinkValidation, places],
  );

  if (!activeWish || !mounted) return null;

  const safeHref = safeLocalUrl(activeWish.link, "");
  const canEditFields =
    !isLocked && (activeWish.status === "new" || activeWish.status === "needs_answer");
  const canWithdraw = !isLocked && activeWish.status === "new";
  const canManageAttachments =
    !isLocked &&
    (isManager || activeWish.status === "new" || activeWish.status === "needs_answer");
  const canApprove = !isLocked && isManager && activeWish.status === "new";
  const safePrUrl = isSafeHttpsUrl(activeWish.agentDeliveryRef);

  const announce = (msg: string) => {
    setLiveAnnouncement("");
    window.requestAnimationFrame(() => setLiveAnnouncement(msg));
  };

  const handleStartEdit = () => {
    setEditKind(activeWish.kind);
    setEditImportance(activeWish.importance);
    setEditPlaceKey(activeWish.placeKey);
    setEditLink(activeWish.link);
    setEditTitle(activeWish.title);
    setEditDesc(activeWish.description);
    setActionError(null);
    setEditing(true);
  };

  const handleSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editLinkValidation.valid) {
      setActionError(editLinkValidation.error ?? "Ugyldig lokal lenke.");
      return;
    }
    const cleanTitle = editTitle.trim();
    const cleanDesc = editDesc.trim();
    if (!cleanTitle || cleanTitle.length > MAX_TITLE_LENGTH) {
      setActionError(`Tittel må være mellom 1 og ${MAX_TITLE_LENGTH} tegn.`);
      return;
    }
    if (!cleanDesc || cleanDesc.length > MAX_DESCRIPTION_LENGTH) {
      setActionError(`Beskrivelse må være mellom 1 og ${MAX_DESCRIPTION_LENGTH} tegn.`);
      return;
    }

    setSavingEdit(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/wishes/${activeWish.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: editKind,
          importance: editImportance,
          placeKey: editPlaceKey,
          link: editLinkValidation.sanitized,
          title: cleanTitle,
          description: cleanDesc,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        wish?: DecryptedWish;
        message?: string;
      } | null;
      if (!res.ok || !json?.wish) {
        setActionError(json?.message ?? `Kunne ikke lagre endringer (HTTP ${res.status}).`);
        return;
      }
      setDetail(json.wish);
      onUpdated(json.wish);
      setEditing(false);
      announce(`Endringsønske ${json.wish.publicId} er oppdatert.`);
      void refreshDetail(json.wish.id);
    } catch {
      setActionError("Nettverksfeil ved lagring av endringer.");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCopyToAgent = async () => {
    if (isLocked || copyingBrief) return;
    setCopyingBrief(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/wishes/${activeWish.id}/brief`, { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as
        | (WishBriefResponse & { message?: string })
        | null;
      if (!res.ok || !json?.markdown) {
        setActionError(json?.message ?? "Kunne ikke generere agent-brief.");
        return;
      }
      setBriefData(json);
      const ok = await copyTextToClipboard(json.markdown);
      if (ok) {
        setCopiedBrief(true);
        announce(`Agent-brief for ${activeWish.publicId} er kopiert til utklippstavlen.`);
        window.setTimeout(() => setCopiedBrief(false), 3000);
      } else {
        setActionError("Klarte ikke å skrive til utklippstavlen. Du kan kopiere fra forhåndsvisningen under.");
      }
    } catch {
      setActionError("Nettverksfeil ved henting av agent-brief.");
    } finally {
      setCopyingBrief(false);
    }
  };

  const handleToggleApproval = async (revoke: boolean) => {
    if (!canApprove || approvalBusy) return;
    setApprovalBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/wishes/${activeWish.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(revoke ? { revoke: true } : {}),
      });
      const json = (await res.json().catch(() => null)) as {
        wish?: DecryptedWish;
        message?: string;
      } | null;
      if (!res.ok || !json?.wish) {
        setActionError(json?.message ?? "Kunne ikke oppdatere kodeagent-godkjenning.");
        return;
      }
      const merged: DecryptedWish = { ...activeWish, ...json.wish };
      setDetail(merged);
      onUpdated(merged);
      announce(
        revoke
          ? `Kodeagent-godkjenning trukket tilbake for ${activeWish.publicId}.`
          : `${activeWish.publicId} er godkjent for kodeagent.`,
      );
      void refreshDetail(activeWish.id);
    } catch {
      setActionError("Nettverksfeil ved oppdatering av godkjenning.");
    } finally {
      setApprovalBusy(false);
    }
  };

  const handleStatusSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isManager || isLocked || savingStatus) return;
    setSavingStatus(true);
    setActionError(null);
    try {
      const payload: Record<string, unknown> = {
        status: statusTarget,
        note: statusNote.trim(),
        ownerNote: statusOwnerNote.trim(),
      };
      if (statusDeliveryRef.trim()) {
        payload.deliveryRef = statusDeliveryRef.trim();
      }
      const res = await fetch(`/api/wishes/${activeWish.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => null)) as {
        wish?: DecryptedWish;
        message?: string;
      } | null;
      if (!res.ok || !json?.wish) {
        setActionError(json?.message ?? "Kunne ikke oppdatere status.");
        return;
      }
      setDetail(json.wish);
      onUpdated(json.wish);
      announce(`Status på ${json.wish.publicId} satt til ${STATUS_LABELS[json.wish.status]}.`);
      void refreshDetail(json.wish.id);
    } catch {
      setActionError("Nettverksfeil ved statusendring.");
    } finally {
      setSavingStatus(false);
    }
  };

  const handleUploadMoreAttachments = async () => {
    if (!canManageAttachments || newAttachments.length === 0 || uploadingAtts) return;
    setUploadingAtts(true);
    setActionError(null);
    try {
      const encoded = await Promise.all(
        newAttachments.map((file) => fileToBase64Attachment(file)),
      );
      const res = await fetch(`/api/wishes/${activeWish.id}/attachments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attachments: encoded }),
      });
      const json = (await res.json().catch(() => null)) as {
        attachments?: WishAttachmentMeta[];
        message?: string;
      } | null;
      if (!res.ok || !json?.attachments) {
        setActionError(json?.message ?? "Kunne ikke laste opp vedlegg.");
        return;
      }
      const updatedWish: DecryptedWish = {
        ...activeWish,
        attachments: [...activeWish.attachments, ...json.attachments],
      };
      setDetail(updatedWish);
      onUpdated(updatedWish);
      setNewAttachments([]);
      setShowAddAttachments(false);
      announce(`${json.attachments.length} vedlegg lastet opp.`);
      void refreshDetail(activeWish.id);
    } catch {
      setActionError("Nettverksfeil ved opplasting av vedlegg.");
    } finally {
      setUploadingAtts(false);
    }
  };

  const handleConfirmDeleteAttachment = async () => {
    if (!confirmDeleteAtt) return;
    const att = confirmDeleteAtt;
    setConfirmDeleteAtt(null);
    setActionError(null);
    try {
      const res = await fetch(`/api/wishes/${activeWish.id}/attachments/${att.id}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setActionError(json?.message ?? "Kunne ikke slette vedlegg.");
        return;
      }
      if (previewAttId === att.id) setPreviewAttId(null);
      const updatedWish: DecryptedWish = {
        ...activeWish,
        attachments: activeWish.attachments.filter((a) => a.id !== att.id),
      };
      setDetail(updatedWish);
      onUpdated(updatedWish);
      announce(`Vedlegg ${att.filename} fjernet.`);
      void refreshDetail(activeWish.id);
    } catch {
      setActionError("Nettverksfeil ved sletting av vedlegg.");
    }
  };

  const handleConfirmWithdraw = async () => {
    setDeletingWish(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/wishes/${activeWish.id}`, { method: "DELETE" });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setActionError(json?.message ?? "Kunne ikke trekke tilbake ønsket.");
        setConfirmWithdraw(false);
        return;
      }
      setConfirmWithdraw(false);
      onDeleted(activeWish.id);
      onClose();
    } catch {
      setActionError("Nettverksfeil ved tilbaketrekking av ønsket.");
      setConfirmWithdraw(false);
    } finally {
      setDeletingWish(false);
    }
  };

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[115] flex justify-end print-hidden"
        style={{ background: "var(--scrim)" }}
        onClick={onClose}
        data-wish-drawer-backdrop="true"
      >
        <aside
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[700px] h-[100dvh] flex flex-col border-l border-[color:var(--border-strong)] bg-[color:var(--surface)] text-ink-1 overflow-hidden"
          style={{ boxShadow: "none" }}
        >
          {/* Drawer Header */}
          <div className="px-5 py-4 border-b border-[color:var(--border)] flex items-start justify-between gap-4 shrink-0">
            <div className="flex flex-col gap-2 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="mono text-[13px] font-medium text-ink-1">
                  {activeWish.publicId}
                </span>
                <StatusBadge dim={STATUS_DIM[activeWish.status]}>
                  {STATUS_LABELS[activeWish.status]}
                </StatusBadge>
                <Pill dim={IMPORTANCE_DIM[activeWish.importance]} showMarker>
                  {IMPORTANCE_LABELS[activeWish.importance]}
                </Pill>
                <Pill>{KIND_LABELS[activeWish.kind]}</Pill>
                {activeWish.purpose === "documentation" && <Pill dim="blue">Dokumentasjon</Pill>}
                {activeWish.agentApproved && activeWish.status === "new" && (
                  <Pill dim="ok" showMarker>
                    Godkjent for agent
                  </Pill>
                )}
              </div>
              <h2 id={titleId} className="panel-title text-ink-1 break-words">
                {activeWish.title}
              </h2>
            </div>

            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Lukk ønskedetaljer"
              className="inline-flex items-center justify-center w-10 h-10 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" strokeWidth={1.5} />
            </button>
          </div>

          {/* Action bar */}
          <div className="px-5 py-3 border-b border-line-1 flex flex-wrap items-center gap-2 bg-[color:var(--surface-subtle)] shrink-0">
            {!isLocked && (
              <button
                type="button"
                disabled={copyingBrief}
                onClick={handleCopyToAgent}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
              >
                {copiedBrief ? (
                  <Check className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                )}
                <span>
                  {copyingBrief
                    ? "Henter…"
                    : copiedBrief
                      ? "Kopiert til agent"
                      : "Kopier til agent"}
                </span>
              </button>
            )}

            {canApprove && (
              <button
                type="button"
                disabled={approvalBusy}
                onClick={() => handleToggleApproval(activeWish.agentApproved)}
                className={cn(
                  "inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer disabled:opacity-50",
                  activeWish.agentApproved
                    ? "border-[color:var(--border-strong)] bg-transparent text-ink-1 hover:border-[color:var(--warn)]"
                    : "border-[color:var(--border-strong)] bg-[color:var(--surface)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)]",
                )}
              >
                <Bot className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>
                  {approvalBusy
                    ? "Lagrer…"
                    : activeWish.agentApproved
                      ? "Trekk godkjenning"
                      : "Godkjenn for kodeagent"}
                </span>
              </button>
            )}

            {canEditFields && !editing && (
              <button
                type="button"
                onClick={handleStartEdit}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>Rediger</span>
              </button>
            )}

            {canWithdraw && (
              <button
                type="button"
                disabled={deletingWish}
                onClick={() => setConfirmWithdraw(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer ml-auto"
              >
                <Trash2 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                <span>Trekk tilbake</span>
              </button>
            )}
          </div>

          {/* Screen-reader live region + visible confirmation */}
          <div className="sr-only" aria-live="polite" role="status">
            {liveAnnouncement}
          </div>

          {/* Scrollable Body */}
          <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5">
            {liveAnnouncement && (
              <div
                className="px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-1"
                style={{ borderLeftColor: "var(--ok)", borderLeftWidth: "2px" }}
              >
                {liveAnnouncement}
              </div>
            )}

            {actionError && (
              <div
                role="alert"
                className="px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed break-words"
                style={{ borderLeftColor: "var(--err)", borderLeftWidth: "2px" }}
              >
                {actionError}
              </div>
            )}

            {briefData && (
              <details className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] p-3.5">
                <summary className="mono text-[12px] uppercase tracking-[0.06em] text-ink-1 cursor-pointer">
                  Agent-brief ({briefData.sourceFiles.length} sannsynlige kildefiler ·{" "}
                  {briefData.deliveryMode === "pull_request" ? "Pull request" : "main"})
                </summary>
                <div className="mt-3 flex flex-col gap-2">
                  {briefData.sourceFiles.length > 0 && (
                    <ul className="list-disc pl-5 m-0 mono text-[12px] text-ink-2 flex flex-col gap-1">
                      {briefData.sourceFiles.map((sf) => (
                        <li key={sf} className="break-words">
                          {sf}
                        </li>
                      ))}
                    </ul>
                  )}
                  <pre className="p-3 rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                    {briefData.markdown}
                  </pre>
                </div>
              </details>
            )}

            {/* Inline Edit Form */}
            {editing ? (
              <form
                onSubmit={handleSaveEdit}
                className="flex flex-col gap-4 p-4 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)]"
              >
                <div
                  className="px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-1 leading-relaxed"
                  style={{ borderLeftColor: "var(--warn)", borderLeftWidth: "2px" }}
                >
                  Redigering flytter ønsket tilbake til status <strong>Ny</strong> og nullstiller eventuell kodeagent-godkjenning.
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="edit-wish-kind" className="label-caps text-ink-2">
                      Type
                    </label>
                    <select
                      id="edit-wish-kind"
                      value={editKind}
                      onChange={(e) => setEditKind(e.target.value as WishKind)}
                      className="min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                    >
                      {WISH_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {KIND_LABELS[k]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="edit-wish-importance" className="label-caps text-ink-2">
                      Viktighet
                    </label>
                    <select
                      id="edit-wish-importance"
                      value={editImportance}
                      onChange={(e) => setEditImportance(e.target.value as WishImportance)}
                      className="min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                    >
                      {WISH_IMPORTANCES.map((imp) => (
                        <option key={imp} value={imp}>
                          {IMPORTANCE_LABELS[imp]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <SearchableSelect
                  id="edit-wish-place"
                  label="Gjelder"
                  options={placeOptions}
                  value={editPlaceKey}
                  onChange={setEditPlaceKey}
                  disabled={savingEdit}
                />

                <div className="flex flex-col gap-1.5">
                  <label htmlFor="edit-wish-link" className="label-caps text-ink-2">
                    Lenke
                  </label>
                  <input
                    id="edit-wish-link"
                    type="text"
                    value={editLink}
                    onChange={(e) => setEditLink(e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1"
                  />
                  {!editLinkValidation.valid && (
                    <span className="text-[12px]" style={{ color: "var(--err)" }}>
                      {editLinkValidation.error}
                    </span>
                  )}
                  {editLinkMismatch.mismatch && (
                    <span className="text-[12px] text-ink-2">
                      Merknad: Lenken peker til en annen side enn valgt felt under Gjelder ({editLinkMismatch.expectedPrefix}).
                    </span>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex justify-between gap-2">
                    <label htmlFor="edit-wish-title" className="label-caps text-ink-2">
                      Tittel
                    </label>
                    <span className="mono text-[12px] text-ink-3 tabular-nums">
                      {editTitle.length} / {MAX_TITLE_LENGTH}
                    </span>
                  </div>
                  <input
                    id="edit-wish-title"
                    type="text"
                    maxLength={MAX_TITLE_LENGTH}
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex justify-between gap-2">
                    <label htmlFor="edit-wish-desc" className="label-caps text-ink-2">
                      Beskrivelse
                    </label>
                    <span className="mono text-[12px] text-ink-3 tabular-nums">
                      {editDesc.length.toLocaleString("nb-NO")} /{" "}
                      {MAX_DESCRIPTION_LENGTH.toLocaleString("nb-NO")}
                    </span>
                  </div>
                  <textarea
                    id="edit-wish-desc"
                    rows={5}
                    maxLength={MAX_DESCRIPTION_LENGTH}
                    value={editDesc}
                    onChange={(e) => setEditDesc(e.target.value)}
                    className="w-full px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] leading-relaxed text-ink-1 resize-y"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={savingEdit}
                    onClick={() => setEditing(false)}
                    className="px-3.5 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:text-ink-1 cursor-pointer"
                  >
                    Avbryt
                  </button>
                  <button
                    type="submit"
                    disabled={savingEdit}
                    className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
                  >
                    {savingEdit ? "Lagrer…" : "Lagre endringer"}
                  </button>
                </div>
              </form>
            ) : (
              <>
                {/* Metadata grid */}
                <dl className="grid grid-cols-1 md:grid-cols-2 gap-3 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] m-0">
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <dt className="label-caps text-ink-3">Gjelder</dt>
                    <dd className="m-0 text-[13px] text-ink-1 break-words">
                      {placeObj ? placeObj.label : activeWish.placeKey}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <dt className="label-caps text-ink-3">Lenke</dt>
                    <dd className="m-0 mono text-[13px] break-words">
                      {safeHref ? (
                        <Link
                          href={safeHref}
                          className="text-ink-1 underline underline-offset-4 hover:opacity-80"
                          onClick={onClose}
                        >
                          {safeHref}
                        </Link>
                      ) : (
                        <span className="text-ink-2">{activeWish.link}</span>
                      )}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <dt className="label-caps text-ink-3">Meldt av</dt>
                    <dd className="m-0 mono text-[13px] text-ink-1 break-words">
                      {activeWish.reporter}
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5 min-w-0">
                    <dt className="label-caps text-ink-3">Tidspunkt</dt>
                    <dd className="m-0 mono text-[12px] text-ink-2 tabular-nums">
                      Opprettet {formatWishDateTime(activeWish.createdAt)}
                      {activeWish.closedAt ? ` · Lukket ${formatWishDateTime(activeWish.closedAt)}` : ""}
                    </dd>
                  </div>
                </dl>

                {viewLinkMismatch.mismatch && (
                  <div
                    role="status"
                    className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-1 leading-relaxed"
                    style={{ borderLeftColor: "var(--warn)", borderLeftWidth: "2px" }}
                  >
                    <AlertTriangle
                      className="w-4 h-4 shrink-0 mt-0.5"
                      style={{ color: "var(--warn)" }}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    <span>
                      Lenken peker til en annen side enn valgt felt under Gjelder (forventet{" "}
                      <code className="mono">{viewLinkMismatch.expectedPrefix}</code>).
                    </span>
                  </div>
                )}

                {/* Description */}
                <section className="flex flex-col gap-2">
                  <h3 className="label-caps text-ink-3">Beskrivelse</h3>
                  <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] leading-relaxed text-ink-1 whitespace-pre-wrap break-words">
                    {activeWish.description}
                  </div>
                </section>

                {/* Notes & Delivery ref */}
                {(activeWish.agentNote ||
                  activeWish.ownerNote ||
                  activeWish.agentDeliveryRef ||
                  activeWish.agentClaimedBy) && (
                  <section className="flex flex-col gap-3 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)]">
                    <h3 className="label-caps text-ink-3">Status og leveranse</h3>

                    {activeWish.agentClaimedBy && (
                      <div className="mono text-[12px] text-ink-2">
                        Aktivt hos: <span className="text-ink-1">{activeWish.agentClaimedBy}</span>
                        {activeWish.agentClaimedAt
                          ? ` (siden ${formatWishDateTime(activeWish.agentClaimedAt)})`
                          : ""}
                      </div>
                    )}

                    {activeWish.agentNote && (
                      <div className="flex flex-col gap-1">
                        <span className="label-caps text-ink-3">Merknad</span>
                        <p className="m-0 text-[13px] text-ink-1 whitespace-pre-wrap break-words leading-relaxed">
                          {activeWish.agentNote}
                        </p>
                      </div>
                    )}

                    {activeWish.ownerNote && (
                      <div
                        className="flex flex-col gap-1 pl-3"
                        style={{ borderLeft: "2px solid var(--warn)" }}
                      >
                        <span className="label-caps text-ink-3">Teknisk eiernotat (kun eier)</span>
                        <p className="m-0 text-[13px] text-ink-1 whitespace-pre-wrap break-words leading-relaxed">
                          {activeWish.ownerNote}
                        </p>
                      </div>
                    )}

                    {activeWish.agentDeliveryRef && (
                      <div className="flex flex-wrap items-center gap-2 mono text-[12px] text-ink-2">
                        <span>Leveranse:</span>
                        {safePrUrl ? (
                          <a
                            href={safePrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-ink-1 underline underline-offset-4 break-words"
                          >
                            <span>{safePrUrl}</span>
                            <ExternalLink className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                          </a>
                        ) : (
                          <code className="px-2 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface)] text-ink-1">
                            {activeWish.agentDeliveryRef}
                          </code>
                        )}
                      </div>
                    )}
                  </section>
                )}
              </>
            )}

            {/* Attachments section */}
            <section className="flex flex-col gap-3 pt-3 border-t border-line-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="label-caps text-ink-3">
                  Vedlegg ({activeWish.attachments.length} / {MAX_ATTACHMENTS_PER_WISH})
                </h3>
                {canManageAttachments &&
                  activeWish.attachments.length < MAX_ATTACHMENTS_PER_WISH && (
                    <button
                      type="button"
                      onClick={() => setShowAddAttachments((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                      <span>{showAddAttachments ? "Skjul opplasting" : "Legg til vedlegg"}</span>
                    </button>
                  )}
              </div>

              {isLocked ? (
                <div className="flex items-center gap-2.5 p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-[13px] text-ink-2">
                  <Lock className="w-4 h-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                  <span>
                    Vedleggsvisning og nedlasting er blokkert mens{" "}
                    {observerMode ? "Observer-modus" : "lesemodus"} er aktiv.
                  </span>
                </div>
              ) : (
                <>
                  {showAddAttachments && canManageAttachments && (
                    <div className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] flex flex-col gap-3">
                      <WishAttachmentsField
                        files={newAttachments}
                        onChange={setNewAttachments}
                        capturePath={safeHref || null}
                        existingCount={activeWish.attachments.length}
                        disabled={uploadingAtts}
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          disabled={uploadingAtts || newAttachments.length === 0}
                          onClick={handleUploadMoreAttachments}
                          className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] disabled:opacity-50 cursor-pointer"
                        >
                          {uploadingAtts ? "Laster opp…" : "Last opp valgte vedlegg"}
                        </button>
                      </div>
                    </div>
                  )}

                  {activeWish.attachments.length === 0 ? (
                    <p className="m-0 text-[13px] text-ink-3">Ingen vedlegg på dette ønsket.</p>
                  ) : (
                    <ul className="flex flex-col gap-2.5 list-none p-0 m-0">
                      {activeWish.attachments.map((att) => {
                        const attUrl = `/api/wishes/${activeWish.id}/attachments/${att.id}`;
                        const isImg = IMAGE_MIMES.has(att.mime.toLowerCase());
                        const isPdf = att.mime.toLowerCase() === PDF_MIME;
                        const canPreview = isImg || isPdf;
                        const isOpen = previewAttId === att.id;
                        const metaText = [
                          formatFileSize(att.sizeBytes),
                          att.width && att.height ? `${att.width}×${att.height}px` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ");

                        return (
                          <li
                            key={att.id}
                            className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-3 flex flex-col gap-3 min-w-0"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2.5 min-w-0">
                              <div className="min-w-0 flex-1">
                                <DocumentLink
                                  href={attUrl}
                                  label={att.filename}
                                  fileType={fileTagForMime(att.mime, att.filename)}
                                  meta={metaText}
                                  download={canPreview ? undefined : att.filename}
                                  variant="chip"
                                />
                              </div>

                              <div className="flex flex-wrap items-center gap-2 shrink-0">
                                {canPreview && (
                                  <button
                                    type="button"
                                    onClick={() => setPreviewAttId(isOpen ? null : att.id)}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
                                  >
                                    {isOpen ? (
                                      <EyeOff className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                                    ) : (
                                      <Eye className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                                    )}
                                    <span>{isOpen ? "Skjul" : "Forhåndsvis"}</span>
                                  </button>
                                )}

                                <a
                                  href={attUrl}
                                  download={att.filename}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 no-underline"
                                >
                                  <Download className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                                  <span>Last ned</span>
                                </a>

                                {canManageAttachments && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteAtt(att)}
                                    aria-label={`Fjern vedlegg ${att.filename}`}
                                    className="inline-flex items-center justify-center w-10 h-10 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--err)] hover:text-ink-1 cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                  </button>
                                )}
                              </div>
                            </div>

                            {isOpen && isImg && (
                              <div className="rounded-[8px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] p-2 overflow-hidden">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={attUrl}
                                  alt={att.filename}
                                  className="max-w-full max-h-[420px] mx-auto block rounded-[6px] object-contain"
                                />
                              </div>
                            )}

                            {isOpen && isPdf && (
                              <div className="rounded-[8px] border border-[color:var(--border)] overflow-hidden">
                                <iframe
                                  src={attUrl}
                                  title={`Forhåndsvisning av ${att.filename}`}
                                  className="w-full h-[460px] border-0 block bg-[color:var(--surface)]"
                                />
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </section>

            {/* Manager status transition section */}
            {isManager && !isLocked && (
              <section className="flex flex-col gap-3 pt-4 border-t border-line-1">
                <h3 className="label-caps text-ink-3">Behandle ønske (eier)</h3>
                <form
                  onSubmit={handleStatusSubmit}
                  className="p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] flex flex-col gap-3"
                >
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="mgr-wish-status" className="label-caps text-ink-2">
                        Ny status
                      </label>
                      <select
                        id="mgr-wish-status"
                        value={statusTarget}
                        onChange={(e) => setStatusTarget(e.target.value as WishStatus)}
                        className="min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1"
                      >
                        {WISH_STATUSES.map((st) => (
                          <option key={st} value={st}>
                            {STATUS_LABELS[st]}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="mgr-wish-ref" className="label-caps text-ink-2">
                        Commit SHA eller PR-lenke (valgfritt)
                      </label>
                      <input
                        id="mgr-wish-ref"
                        type="text"
                        value={statusDeliveryRef}
                        onChange={(e) => setStatusDeliveryRef(e.target.value)}
                        placeholder="7–40 tegn SHA eller https://…"
                        className="min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3"
                      />
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="mgr-wish-note" className="label-caps text-ink-2">
                      Merknad til melder
                    </label>
                    <textarea
                      id="mgr-wish-note"
                      rows={2}
                      value={statusNote}
                      onChange={(e) => setStatusNote(e.target.value)}
                      placeholder="Kort oppdatering om status, spørsmål eller leveranse"
                      className="w-full px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3 resize-y"
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="mgr-wish-owner-note" className="label-caps text-ink-2">
                      Teknisk eiernotat (kun synlig for eier)
                    </label>
                    <textarea
                      id="mgr-wish-owner-note"
                      rows={2}
                      value={statusOwnerNote}
                      onChange={(e) => setStatusOwnerNote(e.target.value)}
                      placeholder="Valgfritt teknisk notat"
                      className="w-full px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 placeholder:text-ink-3 resize-y"
                    />
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={savingStatus}
                      className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      {savingStatus ? "Oppdaterer…" : "Oppdater status"}
                    </button>
                  </div>
                </form>
              </section>
            )}

            {/* Audit event timeline */}
            <section className="flex flex-col gap-2 pt-4 border-t border-line-1">
              <div className="flex items-center justify-between gap-2">
                <h3 className="label-caps text-ink-3">Hendelseslogg</h3>
                {loadingDetail && (
                  <span className="mono text-[12px] text-ink-3">Oppdaterer…</span>
                )}
              </div>
              {activeWish.events && activeWish.events.length > 0 ? (
                <ol className="flex flex-col gap-2 list-none p-0 m-0">
                  {activeWish.events.map((ev) => (
                    <li
                      key={ev.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[12px]"
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <Marker dim="neutral" />
                        <span className="text-ink-1 font-medium">
                          {EVENT_LABELS[ev.eventType] ?? ev.eventType}
                        </span>
                        {ev.fromStatus && ev.toStatus && ev.fromStatus !== ev.toStatus && (
                          <span className="mono text-ink-2">
                            {STATUS_LABELS[ev.fromStatus as WishStatus] ?? ev.fromStatus} →{" "}
                            {STATUS_LABELS[ev.toStatus as WishStatus] ?? ev.toStatus}
                          </span>
                        )}
                      </span>
                      <span className="mono text-ink-3 tabular-nums">
                        {ev.actor} · {formatWishDateTime(ev.createdAt)}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="m-0 text-[13px] text-ink-3">Ingen hendelser registrert ennå.</p>
              )}
            </section>
          </div>
        </aside>
      </div>

      {/* Confirm withdraw / delete wish */}
      <ConfirmDialog
        open={confirmWithdraw}
        title={`Trekke tilbake ${activeWish.publicId}?`}
        description="Ønsket og alle tilhørende krypterte vedlegg slettes permanent. Dette kan ikke angres."
        confirmLabel={deletingWish ? "Sletter…" : "Trekk tilbake"}
        cancelLabel="Avbryt"
        destructive
        onConfirm={handleConfirmWithdraw}
        onCancel={() => setConfirmWithdraw(false)}
      />

      {/* Confirm delete attachment */}
      <ConfirmDialog
        open={Boolean(confirmDeleteAtt)}
        title="Slette vedlegg?"
        description={
          confirmDeleteAtt
            ? `Vedlegget «${confirmDeleteAtt.filename}» fjernes permanent fra ${activeWish.publicId}.`
            : ""
        }
        confirmLabel="Slett vedlegg"
        cancelLabel="Avbryt"
        destructive
        onConfirm={handleConfirmDeleteAttachment}
        onCancel={() => setConfirmDeleteAtt(null)}
      />
    </>,
    document.body,
  );
}

export default WishDetailDrawer;
