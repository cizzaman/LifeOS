"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { AlertTriangle, Lock, Send } from "lucide-react";
import { SearchableSelect, type SelectOption } from "@/components/controls";
import { Marker, Panel, type Dim } from "@/components/ui/chrome";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import { cn } from "@/lib/utils";
import {
  WishAttachmentsField,
  fileToBase64Attachment,
} from "./WishAttachmentsField";

/* ── Shared Change Wishes Client Types & Constants ── */

export type WishKind = "feil" | "forbedring" | "ny_funksjon" | "dokumentasjon";
export type WishImportance = "kritisk" | "viktig" | "normal" | "lav";
export type WishStatus = "new" | "needs_answer" | "in_progress" | "done" | "declined";
export type WishPurpose = "general" | "documentation";
export type CodeAgentMode = "direct" | "approval";
export type DeliveryMode = "main" | "pull_request";

export const MAX_TITLE_LENGTH = 150;
export const MAX_DESCRIPTION_LENGTH = 10_000;
export const MAX_LINK_LENGTH = 500;

export const WISH_KINDS: readonly WishKind[] = [
  "feil",
  "forbedring",
  "ny_funksjon",
  "dokumentasjon",
] as const;

export const WISH_IMPORTANCES: readonly WishImportance[] = [
  "kritisk",
  "viktig",
  "normal",
  "lav",
] as const;

export const WISH_STATUSES: readonly WishStatus[] = [
  "new",
  "needs_answer",
  "in_progress",
  "done",
  "declined",
] as const;

export const KIND_LABELS: Record<WishKind, string> = {
  feil: "Feil",
  forbedring: "Forbedring",
  ny_funksjon: "Ny funksjon",
  dokumentasjon: "Dokumentasjon",
};

export const IMPORTANCE_LABELS: Record<WishImportance, string> = {
  kritisk: "Kritisk",
  viktig: "Viktig",
  normal: "Normal",
  lav: "Lav",
};

export const STATUS_LABELS: Record<WishStatus, string> = {
  new: "Ny",
  needs_answer: "Trenger svar",
  in_progress: "Under arbeid",
  done: "Ferdig",
  declined: "Avslått",
};

export const IMPORTANCE_DIM: Record<WishImportance, Dim> = {
  kritisk: "err",
  viktig: "warn",
  normal: "blue",
  lav: "neutral",
};

export const STATUS_DIM: Record<WishStatus, Dim> = {
  new: "blue",
  needs_answer: "warn",
  in_progress: "rhythms",
  done: "ok",
  declined: "neutral",
};

export interface WishPlace {
  key: string;
  label: string;
  href: string | null;
  groupId: string;
  groupLabel: string;
  module?: string;
  hidden?: boolean;
  keywords?: readonly string[];
}

export interface WishPlaceGroup {
  id: string;
  label: string;
  places: WishPlace[];
}

export interface WishAttachmentMeta {
  id: number;
  wishId: number;
  filename: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  createdAt: string;
}

export interface WishEventRecord {
  id: number;
  wishId: number;
  eventType: string;
  actor: string;
  fromStatus: string | null;
  toStatus: string | null;
  createdAt: string;
}

export interface DecryptedWish {
  id: number;
  publicId: string;
  kind: WishKind;
  importance: WishImportance;
  placeKey: string;
  link: string;
  title: string;
  description: string;
  status: WishStatus;
  purpose: WishPurpose;
  reporter: string;
  agentApproved: boolean;
  agentClaimedBy: string | null;
  agentClaimedAt: string | null;
  agentDeliveryRef: string | null;
  agentNote: string | null;
  ownerNote: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  attachments: WishAttachmentMeta[];
  events?: WishEventRecord[];
}

export interface WishQueueStatus {
  enabled: boolean;
  mode: CodeAgentMode;
  deliveryMode: DeliveryMode;
  readyCount: number;
  readyIds: string[];
  waitingApprovalCount: number;
  inProgressCount: number;
  pullRequestCount: number;
  stoppedCount: number;
  activeClaims: Array<{
    id: number;
    publicId: string;
    claimedBy: string | null;
    claimedAt: string | null;
    deliveryRef: string | null;
  }>;
}

