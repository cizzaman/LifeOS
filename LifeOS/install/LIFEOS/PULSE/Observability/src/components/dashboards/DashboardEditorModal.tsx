"use client";

/**
 * Atomic Dashboard Card Editor Modal (`F-114`, `F-116`).
 *
 * All structural edits commit through `POST /api/dashboards/:id/operations`
 * (single atomic write path) and include a live "Test datakilde" dry-run
 * preview via `POST /api/dashboards/:id/sources/test` before saving.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FlaskConical, Save, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { ChartGlyph } from "@/components/viz";
import { Marker, Pill } from "@/components/ui/chrome";
import {
  ALLOWED_CARD_KINDS,
  ALLOWED_DASHBOARD_SOURCES,
  CARD_KIND_META,
  DASHBOARD_SOURCE_LABELS,
  type DashboardCardKind,
  type DashboardCardSpec,
  type DashboardDetailRecord,
  type DashboardOperation,
  type DashboardPageSpec,
  type DashboardSourceType,
  type SourceTestResult,
} from "./DashboardCard";

export interface DashboardEditorModalProps {
  open: boolean;
  dashboardId: string;
  pages: DashboardPageSpec[];
  activePageId: string;
  editingCard?: DashboardCardSpec | null;
  onClose: () => void;
  onSaved: (dashboard: DashboardDetailRecord) => void;
}

const SPAN_OPTIONS = [
  { value: 3, label: "3/12 (Kvart)" },
  { value: 4, label: "4/12 (Tredjedel)" },
  { value: 6, label: "6/12 (Halv)" },
  { value: 8, label: "8/12 (To tredjedeler)" },
  { value: 12, label: "12/12 (Full bredde)" },
] as const;

const KIND_GROUPS: Array<{ id: "core" | "figure" | "viz"; label: string }> = [
  { id: "core", label: "Nøkkeltall, tabell & notat" },
  { id: "figure", label: "Datadrevne figurer (7)" },
  { id: "viz", label: "Grafbibliotek (Viz)" },
];

export function DashboardEditorModal({
  open,
  dashboardId,
  pages,
  activePageId,
  editingCard = null,
  onClose,
  onSaved,
}: DashboardEditorModalProps) {
  const [mounted, setMounted] = useState(false);
  const titleId = useId();
  const titleInputRef = useRef<HTMLInputElement>(null);

  const initialPageId = useMemo(() => {
    if (editingCard) {
      const owner = pages.find((p) => p.cards.some((c) => c.id === editingCard.id));
      if (owner) return owner.id;
    }
    return activePageId || pages[0]?.id || "overview";
  }, [editingCard, pages, activePageId]);

  const [title, setTitle] = useState("");
  const [pageId, setPageId] = useState(initialPageId);
  const [kind, setKind] = useState<DashboardCardKind>("stat");
  const [span, setSpan] = useState<number>(6);
  const [sourceType, setSourceType] = useState<DashboardSourceType>("pulse.health");
  const [queryText, setQueryText] = useState("{}");
  const [markdownContent, setMarkdownContent] = useState("");
  const [sensitive, setSensitive] = useState(false);
  const [asDraft, setAsDraft] = useState(false);
  const [summary, setSummary] = useState("");

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SourceTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Sync form state when modal opens or target card changes
  useEffect(() => {
    if (!open) return;
    if (editingCard) {
      setTitle(editingCard.title);
      setPageId(initialPageId);
      setKind(editingCard.kind);
      setSpan(editingCard.span ?? 6);
      setSourceType(editingCard.source.type);
      setQueryText(
        editingCard.source.query ? JSON.stringify(editingCard.source.query, null, 2) : "{}",
      );
      setMarkdownContent(editingCard.source.content ?? "");
      setSensitive(Boolean(editingCard.sensitive));
    } else {
      setTitle("");
      setPageId(initialPageId);
      setKind("stat");
      setSpan(6);
      setSourceType("pulse.health");
      setQueryText("{}");
      setMarkdownContent("## Notat\n\nSkriv egne observasjoner her.");
      setSensitive(false);
    }
    setAsDraft(false);
    setSummary("");
    setTestResult(null);
    setTestError(null);
    setSaveError(null);

    const timer = window.setTimeout(() => {
      titleInputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [open, editingCard, initialPageId]);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose]);

  const buildSourcePayload = ():
    | { ok: true; source: { type: DashboardSourceType; query?: Record<string, unknown>; content?: string } }
    | { ok: false; message: string } => {
    if (sourceType === "markdown.note") {
      return {
        ok: true,
        source: {
          type: "markdown.note",
          content: markdownContent,
        },
      };
    }

    const trimmed = queryText.trim();
    if (!trimmed || trimmed === "{}") {
      return { ok: true, source: { type: sourceType } };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, message: "Spørring (query) må være et gyldig JSON-objekt." };
      }
      return {
        ok: true,
        source: {
          type: sourceType,
          query: parsed as Record<string, unknown>,
        },
      };
    } catch {
      return { ok: false, message: "Ugyldig JSON i spørringsfeltet." };
    }
  };

  const handleTestSource = async () => {
    setTestError(null);
    setTestResult(null);
    const built = buildSourcePayload();
    if (!built.ok) {
      setTestError(built.message);
      return;
    }

    setTesting(true);
    try {
      const res = await fetch(
        `/api/dashboards/${encodeURIComponent(dashboardId)}/sources/test`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: built.source }),
        },
      );
      const json = (await res.json().catch(() => null)) as
        | { test?: SourceTestResult; message?: string }
        | null;
      if (json?.test) {
        setTestResult(json.test);
        if (!json.test.ok && json.test.message) {
          setTestError(json.test.message);
        }
      } else if (!res.ok) {
        setTestError(json?.message ?? `Datakildetest feilet (HTTP ${res.status}).`);
      }
    } catch (err) {
      setTestError(err instanceof Error ? err.message : "Nettverksfeil under datakildetest.");
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveError(null);

    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setSaveError("Korttittel må fylles ut.");
      return;
    }

    const built = buildSourcePayload();
    if (!built.ok) {
      setSaveError(built.message);
      return;
    }

    const operations: DashboardOperation[] = [];
    if (editingCard) {
      operations.push({
        op: "update_card",
        cardId: editingCard.id,
        patch: {
          title: cleanTitle,
          kind,
          span,
          source: built.source,
          sensitive,
        },
      });
      if (pageId !== initialPageId) {
        operations.push({
          op: "move_card",
          cardId: editingCard.id,
          toPageId: pageId,
        });
      }
    } else {
      operations.push({
        op: "add_card",
        pageId,
        card: {
          title: cleanTitle,
          kind,
          span,
          source: built.source,
          sensitive,
        },
      });
    }

    setSaving(true);
    try {
      const res = await fetch(
        `/api/dashboards/${encodeURIComponent(dashboardId)}/operations`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operations,
            asDraft,
            author: "user",
            summary:
              summary.trim() ||
              (editingCard ? `Oppdaterte kort «${cleanTitle}»` : `La til kort «${cleanTitle}»`),
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as
        | { dashboard?: DashboardDetailRecord; message?: string; opIndex?: number }
        | null;
      if (!res.ok || !json?.dashboard) {
        const opHint =
          typeof json?.opIndex === "number" ? ` (operasjon #${json.opIndex + 1})` : "";
        setSaveError(
          (json?.message ?? `Lagring feilet (HTTP ${res.status})`) + opHint,
        );
        return;
      }
      onSaved(json.dashboard);
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Nettverksfeil ved lagring.");
    } finally {
      setSaving(false);
    }
  };

  if (!open || !mounted) return null;

  return createPortal(
    <div
      className="shell-modal-scrim print-hidden"
      onClick={onClose}
      data-dashboard-editor-modal
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="palette-dialog relative w-full max-w-[820px] max-h-[88vh] flex flex-col overflow-hidden"
        style={{ boxShadow: "none" }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-[color:var(--border)] shrink-0">
          <div className="min-w-0">
            <div className="label-caps text-ink-3 mb-1">
              Atomisk dashbord-redigering
            </div>
            <h2 id={titleId} className="panel-title text-ink-1">
              {editingCard ? `Rediger kort: ${editingCard.title}` : "Legg til nytt kort"}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Lukk redigering"
            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] bg-transparent text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        {/* Form body */}
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <div className="flex-1 min-h-0 overflow-y-auto p-5 flex flex-col gap-5 text-[14px]">
            {/* Title, page & span */}
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
              <label className="md:col-span-6 flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Korttittel</span>
                <input
                  ref={titleInputRef}
                  type="text"
                  required
                  maxLength={140}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="F.eks. Åpne endringsønsker"
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                />
              </label>

              <label className="md:col-span-3 flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Side</span>
                <select
                  value={pageId}
                  onChange={(e) => setPageId(e.target.value)}
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  {pages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </label>

              <label className="md:col-span-3 flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Bredde (Grid)</span>
                <select
                  value={span}
                  onChange={(e) => setSpan(Number(e.target.value))}
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                >
                  {SPAN_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Widget kind selector grouped with ChartGlyph */}
            <div className="flex flex-col gap-3">
              <span className="label-caps text-ink-2">Visningstype</span>
              {KIND_GROUPS.map((group) => {
                const kinds = ALLOWED_CARD_KINDS.filter(
                  (k) => CARD_KIND_META[k].group === group.id,
                );
                return (
                  <div key={group.id} className="flex flex-col gap-1.5">
                    <span className="mono text-[12px] text-ink-3">{group.label}</span>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                      {kinds.map((k) => {
                        const meta = CARD_KIND_META[k];
                        const selected = kind === k;
                        return (
                          <button
                            key={k}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setKind(k);
                              if (k === "markdown") {
                                setSourceType("markdown.note");
                              } else if (sourceType === "markdown.note") {
                                setSourceType("pulse.health");
                              }
                            }}
                            className={cn(
                              "flex items-center gap-2 px-2.5 py-2 rounded-[10px] border text-left cursor-pointer min-w-0",
                              selected
                                ? "border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1"
                                : "border-[color:var(--border)] bg-[color:var(--surface)] text-ink-2 hover:border-[color:var(--primary)] hover:text-ink-1",
                            )}
                          >
                            <ChartGlyph kind={meta.glyph} size="sm" />
                            <span className="text-[12px] mono break-words">{meta.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Data source + live test */}
            <div className="flex flex-col gap-3 p-4 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex flex-col gap-1.5 flex-1 min-w-[220px]">
                  <span className="label-caps text-ink-2">Datakilde (kun tillatte Pulse-kilder)</span>
                  <select
                    value={sourceType}
                    onChange={(e) => {
                      const next = e.target.value as DashboardSourceType;
                      setSourceType(next);
                      setTestResult(null);
                      setTestError(null);
                    }}
                    className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[14px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                  >
                    {ALLOWED_DASHBOARD_SOURCES.map((src) => (
                      <option key={src} value={src}>
                        {DASHBOARD_SOURCE_LABELS[src]} ({src})
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  type="button"
                  disabled={testing}
                  onClick={() => void handleTestSource()}
                  className="self-end inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface)] mono text-[12px] uppercase tracking-[0.06em] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer disabled:opacity-50"
                >
                  <FlaskConical className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
                  <span>{testing ? "Tester…" : "Test datakilde"}</span>
                </button>
              </div>

              {sourceType === "markdown.note" ? (
                <label className="flex flex-col gap-1.5">
                  <span className="mono text-[12px] text-ink-3">Markdown-innhold</span>
                  <textarea
                    rows={5}
                    value={markdownContent}
                    onChange={(e) => setMarkdownContent(e.target.value)}
                    className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                    placeholder="## Overskrift&#10;&#10;- Punkt 1"
                  />
                </label>
              ) : (
                <label className="flex flex-col gap-1.5">
                  <span className="mono text-[12px] text-ink-3">
                    Valgfri spørringskonfigurasjon (JSON-objekt)
                  </span>
                  <textarea
                    rows={3}
                    value={queryText}
                    onChange={(e) => setQueryText(e.target.value)}
                    className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                    placeholder='{"limit": 12}'
                  />
                </label>
              )}

              {/* Live source test preview (F-116) */}
              {testError && (
                <div
                  role="alert"
                  className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
                  style={{ borderLeft: "3px solid var(--err)" }}
                >
                  {testError}
                </div>
              )}

              {testResult && (
                <div
                  className="p-3.5 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] flex flex-col gap-2.5"
                  style={{
                    borderLeft: `3px solid ${testResult.ok ? "var(--ok)" : "var(--err)"}`,
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Marker dim={testResult.ok ? "ok" : "err"} />
                      <span className="text-[13px] font-medium text-ink-1">
                        Forhåndsvisning: {testResult.sourceType ?? sourceType}
                      </span>
                      <Pill dim={testResult.available ? "ok" : "warn"}>
                        {testResult.available ? "Tilgjengelig" : "Ingen data ennå"}
                      </Pill>
                    </div>
                    <span className="mono text-[12px] text-ink-3 tabular-nums">
                      {testResult.rowCount} rader · {testResult.durationMs} ms
                    </span>
                  </div>

                  {testResult.metrics && Object.keys(testResult.metrics).length > 0 && (
                    <div className="flex flex-wrap gap-3 mono text-[12px] text-ink-2">
                      {Object.entries(testResult.metrics).map(([k, v]) => (
                        <span key={k}>
                          <span className="text-ink-3">{k}: </span>
                          <span className="text-ink-1">{v === null ? "—" : String(v)}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {testResult.warnings.length > 0 && (
                    <ul className="text-[12px] text-ink-2 list-disc pl-5 space-y-0.5">
                      {testResult.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  )}

                  {testResult.contentPreview !== undefined && (
                    <pre className="p-2.5 rounded-[8px] border border-[color:var(--border)] mono text-[12px] text-ink-2 whitespace-pre-wrap break-words">
                      {testResult.contentPreview || "(tomt innhold)"}
                    </pre>
                  )}

                  {testResult.sample.length > 0 && (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-[12px]">
                        <thead>
                          <tr>
                            {testResult.columns.slice(0, 6).map((col) => (
                              <th
                                key={col}
                                className="text-left mono text-[12px] font-normal text-ink-3 px-2 py-1.5 border-b border-[color:var(--border)]"
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {testResult.sample.slice(0, 5).map((row, rIdx) => (
                            <tr key={rIdx}>
                              {testResult.columns.slice(0, 6).map((col) => (
                                <td
                                  key={col}
                                  className="px-2 py-1.5 border-b border-[color:var(--border)] text-ink-2 break-words"
                                >
                                  {row[col] === null || row[col] === undefined
                                    ? "—"
                                    : String(row[col])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Privacy, draft & summary options */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2.5">
                <label className="inline-flex items-center gap-2.5 cursor-pointer text-[13px] text-ink-1">
                  <input
                    type="checkbox"
                    checked={sensitive}
                    onChange={(e) => setSensitive(e.target.checked)}
                    className="w-4 h-4 accent-[color:var(--primary)]"
                  />
                  <span>Marker som personlig innhold (sløres i Observer-modus)</span>
                </label>

                <label className="inline-flex items-center gap-2.5 cursor-pointer text-[13px] text-ink-1">
                  <input
                    type="checkbox"
                    checked={asDraft}
                    onChange={(e) => setAsDraft(e.target.checked)}
                    className="w-4 h-4 accent-[color:var(--primary)]"
                  />
                  <span>Lagre som upublisert utkast (behold aktiv visning)</span>
                </label>
              </div>

              <label className="flex flex-col gap-1.5">
                <span className="label-caps text-ink-2">Endringsnotat (valgfri)</span>
                <input
                  type="text"
                  maxLength={200}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  placeholder="Kort beskrivelse til versjonshistorikken"
                  className="px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] text-[13px] text-ink-1 focus:outline-none focus:border-[color:var(--primary)]"
                />
              </label>
            </div>

            {saveError && (
              <div
                role="alert"
                className="p-3 rounded-[10px] border border-[color:var(--border)] text-[13px] text-ink-1"
                style={{ borderLeft: "3px solid var(--err)" }}
              >
                {saveError}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="px-5 py-3.5 border-t border-[color:var(--border)] flex flex-wrap items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] bg-transparent mono text-[12px] uppercase tracking-[0.06em] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer"
            >
              Avbryt
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] uppercase tracking-[0.06em] cursor-pointer hover:opacity-90 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>{saving ? "Lagrer…" : asDraft ? "Lagre utkast" : "Lagre endring"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

export default DashboardEditorModal;
