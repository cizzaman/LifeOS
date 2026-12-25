"use client";

import { Suspense, useEffect, useMemo } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, FileDown, Printer } from "lucide-react";
import { ReportIssueLink } from "@/components/controls";
import {
  DAY_SCHEDULE_WINDOWS,
  DocsFigure,
  buildDayScheduleRows,
  type ChapterDriftStatus,
  type DocsPortalPayload,
} from "@/components/docs/DocsFigures";
import { FigureDaySchedule, splitDaySheets } from "@/components/figures";
import { EmptyState, Panel, Pill, StatusBadge, type Dim } from "@/components/ui/chrome";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import {
  THEME_EVENT,
  applyThemeDom,
  getTheme,
  type Theme,
} from "@/lib/theme";

const NB_COLLATOR = new Intl.Collator("nb", { numeric: true, sensitivity: "base" });

function driftBadge(status: ChapterDriftStatus): { label: string; dim: Dim } {
  switch (status) {
    case "fresh":
      return { label: "Stemmer med koden", dim: "ok" };
    case "drifted":
      return { label: "Endret siden stempling", dim: "warn" };
    case "missing_source":
      return { label: "Kilde mangler", dim: "err" };
  }
}

function formatIso(iso: string | null | undefined): string {
  if (!iso) return "Ikke registrert";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("nb-NO", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function ProseInline({ text }: { text: string }) {
  const parts = text.split("`");
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <code
            key={idx}
            className="mono text-[12px] px-1 py-0.5 rounded-[4px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1 break-words"
          >
            {part}
          </code>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

/**
 * Forces canonical `paper-light` high-contrast theme for the lifetime of `/docs/print`
 * and restores the user's prior theme on unmount without persisting to localStorage.
 */
function useForcePaperLightTheme() {
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const d = document.documentElement;
    const prevTheme: Theme = getTheme();
    const prevPrintAttr = d.getAttribute("data-print-theme");

    applyThemeDom("paper-light");
    d.setAttribute("data-print-theme", "keep");
    window.dispatchEvent(new Event(THEME_EVENT));

    return () => {
      applyThemeDom(prevTheme);
      if (prevPrintAttr === null) {
        d.removeAttribute("data-print-theme");
      } else {
        d.setAttribute("data-print-theme", prevPrintAttr);
      }
      window.dispatchEvent(new Event(THEME_EVENT));
    };
  }, []);
}

function DocsPrintInner() {
  useForcePaperLightTheme();
  const { observerMode, isLocked } = useObserverMode();

  const {
    data: portal,
    isLoading,
    error,
    refetch,
  } = useQuery<DocsPortalPayload>({
    queryKey: ["docs-portal-print", observerMode ? "observer" : "normal"],
    queryFn: async () => {
      const res = await fetch("/api/docs/portal", {
        cache: "no-store",
        headers: observerMode ? { "X-Lifeos-Observer": "1" } : undefined,
      });
      if (!res.ok) {
        throw new Error(`Kunne ikke hente utskriftsgrunnlag (HTTP ${res.status}).`);
      }
      return res.json();
    },
    staleTime: 30_000,
  });

  const driftById = useMemo(() => {
    const map = new Map<string, DocsPortalPayload["drift"]["chapters"][number]>();
    if (!portal) return map;
    for (const ch of portal.drift.chapters) {
      map.set(ch.id, ch);
    }
    return map;
  }, [portal]);

  const partById = useMemo(() => {
    const map = new Map<string, DocsPortalPayload["manifest"]["parts"][number]>();
    if (!portal) return map;
    for (const p of portal.manifest.parts) {
      map.set(p.id, p);
    }
    return map;
  }, [portal]);

  const chapterById = useMemo(() => {
    const map = new Map<string, DocsPortalPayload["chapters"][number]>();
    if (!portal) return map;
    for (const c of portal.chapters) {
      map.set(c.id, c);
    }
    return map;
  }, [portal]);

  const dayRows = useMemo(() => (portal ? buildDayScheduleRows(portal) : []), [portal]);
  const daySheets = useMemo(() => splitDaySheets(dayRows, 44), [dayRows]);

  const sortedGlossary = useMemo(() => {
    if (!portal) return [];
    return [...portal.glossary.entries].sort((a, b) => NB_COLLATOR.compare(a.term, b.term));
  }, [portal]);

  // Estimate sequential print sheet numbers for the table of contents
  const tocPlan = useMemo(() => {
    if (!portal) return null;
    let sheet = 2;
    const chapters = portal.chapters.map((ch) => {
      const startSheet = sheet;
      // Chapter portrait sheet + dedicated landscape wide sheet for flow/day figures
      const hasWideFigure = ch.figure?.kind === "flow" || ch.figure?.kind === "day";
      const extraSheets =
        ch.figure?.kind === "day"
          ? Math.max(1, daySheets.length)
          : hasWideFigure
            ? 1
            : 0;
      sheet += 1 + extraSheets;
      return {
        id: ch.id,
        number: ch.number,
        title: ch.title,
        partLabel: partById.get(ch.partId)?.number ?? "",
        startSheet,
        orientation: hasWideFigure ? "Portrett + liggende A4" : "A4 portrett",
      };
    });

    const appendixASheet = sheet;
    sheet += 1;
    const appendixBSheet = sheet;
    sheet += Math.max(1, daySheets.length) + 1;
    const appendixCSheet = sheet;
    sheet += 1;
    const appendixDSheet = sheet;
    sheet += 1;
    const glossarySheet = sheet;

    return {
      chapters,
      appendices: [
        { letter: "A", title: portal.appendices.surfaces.title, startSheet: appendixASheet, orientation: "Liggende A4" },
        { letter: "B", title: portal.appendices.jobs.title, startSheet: appendixBSheet, orientation: "Liggende A4" },
        { letter: "C", title: portal.appendices.tools.title, startSheet: appendixCSheet, orientation: "A4 portrett" },
        { letter: "D", title: portal.appendices.extensions.title, startSheet: appendixDSheet, orientation: "A4 portrett" },
      ],
      glossarySheet,
      totalEstimatedSheets: glossarySheet,
    };
  }, [portal, daySheets.length, partById]);

  if (isLoading) {
    return (
      <div data-theme="paper-light" className="max-w-[1040px] mx-auto py-12">
        <Panel className="text-center py-12">
          <div className="mono text-[13px] text-ink-3">Forbereder A4 utskriftsvisning…</div>
        </Panel>
      </div>
    );
  }

  if (error || !portal || !tocPlan) {
    return (
      <div data-theme="paper-light" className="max-w-[1040px] mx-auto py-8">
        <Panel>
          <EmptyState
            title="Kunne ikke laste utskriftsvisning"
            hint={
              error instanceof Error
                ? error.message
                : "Kontroller at Pulse kjører og at /api/docs/portal svarer."
            }
            action={
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => void refetch()}
                  className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 cursor-pointer"
                >
                  Prøv igjen
                </button>
                <Link
                  href="/docs"
                  className="px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 no-underline"
                >
                  Tilbake til /docs
                </Link>
                <ReportIssueLink
                  fromPath="/docs/print"
                  errorTitle="Utskriftsvisning /docs/print feilet"
                />
              </div>
            }
          />
        </Panel>
      </div>
    );
  }

  const overallDim: Dim =
    portal.drift.missingSourceChapters > 0
      ? "err"
      : portal.drift.driftedChapters > 0
        ? "warn"
        : "ok";

  return (
    <div
      data-theme="paper-light"
      className="max-w-[1120px] mx-auto space-y-6 bg-[color:var(--surface)] text-ink-1"
    >
      {/* Compact screen-only action strip (.print-hidden) */}
      <div className="print-hidden flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-[10px] border border-[color:var(--border-strong)] bg-[color:var(--surface-subtle)]">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <Link
            href="/docs"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
          >
            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>Tilbake til /docs</span>
          </Link>
          <span className="mono text-[12px] text-ink-2 break-words">
            {`Lys papirkontrast (paper-light) · ${portal.drift.summaryText}`}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-2 px-3.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 hover:bg-[color:var(--surface)] cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
            <span>Skriv ut / Lagre som PDF</span>
          </button>

          {portal.pdfAvailable && !isLocked && (
            <a
              href="/api/docs/pdf"
              className="inline-flex items-center gap-2 px-3.5 py-1.5 min-h-[36px] rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] no-underline"
            >
              <FileDown className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              <span>Last ned server-PDF</span>
            </a>
          )}
        </div>
      </div>

      {/* SHEET 1: COVER PAGE & TABLE OF CONTENTS (no break-before on cover) */}
      <section className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-6">
        <header className="space-y-2 border-b border-[color:var(--border-strong)] pb-5">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            LifeOS · Levende dokumentasjonsutgave (A4)
          </div>
          <h1
            className="text-[30px] font-medium text-ink-1 leading-tight"
            style={{ fontFamily: "var(--font-display)" }}
          >
            {portal.manifest.title}
          </h1>
          <p className="text-[15px] text-ink-2 leading-relaxed">{portal.manifest.subtitle}</p>

          <div className="pt-3 flex flex-wrap items-center gap-2">
            <StatusBadge dim={overallDim}>{portal.drift.summaryText}</StatusBadge>
            <Pill>{`Generert ${formatIso(portal.generatedAt)}`}</Pill>
            <Pill>
              {portal.drift.commit
                ? `Git commit ${portal.drift.commit.slice(0, 12)}`
                : "Ikke stemplet i git"}
            </Pill>
            {portal.drift.stampedAt && (
              <Pill>{`Stemplet ${formatIso(portal.drift.stampedAt)}`}</Pill>
            )}
          </div>
        </header>

        {/* Live snapshot metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: "Kapitler", value: `${portal.drift.freshChapters}/${portal.drift.totalChapters}` },
            { label: "Aktive sider", value: String(portal.liveCounts.enabledPages) },
            {
              label: "Aktive moduler",
              value: `${portal.liveCounts.enabledModules}/${portal.liveCounts.modules}`,
            },
            { label: "API-operasjoner", value: String(portal.liveCounts.operations) },
            { label: "Planlagte jobber", value: String(portal.liveCounts.scheduledJobs) },
            { label: "CLI-verktøy", value: String(portal.liveCounts.cliTools) },
            { label: "MCP-verktøy", value: String(portal.liveCounts.mcpTools) },
            { label: "Ordliste", value: `${portal.liveCounts.glossaryTerms} begreper` },
          ].map((metric) => (
            <div
              key={metric.label}
              className="rounded-[10px] border border-[color:var(--border)] p-3 space-y-1"
            >
              <div className="label-caps text-ink-3">{metric.label}</div>
              <div
                className="text-[22px] font-medium text-ink-1 tabular-nums"
                style={{ fontFamily: "var(--font-display)" }}
              >
                {metric.value}
              </div>
            </div>
          ))}
        </div>

        {/* Table of contents with chapter numbers and sheet overview */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              className="text-[18px] font-medium text-ink-1"
              style={{ fontFamily: "var(--font-display)" }}
            >
              Innholdsfortegnelse
            </h2>
            <span className="mono text-[12px] text-ink-3">
              {`Sideoversikt: ca. ${tocPlan.totalEstimatedSheets} ark (portrett og liggende A4)`}
            </span>
          </div>

          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-2 pr-3 text-left label-caps text-ink-3">Nr.</th>
                <th className="py-2 pr-3 text-left label-caps text-ink-3">Kapittel / Vedlegg</th>
                <th className="py-2 pr-3 text-left label-caps text-ink-3">Ferskhet</th>
                <th className="py-2 pr-3 text-left label-caps text-ink-3">Format</th>
                <th className="py-2 text-right label-caps text-ink-3">Ark</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {tocPlan.chapters.map((row) => {
                const drift = driftById.get(row.id);
                const badge = driftBadge(drift?.status ?? "drifted");
                return (
                  <tr key={row.id}>
                    <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">
                      {`${row.partLabel} · ${row.number}`}
                    </td>
                    <td className="py-2 pr-3 text-ink-1 font-medium break-words">{row.title}</td>
                    <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">
                      {badge.label}
                    </td>
                    <td className="py-2 pr-3 mono text-[12px] text-ink-3 whitespace-nowrap">
                      {row.orientation}
                    </td>
                    <td className="py-2 text-right mono text-[12px] text-ink-2 tabular-nums">
                      {row.startSheet}
                    </td>
                  </tr>
                );
              })}

              {tocPlan.appendices.map((app) => (
                <tr key={app.letter}>
                  <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">
                    {`Vedlegg ${app.letter}`}
                  </td>
                  <td className="py-2 pr-3 text-ink-1 break-words">{app.title}</td>
                  <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">
                    Autogenerert live
                  </td>
                  <td className="py-2 pr-3 mono text-[12px] text-ink-3 whitespace-nowrap">
                    {app.orientation}
                  </td>
                  <td className="py-2 text-right mono text-[12px] text-ink-2 tabular-nums">
                    {app.startSheet}
                  </td>
                </tr>
              ))}

              <tr>
                <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">Ordliste</td>
                <td className="py-2 pr-3 text-ink-1 break-words">
                  {`Global ordliste (${sortedGlossary.length} begreper)`}
                </td>
                <td className="py-2 pr-3 mono text-[12px] text-ink-2 whitespace-nowrap">
                  glossary.json
                </td>
                <td className="py-2 pr-3 mono text-[12px] text-ink-3 whitespace-nowrap">
                  A4 portrett
                </td>
                <td className="py-2 text-right mono text-[12px] text-ink-2 tabular-nums">
                  {tocPlan.glossarySheet}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* CHAPTER SHEETS: one chapter per .print-sheet, wide figures on .print-sheet.print-wide */}
      {portal.chapters.map((chapter) => {
        const part = partById.get(chapter.partId);
        const drift = driftById.get(chapter.id);
        const badge = driftBadge(drift?.status ?? "drifted");
        const isWideFigure =
          chapter.figure?.kind === "flow" || chapter.figure?.kind === "day";

        return (
          <div key={chapter.id}>
            <section className="print-sheet rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-5">
              <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[color:var(--border-strong)] pb-3">
                <div className="space-y-1 min-w-0">
                  <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                    {part ? `${part.number}: ${part.title} · Kapittel ${chapter.number}` : `Kapittel ${chapter.number}`}
                  </div>
                  <h2
                    className="text-[22px] font-medium text-ink-1 leading-snug break-words"
                    style={{ fontFamily: "var(--font-display)" }}
                  >
                    {chapter.title}
                  </h2>
                  <p className="text-[14px] text-ink-2 leading-relaxed break-words">
                    {chapter.summary}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <StatusBadge dim={badge.dim}>{badge.label}</StatusBadge>
                  {drift && (
                    <Pill>{`${drift.sourceFileCount} filer · ${drift.currentHash.slice(0, 10)}`}</Pill>
                  )}
                </div>
              </header>

              {/* Inline portrait figure for bars, matrix, levels, track, steps */}
              {chapter.figure && !isWideFigure && (
                <DocsFigure
                  figure={chapter.figure}
                  portal={portal}
                  density="print"
                  nowMinute={null}
                />
              )}

              {/* Sections */}
              <div className="space-y-3">
                {chapter.sections.map((sec) => (
                  <div key={sec.id} className="print-keep space-y-1">
                    <h3 className="text-[15px] font-medium text-ink-1">{sec.heading}</h3>
                    <p className="text-[13px] text-ink-2 leading-relaxed break-words">
                      <ProseInline text={sec.body} />
                    </p>
                  </div>
                ))}
              </div>

              {/* Rules */}
              {chapter.rules.length > 0 && (
                <div className="print-keep space-y-2">
                  <h3 className="label-caps">Bindende regler</h3>
                  <ul className="space-y-1.5">
                    {chapter.rules.map((rule) => (
                      <li
                        key={rule.id}
                        className="border-l-2 border-l-[color:var(--primary)] pl-3 py-0.5 text-[13px] text-ink-2 leading-relaxed break-words"
                      >
                        <span className="font-medium text-ink-1">{`${rule.title}: `}</span>
                        <ProseInline text={rule.detail} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Code references */}
              {chapter.code.length > 0 && (
                <div className="space-y-2">
                  <h3 className="label-caps">I koden</h3>
                  <table className="w-full border-collapse text-[12px]">
                    <thead>
                      <tr className="border-b border-[color:var(--border-strong)]">
                        <th className="py-1.5 pr-3 text-left label-caps text-ink-3">Komponent</th>
                        <th className="py-1.5 pr-3 text-left label-caps text-ink-3">Fil</th>
                        <th className="py-1.5 text-left label-caps text-ink-3">Rolle</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[color:var(--border)]">
                      {chapter.code.map((ref) => (
                        <tr key={ref.path}>
                          <td className="py-1.5 pr-3 font-medium text-ink-1 break-words">
                            {ref.label}
                          </td>
                          <td className="py-1.5 pr-3 mono text-ink-2 break-words">{ref.path}</td>
                          <td className="py-1.5 text-ink-2 break-words">
                            <ProseInline text={ref.note} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {chapter.pages.length > 0 && (
                <div className="mono text-[12px] text-ink-3 pt-2 border-t border-[color:var(--border)] break-words">
                  {`Tilknyttede sider: ${chapter.pages.join(", ")}`}
                </div>
              )}
            </section>

            {/* Dedicated A4 landscape sheet (.print-wide) for wide Flow and DaySchedule figures */}
            {chapter.figure && isWideFigure && chapter.figure.kind === "flow" && (
              <section className="print-sheet print-wide rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-5 space-y-3">
                <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                  {`Kapittel ${chapter.number} · Systemfigur (liggende A4)`}
                </div>
                <DocsFigure
                  figure={chapter.figure}
                  portal={portal}
                  density="print"
                  nowMinute={null}
                />
              </section>
            )}

            {chapter.figure && isWideFigure && chapter.figure.kind === "day" && (
              <>
                {daySheets.length === 0 ? (
                  <section className="print-sheet print-wide rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-5 space-y-3">
                    <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                      {`Kapittel ${chapter.number} · 24-timers døgnlinje (liggende A4)`}
                    </div>
                    <FigureDaySchedule
                      rows={[]}
                      windows={[...DAY_SCHEDULE_WINDOWS]}
                      nowMinute={null}
                      density="print"
                      caption={chapter.figure.caption}
                      ariaLabel="24-timers døgnplan for planlagte jobber"
                    />
                  </section>
                ) : (
                  daySheets.map((sheetRows, idx) => (
                    <section
                      key={`ch-day-sheet-${idx}`}
                      className="print-sheet print-wide rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-5 space-y-3"
                    >
                      <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
                        {`Kapittel ${chapter.number} · 24-timers døgnlinje (ark ${idx + 1} av ${daySheets.length}, liggende A4)`}
                      </div>
                      <FigureDaySchedule
                        rows={sheetRows}
                        windows={[...DAY_SCHEDULE_WINDOWS]}
                        nowMinute={null}
                        density="print"
                        caption={
                          daySheets.length > 1
                            ? `${chapter.figure!.caption} (del ${idx + 1} av ${daySheets.length})`
                            : chapter.figure!.caption
                        }
                        ariaLabel={`24-timers døgnplan, del ${idx + 1} av ${daySheets.length}`}
                      />
                    </section>
                  ))
                )}
              </>
            )}
          </div>
        );
      })}

      {/* APPENDIX A: SURFACES, MODULES & OPERATIONS (landscape wide) */}
      <section className="print-sheet print-wide rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-5">
        <header className="border-b border-[color:var(--border-strong)] pb-3">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            Autogenerert live vedlegg · Liggende A4
          </div>
          <h2
            className="text-[20px] font-medium text-ink-1 mt-0.5"
            style={{ fontFamily: "var(--font-display)" }}
          >
            {portal.appendices.surfaces.title}
          </h2>
          <p className="mono text-[12px] text-ink-2 mt-1">
            {`${portal.appendices.surfaces.counts.enabledPages} av ${portal.appendices.surfaces.counts.totalPages} sider aktive · ${portal.appendices.surfaces.counts.enabledModules} av ${portal.appendices.surfaces.counts.totalModules} moduler · ${portal.appendices.surfaces.counts.operations} API-operasjoner`}
          </p>
        </header>

        <div className="space-y-2">
          <h3 className="label-caps">Sider, moduler og snarveier</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Side</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Rute</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Seksjon</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Modul</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Snarvei</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Observer</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.surfaces.pages.map((p) => (
                <tr key={`${p.href}-${p.section}`}>
                  <td className="py-1.5 pr-2 font-medium text-ink-1 break-words">{p.label}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2 break-words">{p.href}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2">{p.section}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2">{p.module ?? "kjerne"}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2">
                    {p.goKey ? `g ${p.goKey}` : "Ingen"}
                  </td>
                  <td className="py-1.5 pr-2 mono text-ink-2">{p.observerScope}</td>
                  <td className="py-1.5 mono text-ink-2">{p.enabled ? "Aktiv" : "Avslått"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {portal.appendices.surfaces.operations.length > 0 && (
          <div className="space-y-2">
            <h3 className="label-caps">Registrerte API-operasjoner</h3>
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr className="border-b border-[color:var(--border-strong)]">
                  <th className="py-1.5 pr-2 text-left label-caps text-ink-3">ID</th>
                  <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Metode</th>
                  <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Endepunkt</th>
                  <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Omfang</th>
                  <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[color:var(--border)]">
                {portal.appendices.surfaces.operations.map((op) => (
                  <tr key={op.id}>
                    <td className="py-1.5 pr-2 mono text-ink-1 break-words">{op.id}</td>
                    <td className="py-1.5 pr-2 mono text-ink-2">{op.method}</td>
                    <td className="py-1.5 pr-2 mono text-ink-2 break-words">{op.path}</td>
                    <td className="py-1.5 pr-2 mono text-ink-2">
                      {op.confirm ? "Bekreftes" : op.scope}
                    </td>
                    <td className="py-1.5 text-ink-2 break-words">{op.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* APPENDIX B: SCHEDULED JOBS & DAY LINE (landscape wide) */}
      <section className="print-sheet print-wide rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-5">
        <header className="border-b border-[color:var(--border-strong)] pb-3">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            Autogenerert live vedlegg · Liggende A4
          </div>
          <h2
            className="text-[20px] font-medium text-ink-1 mt-0.5"
            style={{ fontFamily: "var(--font-display)" }}
          >
            {portal.appendices.jobs.title}
          </h2>
          <p className="mono text-[12px] text-ink-2 mt-1">
            {`${portal.appendices.jobs.counts.totalJobs} jobber · ${portal.appendices.jobs.counts.activeJobs} aktive · ${portal.appendices.jobs.counts.scheduledOnDayLine} på døgnlinje · ${portal.appendices.jobs.counts.failingJobs} med feil`}
          </p>
        </header>

        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-[color:var(--border-strong)]">
              <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Jobb</th>
              <th className="py-1.5 pr-2 text-left label-caps text-ink-3">ID</th>
              <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Kjører</th>
              <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Plan</th>
              <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Tilstand</th>
              <th className="py-1.5 text-left label-caps text-ink-3">Siste kjøring</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[color:var(--border)]">
            {portal.appendices.jobs.jobs.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-3 text-ink-3">
                  Ingen planlagte jobber funnet.
                </td>
              </tr>
            ) : (
              portal.appendices.jobs.jobs.map((job) => (
                <tr key={`${job.executor}-${job.id}`}>
                  <td className="py-1.5 pr-2 font-medium text-ink-1 break-words">{job.title}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2 break-words">{job.id}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2">{job.executor}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2 break-words">
                    {job.schedule ?? job.cadence}
                  </td>
                  <td className="py-1.5 pr-2 mono text-ink-2">
                    {!job.enabled
                      ? "Pauset"
                      : job.lastResult === "error"
                        ? `Feil (${job.consecutiveFailures})`
                        : job.state}
                  </td>
                  <td className="py-1.5 mono text-ink-2">
                    {job.lastRun ? formatIso(job.lastRun) : "Ikke kjørt"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {/* APPENDIX C: CLI TOOLS & MAKEFILE TARGETS */}
      <section className="print-sheet rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-5">
        <header className="border-b border-[color:var(--border-strong)] pb-3">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            Autogenerert live vedlegg
          </div>
          <h2
            className="text-[20px] font-medium text-ink-1 mt-0.5"
            style={{ fontFamily: "var(--font-display)" }}
          >
            {portal.appendices.tools.title}
          </h2>
          <p className="mono text-[12px] text-ink-2 mt-1">
            {`${portal.appendices.tools.counts.tools} CLI-verktøy · ${portal.appendices.tools.counts.makeTargets} Makefile-mål`}
          </p>
        </header>

        <div className="space-y-2">
          <h3 className="label-caps">CLI-verktøy (TOOLS/*.ts)</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Verktøy</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Fil</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.tools.tools.map((tool) => (
                <tr key={tool.file}>
                  <td className="py-1.5 pr-2 font-medium text-ink-1">{tool.name}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2 break-words">{tool.file}</td>
                  <td className="py-1.5 text-ink-2 break-words">{tool.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-2">
          <h3 className="label-caps">Makefile-mål</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Mål</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.tools.makeTargets.map((item) => (
                <tr key={item.target}>
                  <td className="py-1.5 pr-2 mono text-ink-1 whitespace-nowrap">
                    {`make ${item.target}`}
                  </td>
                  <td className="py-1.5 text-ink-2 break-words">{item.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* APPENDIX D: MCP TOOLS, SKILLS & HOOKS */}
      <section className="print-sheet rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-5">
        <header className="border-b border-[color:var(--border-strong)] pb-3">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            Autogenerert live vedlegg
          </div>
          <h2
            className="text-[20px] font-medium text-ink-1 mt-0.5"
            style={{ fontFamily: "var(--font-display)" }}
          >
            {portal.appendices.extensions.title}
          </h2>
          <p className="mono text-[12px] text-ink-2 mt-1">
            {`${portal.appendices.extensions.counts.mcpTools} MCP-verktøy · ${portal.appendices.extensions.counts.skills} skills · ${portal.appendices.extensions.counts.hooks} hooks`}
          </p>
        </header>

        <div className="space-y-2">
          <h3 className="label-caps">MCP-verktøy</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Verktøy</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Modul</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Type</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.extensions.mcpTools.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-2 text-ink-3">
                    Ingen MCP-verktøy registrert.
                  </td>
                </tr>
              ) : (
                portal.appendices.extensions.mcpTools.map((tool) => (
                  <tr key={tool.name}>
                    <td className="py-1.5 pr-2 mono text-ink-1 break-words">{tool.name}</td>
                    <td className="py-1.5 pr-2 mono text-ink-2">{tool.module}</td>
                    <td className="py-1.5 pr-2 mono text-ink-2">
                      {tool.write ? "Skriv" : "Les"}
                    </td>
                    <td className="py-1.5 text-ink-2 break-words">{tool.description}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="space-y-2">
          <h3 className="label-caps">Skills</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Skill</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.extensions.skills.map((skill) => (
                <tr key={skill.name}>
                  <td className="py-1.5 pr-2 font-medium text-ink-1">{skill.name}</td>
                  <td className="py-1.5 text-ink-2 break-words">{skill.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-2">
          <h3 className="label-caps">Hooks</h3>
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr className="border-b border-[color:var(--border-strong)]">
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Hook</th>
                <th className="py-1.5 pr-2 text-left label-caps text-ink-3">Fil</th>
                <th className="py-1.5 text-left label-caps text-ink-3">Beskrivelse</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--border)]">
              {portal.appendices.extensions.hooks.map((hook) => (
                <tr key={hook.file}>
                  <td className="py-1.5 pr-2 font-medium text-ink-1">{hook.name}</td>
                  <td className="py-1.5 pr-2 mono text-ink-2 break-words">{hook.file}</td>
                  <td className="py-1.5 text-ink-2 break-words">{hook.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* COMPLETE GLOSSARY SHEET */}
      <section className="print-sheet rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6 space-y-4">
        <header className="border-b border-[color:var(--border-strong)] pb-3">
          <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3">
            Referanse · {sortedGlossary.length} begreper
          </div>
          <h2
            className="text-[20px] font-medium text-ink-1 mt-0.5"
            style={{ fontFamily: "var(--font-display)" }}
          >
            Ordliste
          </h2>
        </header>

        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-[color:var(--border-strong)]">
              <th className="py-1.5 pr-3 text-left label-caps text-ink-3">Begrep</th>
              <th className="py-1.5 pr-3 text-left label-caps text-ink-3">Forklaring</th>
              <th className="py-1.5 text-left label-caps text-ink-3">Kapittel</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[color:var(--border)]">
            {sortedGlossary.map((entry) => {
              const ch = entry.chapterId ? chapterById.get(entry.chapterId) : undefined;
              return (
                <tr key={entry.id}>
                  <td className="py-2 pr-3 font-medium text-ink-1 whitespace-nowrap">
                    {entry.term}
                  </td>
                  <td className="py-2 pr-3 text-ink-2 leading-relaxed break-words">
                    <ProseInline text={entry.definition} />
                  </td>
                  <td className="py-2 mono text-ink-3 whitespace-nowrap">
                    {ch ? `Kapittel ${ch.number}` : "Generelt"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export default function DocsPrintPage() {
  return (
    <Suspense
      fallback={
        <div data-theme="paper-light" className="max-w-[1040px] mx-auto py-12">
          <Panel className="text-center py-12">
            <div className="mono text-[13px] text-ink-3">Forbereder A4 utskriftsvisning…</div>
          </Panel>
        </div>
      }
    >
      <DocsPrintInner />
    </Suspense>
  );
}