export interface WishSettings {
  codeAgentEnabled: boolean;
  codeAgentMode: CodeAgentMode;
  deliveryMode: DeliveryMode;
}

export interface WishAccessRecord {
  actor: string;
  canReport: boolean;
  allowedPlaces: string[] | null;
  updatedAt: string;
}

export interface WishFacetOption {
  value: string;
  label: string;
  count: number;
  group?: string;
}

export interface WishFacets {
  tema: WishFacetOption[];
  meldt: WishFacetOption[];
  type: WishFacetOption[];
  viktighet: WishFacetOption[];
  status: WishFacetOption[];
  periode: WishFacetOption[];
}

export interface WishListResponse {
  items: DecryptedWish[];
  total: number;
  totalUnfiltered: number;
  filter: {
    tema: string;
    meldt: string;
    sok: string;
    lenke: string;
    type: string;
    viktighet: string;
    status: string;
    periode: string;
  };
  facets: WishFacets;
  actor: { id: string; isManager: boolean };
  readOnly: boolean;
}

export interface ClientLinkMismatch {
  mismatch: boolean;
  expectedPrefix?: string;
  selectedPlace?: WishPlace | null;
  linkPlace?: WishPlace | null;
}

/* ── Pure Client Validation & Smart `?fra=` Helpers ── */

const UNSAFE_SINGLE_LINE_RE =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function isValidWishKind(raw: string | null | undefined): raw is WishKind {
  if (!raw) return false;
  return (WISH_KINDS as readonly string[]).includes(raw.trim().toLowerCase());
}

export function sanitizePrefillTitle(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(UNSAFE_SINGLE_LINE_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

/**
 * Validates that a link string is a strict local Pulse route path starting with `/`.
 * Rejects external hosts, schemes (`http:`, `https:`, `javascript:`), protocol-relative
 * `//...`, backslashes, and control characters.
 */
export function validateClientLocalLink(raw: string): {
  valid: boolean;
  sanitized: string;
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, sanitized: "", error: "Lenke er påkrevd (f.eks. /telos)." };
  }
  if (trimmed.length > MAX_LINK_LENGTH) {
    return {
      valid: false,
      sanitized: "",
      error: `Lenken kan være maks ${MAX_LINK_LENGTH} tegn.`,
    };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) {
    return {
      valid: false,
      sanitized: "",
      error: "Eksterne nettadresser tillates ikke. Oppgi en lokal sti som starter med / (f.eks. /telos).",
    };
  }
  const checked = safeLocalUrl(trimmed, "");
  if (!checked) {
    return {
      valid: false,
      sanitized: "",
      error: "Lenken må være en gyldig lokal sti som starter med / uten kontrolltegn eller omvendt skråstrek.",
    };
  }
  return { valid: true, sanitized: checked, error: null };
}

function normalizePathOnly(raw: string): string | null {
  const checked = safeLocalUrl(raw, "");
  if (!checked) return null;
  const pathPart = checked.split(/[?#]/, 1)[0] ?? "/";
  if (pathPart === "/") return "/";
  return pathPart.replace(/\/+$/, "") || "/";
}

export function longestPrefixPlaceClient(
  rawPath: string,
  places: readonly WishPlace[],
): WishPlace | null {
  const normPath = normalizePathOnly(rawPath);
  if (!normPath) return null;

  let best: WishPlace | null = null;
  let bestLen = -1;

  for (const place of places) {
    if (!place.href) continue;
    const href = place.href === "/" ? "/" : place.href.replace(/\/+$/, "");
    const matches =
      href === "/"
        ? normPath.startsWith("/")
        : normPath === href || normPath.startsWith(`${href}/`);
    if (matches && href.length > bestLen) {
      best = place;
      bestLen = href.length;
    }
  }
  return best;
}

export function detectClientLinkMismatch(
  placeKey: string,
  linkRaw: string,
  places: readonly WishPlace[],
): ClientLinkMismatch {
  if (!placeKey || !linkRaw.trim()) return { mismatch: false };
  const selectedPlace = places.find((p) => p.key === placeKey) ?? null;
  if (!selectedPlace || !selectedPlace.href) {
    return { mismatch: false, selectedPlace };
  }

  const normLink = normalizePathOnly(linkRaw);
  if (!normLink) {
    return { mismatch: false, selectedPlace, linkPlace: null };
  }

  const expected = selectedPlace.href === "/" ? "/" : selectedPlace.href.replace(/\/+$/, "");
  const linkPlace = longestPrefixPlaceClient(normLink, places);

  if (expected === "/") {
    return normLink !== "/"
      ? { mismatch: true, expectedPrefix: "/", selectedPlace, linkPlace }
      : { mismatch: false, selectedPlace, linkPlace };
  }

  const matchesPrefix = normLink === expected || normLink.startsWith(`${expected}/`);
  if (!matchesPrefix) {
    return { mismatch: true, expectedPrefix: expected, selectedPlace, linkPlace };
  }
  return { mismatch: false, selectedPlace, linkPlace };
}

export function formatWishDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleDateString("nb-NO", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function formatWishDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("nb-NO", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ── WishForm Component ── */

export interface WishFormProps {
  /** Places loaded from `GET /api/wishes/places` (component fetches fallback if empty). */
  places?: readonly WishPlace[];
  /** Raw `?fra=` param from URL for smart prefill and auto-clear/restore. */
  initialFra?: string | null;
  /** Raw `?type=` param from URL. */
  initialType?: string | null;
  /** Raw `?title=` param from URL. */
  initialTitle?: string | null;
  onCreated?: (wish: DecryptedWish) => void;
  onCancel?: () => void;
  /** Pause document-level Ctrl/⌘+V listener when another attachment surface (e.g. detail drawer) is open. */
  pauseDocumentPaste?: boolean;
  className?: string;
}

export function WishForm({
  places: providedPlaces,
  initialFra = null,
  initialType = null,
  initialTitle = null,
  onCreated,
  onCancel,
  pauseDocumentPaste = false,
  className,
}: WishFormProps) {
  const { observerMode, readOnly, isLocked } = useObserverMode();

  const [fetchedPlaces, setFetchedPlaces] = useState<WishPlace[]>([]);
  const [placesLoaded, setPlacesLoaded] = useState(Boolean(providedPlaces && providedPlaces.length > 0));

  const places = useMemo(
    () => (providedPlaces && providedPlaces.length > 0 ? providedPlaces : fetchedPlaces),
    [providedPlaces, fetchedPlaces],
  );

  // Sanitize incoming ?fra= once
  const sanitizedFra = useMemo(() => {
    if (!initialFra) return "";
    return safeLocalUrl(initialFra, "");
  }, [initialFra]);

  const [kind, setKind] = useState<WishKind>(() =>
    isValidWishKind(initialType) ? (initialType.trim().toLowerCase() as WishKind) : "forbedring",
  );
  const [importance, setImportance] = useState<WishImportance>("normal");
  const [placeKey, setPlaceKey] = useState<string>("");
  const [link, setLink] = useState<string>(sanitizedFra);
  const [title, setTitle] = useState<string>(() => sanitizePrefillTitle(initialTitle));
  const [description, setDescription] = useState<string>("");
  const [attachments, setAttachments] = useState<File[]>([]);

  const [linkTouched, setLinkTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

  // Track the original smart `?fra=` match so changing Gjelder auto-clears Link and switching back restores it.
  const fraOriginRef = useRef<{ placeKey: string; link: string } | null>(null);
  const fraInitializedRef = useRef(false);

  // Fallback load `/api/wishes/places` if parent did not supply them
  useEffect(() => {
    if (providedPlaces && providedPlaces.length > 0) {
      setPlacesLoaded(true);
      return;
    }
    if (isLocked) return;

    let cancelled = false;
    const qs = sanitizedFra ? `?fra=${encodeURIComponent(sanitizedFra)}` : "";
    fetch(`/api/wishes/places${qs}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { places?: WishPlace[] } | null) => {
        if (cancelled) return;
        if (data && Array.isArray(data.places)) {
          setFetchedPlaces(data.places);
        }
        setPlacesLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setPlacesLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [providedPlaces, sanitizedFra, isLocked]);

  // Apply smart `?fra=` longestPrefixMatch once places are ready
  useEffect(() => {
    if (fraInitializedRef.current || places.length === 0) return;
    fraInitializedRef.current = true;

    if (sanitizedFra) {
      const matched = longestPrefixPlaceClient(sanitizedFra, places);
      if (matched) {
        setPlaceKey(matched.key);
        setLink(sanitizedFra);
        fraOriginRef.current = { placeKey: matched.key, link: sanitizedFra };
        return;
      }
    }

    // Default to first available place ("former" if present) when no `?fra=` match
    const defaultPlace = places.find((p) => p.key === "former") ?? places[0];
    if (defaultPlace && !placeKey) {
      setPlaceKey(defaultPlace.key);
    }
  }, [places, sanitizedFra, placeKey]);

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

  const selectedPlace = useMemo(
    () => places.find((p) => p.key === placeKey) ?? null,
    [places, placeKey],
  );

  // Smart Gjelder change handler: auto-clears prefilled ?fra= link when switching away,
  // and restores it when switching back!
  const handlePlaceChange = (nextKey: string) => {
    const prevKey = placeKey;
    setPlaceKey(nextKey);

    const origin = fraOriginRef.current;
    if (!origin) return;

    if (prevKey === origin.placeKey && nextKey !== origin.placeKey) {
      if (link.trim() === origin.link) {
        setLink("");
        setLinkTouched(false);
      }
    } else if (nextKey === origin.placeKey) {
      if (link.trim() === "") {
        setLink(origin.link);
      }
    }
  };

  const linkValidation = useMemo(() => validateClientLocalLink(link), [link]);

  // Show external URL error immediately as user types; show empty-required error after touch/submit
  const liveLinkError = useMemo(() => {
    const trimmed = link.trim();
    if (!trimmed) {
      return linkTouched ? linkValidation.error : null;
    }
    return linkValidation.valid ? null : linkValidation.error;
  }, [link, linkTouched, linkValidation]);

  const linkMismatch = useMemo(
    () =>
      linkValidation.valid
        ? detectClientLinkMismatch(placeKey, linkValidation.sanitized, places)
        : { mismatch: false },
    [placeKey, linkValidation, places],
  );

  if (isLocked) {
    return (
      <Panel dim="warn" className={className}>
        <div className="flex items-start gap-3">
          <Lock className="w-4 h-4 text-ink-2 shrink-0 mt-0.5" strokeWidth={1.5} aria-hidden="true" />
          <div className="flex flex-col gap-1 min-w-0">
            <h2 className="panel-title text-ink-1">
              {observerMode ? "Skjult i Observer-modus" : "Skriving er sperret i lesemodus"}
            </h2>
            <p className="text-[14px] text-ink-2 leading-relaxed">
              Oppretting av endringsønsker og opplasting av vedlegg er deaktivert mens{" "}
              {observerMode ? "Observer-modus" : "serverhåndhevet lesemodus"} er aktiv.
            </p>
          </div>
        </div>
      </Panel>
    );
  }

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setLinkTouched(true);
    setSubmitError(null);
    setSubmitSuccess(null);

    if (!placeKey) {
      setSubmitError("Velg hvilken side ønsket gjelder.");
      return;
    }
    if (!linkValidation.valid) {
      setSubmitError(linkValidation.error ?? "Oppgi en gyldig lokal lenke.");
      return;
    }
    const cleanTitle = title.trim();
    if (!cleanTitle || cleanTitle.length > MAX_TITLE_LENGTH) {
      setSubmitError(`Tittel må være mellom 1 og ${MAX_TITLE_LENGTH} tegn.`);
      return;
    }
    const cleanDesc = description.trim();
    if (!cleanDesc || cleanDesc.length > MAX_DESCRIPTION_LENGTH) {
      setSubmitError(`Beskrivelse må være mellom 1 og ${MAX_DESCRIPTION_LENGTH} tegn.`);
      return;
    }

    setSubmitting(true);
    try {
      const encodedAttachments = await Promise.all(
        attachments.map((file) => fileToBase64Attachment(file)),
      );

      const res = await fetch("/api/wishes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind,
          importance,
          placeKey,
          link: linkValidation.sanitized,
          title: cleanTitle,
          description: cleanDesc,
          attachments: encodedAttachments,
        }),
      });

      const data = (await res.json().catch(() => null)) as {
        wish?: DecryptedWish;
        message?: string;
      } | null;

      if (!res.ok || !data?.wish) {
        setSubmitError(data?.message ?? `Kunne ikke lagre ønsket (HTTP ${res.status}).`);
        return;
      }

      setSubmitSuccess(`Endringsønske ${data.wish.publicId} er registrert.`);
      setTitle("");
      setDescription("");
      setAttachments([]);
      setLinkTouched(false);
      onCreated?.(data.wish);
    } catch {
      setSubmitError("Nettverksfeil ved innsending av endringsønske. Prøv igjen.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Panel className={className}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-5 min-w-0" noValidate>
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line-1">
          <div className="flex flex-col gap-0.5 min-w-0">
            <h2 className="panel-title text-ink-1">Nytt endringsønske</h2>
            <p className="text-[13px] text-ink-2">
              Tittel, beskrivelse, lenke og vedlegg krypteres med AES-256-GCM før lagring på disk.
            </p>
          </div>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
            >
              Lukk skjema
            </button>
          )}
        </div>

        {/* Row 1: Type & Viktighet */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <fieldset className="flex flex-col gap-2 min-w-0 border-0 p-0 m-0">
            <legend className="label-caps text-ink-2 mb-1">Type</legend>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Type ønske">
              {WISH_KINDS.map((k) => {
                const active = kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={submitting}
                    onClick={() => setKind(k)}
                    className={cn(
                      "px-3 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      active
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--border-strong)] hover:text-ink-1",
                    )}
                  >
                    {KIND_LABELS[k]}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="flex flex-col gap-2 min-w-0 border-0 p-0 m-0">
            <legend className="label-caps text-ink-2 mb-1">Viktighet</legend>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Viktighet">
              {WISH_IMPORTANCES.map((imp) => {
                const active = importance === imp;
                return (
                  <button
                    key={imp}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={submitting}
                    onClick={() => setImportance(imp)}
                    className={cn(
                      "inline-flex items-center gap-2 px-3 py-2 min-h-[40px] rounded-[10px] border mono text-[12px] uppercase tracking-[0.06em] cursor-pointer",
                      active
                        ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                        : "border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--border-strong)] hover:text-ink-1",
                    )}
                  >
                    <Marker dim={IMPORTANCE_DIM[imp]} filled={active} />
                    <span>{IMPORTANCE_LABELS[imp]}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>

        {/* Row 2: Gjelder & Lenke */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-start">
          <div className="flex flex-col gap-1.5 min-w-0">
            <SearchableSelect
              id="wish-form-place"
              label="Gjelder"
              options={placeOptions}
              value={placeKey || null}
              onChange={handlePlaceChange}
              placeholder={placesLoaded ? "Velg side eller område" : "Laster sider…"}
              searchPlaceholder="Søk etter side…"
              emptyText="Ingen sider matcher søket"
              disabled={submitting || !placesLoaded}
            />
            {fraOriginRef.current && placeKey !== fraOriginRef.current.placeKey && (
              <span className="text-[12px] text-ink-3 leading-relaxed">
                Opprinnelig side fra lenken ({fraOriginRef.current.link}) er tømt ved sidebytte. Bytter du tilbake gjenopprettes den automatisk.
              </span>
            )}
          </div>

          <div className="flex flex-col gap-1.5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="wish-form-link" className="label-caps text-ink-2">
                Lenke (påkrevd lokal sti)
              </label>
              {!link.trim() && selectedPlace?.href && (
                <button
                  type="button"
                  onClick={() => setLink(selectedPlace.href!)}
                  className="mono text-[12px] text-ink-2 underline underline-offset-4 hover:text-ink-1 cursor-pointer"
                >
                  Bruk {selectedPlace.href}
                </button>
              )}
            </div>
            <input
              id="wish-form-link"
              name="link"
              type="text"
              required
              disabled={submitting}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              onBlur={() => setLinkTouched(true)}
              placeholder="/telos eller /work?tab=live"
              aria-invalid={Boolean(liveLinkError)}
              className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
            />
            {liveLinkError && (
              <p role="alert" className="text-[13px] text-ink-1 leading-relaxed" style={{ color: "var(--err)" }}>
                {liveLinkError}
              </p>
            )}
          </div>
        </div>

        {/* Live non-blocking link mismatch warning */}
        {linkMismatch.mismatch && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] min-w-0"
            style={{ borderLeftColor: "var(--warn)", borderLeftWidth: "2px" }}
          >
            <div className="flex items-start gap-2.5 min-w-0 flex-1">
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: "var(--warn)" }}
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <div className="flex flex-col gap-0.5 min-w-0 text-[13px] text-ink-1 leading-relaxed">
                <span className="font-medium">
                  Lenken peker til en annen side enn valgt felt under Gjelder
                </span>
                <span className="text-ink-2">
                  Valgt felt forventer stien <code className="mono">{linkMismatch.expectedPrefix}</code>
                  {linkMismatch.linkPlace
                    ? `, mens lenken ser ut til å høre til ${linkMismatch.linkPlace.label} (${linkMismatch.linkPlace.href}).`
                    : "."}{" "}
                  Du kan likevel sende inn ønsket hvis lenken er riktig.
                </span>
              </div>
            </div>
            {linkMismatch.linkPlace && (
              <button
                type="button"
                onClick={() => setPlaceKey(linkMismatch.linkPlace!.key)}
                className="px-3 py-1.5 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer shrink-0"
              >
                Bytt til {linkMismatch.linkPlace.label}
              </button>
            )}
          </div>
        )}

        {/* Title */}
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="wish-form-title" className="label-caps text-ink-2">
              Tittel
            </label>
            <span className="mono text-[12px] text-ink-3 tabular-nums">
              {title.length} / {MAX_TITLE_LENGTH}
            </span>
          </div>
          <input
            id="wish-form-title"
            name="title"
            type="text"
            required
            maxLength={MAX_TITLE_LENGTH}
            disabled={submitting}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Kort og konkret oppsummering av ønsket eller feilen"
            className="w-full min-h-[40px] px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none"
          />
        </div>

        {/* Description */}
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="wish-form-description" className="label-caps text-ink-2">
              Beskrivelse
            </label>
            <span className="mono text-[12px] text-ink-3 tabular-nums">
              {description.length.toLocaleString("nb-NO")} / {MAX_DESCRIPTION_LENGTH.toLocaleString("nb-NO")}
            </span>
          </div>
          <textarea
            id="wish-form-description"
            name="description"
            required
            rows={5}
            maxLength={MAX_DESCRIPTION_LENGTH}
            disabled={submitting}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Hva skjer i dag, hva ønsker du i stedet, og hvordan kan vi teste at det virker?"
            className="w-full px-3 py-2.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] leading-relaxed text-ink-1 placeholder:text-ink-3 focus:border-[color:var(--primary)] focus:outline-none resize-y"
          />
        </div>

        {/* Attachments */}
        <WishAttachmentsField
          files={attachments}
          onChange={setAttachments}
          capturePath={linkValidation.valid ? linkValidation.sanitized : null}
          disabled={submitting || readOnly || observerMode}
          listenDocumentPaste={!pauseDocumentPaste}
        />

        {/* Submit feedback */}
        {submitError && (
          <div
            role="alert"
            className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed break-words"
            style={{ borderLeftColor: "var(--err)", borderLeftWidth: "2px" }}
          >
            {submitError}
          </div>
        )}
        {submitSuccess && (
          <div
            role="status"
            aria-live="polite"
            className="px-4 py-3 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 leading-relaxed"
            style={{ borderLeftColor: "var(--ok)", borderLeftWidth: "2px" }}
          >
            {submitSuccess}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-line-1">
          {onCancel && (
            <button
              type="button"
              disabled={submitting}
              onClick={onCancel}
              className="px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1 cursor-pointer"
            >
              Avbryt
            </button>
          )}
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 px-4 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.08em] hover:bg-[color:var(--primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <Send className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>{submitting ? "Lagrer…" : "Send inn ønske"}</span>
          </button>
        </div>
      </form>
    </Panel>
  );
}

export default WishForm;
