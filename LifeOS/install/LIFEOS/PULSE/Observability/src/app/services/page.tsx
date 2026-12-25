"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { DataTable, ReportIssueLink, type DataTableColumn } from "@/components/controls";
import ExportMenu from "@/components/ExportMenu";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import type { ExportColumn } from "@/lib/export";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  PanelHeader,
  Pill,
  StatTile,
  TabBar,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface ServiceOfferItem {
  key: string;
  title: string;
  skill?: string;
  includes: string[];
  price_note?: string;
}

interface ServiceOffer {
  title: string;
  status: string;
  summary: string;
  audiences: string[];
  services: ServiceOfferItem[];
  steps: string[];
  notes: string[];
}

interface ServiceSkillSummary {
  key: string;
  name: string;
  description: string;
}

interface ServicePackage {
  key: string;
  plugin: string;
  title: string;
  kind: string;
  shareable: boolean;
  description: string;
  offer: ServiceOffer;
  skills: ServiceSkillSummary[];
}

interface ServicesPayload {
  count: number;
  packages: ServicePackage[];
  updatedAt: string | null;
}

interface SkillDetail {
  key: string;
  name: string;
  description: string;
  content: string;
}

interface DeliverableRow {
  id: string;
  packageKey: string;
  packageTitle: string;
  status: string;
  shareable: boolean;
  deliverable: string;
  includesCount: number;
  priceNote: string;
  skillKey: string | null;
  skillName: string | null;
}

const STATUS_LABELS: Record<string, { label: string; dim: "ok" | "warn" | "neutral" }> = {
  active: { label: "Active", dim: "ok" },
  draft: { label: "Draft", dim: "warn" },
  paused: { label: "Paused", dim: "neutral" },
};

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "Source",
    body: "Reads service packages (kind: service with offer) from ~/.local/share/personal-skills/plugins/*/packages.json and their linked SKILL.md files.",
    mono: "GET /api/services · GET /api/services/skill?package=K&skill=S",
  },
  {
    heading: "Privacy boundary",
    body: "Personal and trip packages are excluded, and any path segment named private or starting with a dot is never read.",
  },
];

export default function ServicesPage() {
  const [data, setData] = useState<ServicesPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"packages" | "table">("packages");
  const [query, setQuery] = useState("");
  const [selectedSkill, setSelectedSkill] = useState<SkillDetail | null>(null);
  const [skillLoading, setSkillLoading] = useState(false);

  useEffect(() => {
    fetch("/api/services", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((json: ServicesPayload) => setData(json))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const openSkill = useCallback(async (pkgKey: string, skillKey: string) => {
    setSkillLoading(true);
    try {
      const res = await fetch(
        `/api/services/skill?package=${encodeURIComponent(pkgKey)}&skill=${encodeURIComponent(skillKey)}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const detail = (await res.json()) as SkillDetail;
      setSelectedSkill(detail);
    } catch (e) {
      setSelectedSkill({
        key: skillKey,
        name: skillKey,
        description: "",
        content: `Could not load skill: ${String(e)}`,
      });
    } finally {
      setSkillLoading(false);
    }
  }, []);

  const packages = useMemo(() => data?.packages ?? [], [data]);

  const filteredPackages = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return packages;
    return packages.filter((pkg) => {
      const hay = [
        pkg.title,
        pkg.offer.title,
        pkg.offer.summary,
        pkg.offer.status,
        ...pkg.offer.audiences,
        ...pkg.offer.services.map((s) => `${s.title} ${s.includes.join(" ")} ${s.price_note ?? ""}`),
        ...pkg.skills.map((s) => `${s.name} ${s.description}`),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [packages, query]);

  const deliverableRows = useMemo<DeliverableRow[]>(() => {
    const rows: DeliverableRow[] = [];
    for (const pkg of filteredPackages) {
      if (pkg.offer.services.length === 0) {
        rows.push({
          id: `${pkg.key}:package`,
          packageKey: pkg.key,
          packageTitle: pkg.offer.title || pkg.title,
          status: pkg.offer.status,
          shareable: pkg.shareable,
          deliverable: pkg.offer.summary || pkg.title,
          includesCount: 0,
          priceNote: "",
          skillKey: pkg.skills[0]?.key ?? null,
          skillName: pkg.skills[0]?.name ?? null,
        });
        continue;
      }
      for (const svc of pkg.offer.services) {
        const linked = pkg.skills.find((s) => s.key === svc.skill) ?? null;
        rows.push({
          id: `${pkg.key}:${svc.key}`,
          packageKey: pkg.key,
          packageTitle: pkg.offer.title || pkg.title,
          status: pkg.offer.status,
          shareable: pkg.shareable,
          deliverable: svc.title,
          includesCount: svc.includes.length,
          priceNote: svc.price_note ?? "",
          skillKey: linked?.key ?? null,
          skillName: linked?.name ?? null,
        });
      }
    }
    return rows;
  }, [filteredPackages]);

  const tableColumns = useMemo<DataTableColumn<DeliverableRow>[]>(
    () => [
      {
        id: "packageTitle",
        label: "Package",
        sortType: "text",
        sortValue: (row) => row.packageTitle,
        exportValue: (row) => row.packageTitle,
        render: (row) => <span className="text-[13px] font-medium text-ink-1 break-words">{row.packageTitle}</span>,
      },
      {
        id: "deliverable",
        label: "Deliverable",
        sortType: "text",
        sortValue: (row) => row.deliverable,
        exportValue: (row) => row.deliverable,
        render: (row) => (
          <div className="min-w-0">
            <div className="text-[13px] text-ink-1 break-words">{row.deliverable}</div>
            {row.priceNote && <div className="text-[12px] text-ink-3 mt-0.5 break-words">{row.priceNote}</div>}
          </div>
        ),
      },
      {
        id: "status",
        label: "Status",
        sortType: "text",
        sortValue: (row) => STATUS_LABELS[row.status]?.label ?? row.status,
        exportValue: (row) => STATUS_LABELS[row.status]?.label ?? row.status,
        render: (row) => {
          const st = STATUS_LABELS[row.status] ?? { label: row.status, dim: "neutral" as const };
          return <Pill dim={st.dim}>{st.label}</Pill>;
        },
      },
      {
        id: "shareable",
        label: "Visibility",
        sortType: "text",
        sortValue: (row) => (row.shareable ? "Shareable" : "Private"),
        exportValue: (row) => (row.shareable ? "Shareable" : "Private"),
        render: (row) => <Pill>{row.shareable ? "Shareable" : "Private"}</Pill>,
      },
      {
        id: "includesCount",
        label: "Items",
        align: "right",
        sortType: "number",
        sortValue: (row) => row.includesCount,
        exportValue: (row) => row.includesCount,
        render: (row) => <span className="mono text-[12px] text-ink-2 tabular-nums">{row.includesCount}</span>,
      },
      {
        id: "skillName",
        label: "Linked skill",
        sortType: "text",
        sortValue: (row) => row.skillName ?? "",
        exportValue: (row) => row.skillName ?? "",
        render: (row) =>
          row.skillKey && row.skillName ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void openSkill(row.packageKey, row.skillKey!);
              }}
              className="mono text-[12px] px-2.5 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer"
            >
              {row.skillName}
            </button>
          ) : (
            <span className="mono text-[12px] text-ink-3">—</span>
          ),
      },
    ],
    [openSkill],
  );

  const exportColumns = useMemo<ExportColumn<DeliverableRow>[]>(
    () => [
      { key: "packageTitle", label: "Package" },
      { key: "deliverable", label: "Deliverable" },
      { key: "status", label: "Status", get: (r) => STATUS_LABELS[r.status]?.label ?? r.status },
      { key: "shareable", label: "Visibility", get: (r) => (r.shareable ? "Shareable" : "Private") },
      { key: "includesCount", label: "Included Items" },
      { key: "priceNote", label: "Pricing Note" },
      { key: "skillName", label: "Linked Skill", get: (r) => r.skillName ?? "" },
    ],
    [],
  );

  const totalServices = packages.reduce((n, p) => n + p.offer.services.length, 0);
  const totalSkills = packages.reduce((n, p) => n + p.skills.length, 0);

  return (
    <PageShell>
      <PageHeader
        art="services"
        title="Services"
        subtitle="Service offers, packages, and linked skills from personal-skills."
        help="Displays service packages marked kind=service with their offer structure, audiences, deliverables, pricing notes, and linked skills."
        techTitle="Services — Offers & Skill Packages"
        techEyebrow="Personal Skills Registry"
        techSections={TECH_SECTIONS}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <TabBar
              tabs={[
                { id: "packages", label: "Packages", badge: filteredPackages.length },
                { id: "table", label: "Table", badge: deliverableRows.length },
              ]}
              active={view}
              onChange={setView}
            />
            <ExportMenu
              filename="lifeos-services"
              title="Services & Deliverables"
              filters={{ query }}
              columns={exportColumns}
              rows={deliverableRows}
              label="Export"
            />
          </div>
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to load services: {error}
            </p>
            <ReportIssueLink fromPath="/services" errorTitle={`Services load failed: ${error}`} />
          </div>
        </Panel>
      )}

      {!data && !error && <div className="text-[13px] text-ink-2">Loading services…</div>}

      {data && !packages.length && (
        <EmptyState
          title="No service packages found"
          hint="Add a package with kind: 'service' and an offer block in ~/.local/share/personal-skills/plugins/*/packages.json."
        />
      )}

      {data && packages.length > 0 && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatTile label="Packages" value={packages.length} dim="blue" />
            <StatTile label="Deliverables" value={totalServices} dim="ok" />
            <StatTile label="Linked skills" value={totalSkills} />
            <StatTile
              label="Shareable"
              value={packages.filter((p) => p.shareable).length}
              dim="freedom"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <input
              type="search"
              data-page-search=""
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter packages, deliverables, or skills…"
              aria-label="Filter services"
              className="w-full sm:max-w-sm px-3 py-2 min-h-[40px] rounded-[10px] border border-[color:var(--border)] bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-2 hover:text-ink-1 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          {view === "table" ? (
            <Panel>
              <PanelHeader
                title="Deliverables"
                meta={`${deliverableRows.length} items across ${filteredPackages.length} packages`}
              />
              <DataTable
                columns={tableColumns}
                rows={deliverableRows}
                rowKey={(row) => row.id}
                getRowLabel={(row) => `${row.packageTitle} — ${row.deliverable}`}
                defaultSort={{ columnId: "packageTitle", direction: "asc" }}
                exportFilename="lifeos-services"
                emptyLabel="No matching service deliverables."
                ariaLabel="Service deliverables table"
              />
            </Panel>
          ) : filteredPackages.length === 0 ? (
            <Panel>
              <EmptyState
                inline
                title="No matching packages"
                hint="Try clearing or broadening your search filter."
              />
            </Panel>
          ) : (
            <div className="flex flex-col gap-5">
              {filteredPackages.map((pkg) => {
                const st = STATUS_LABELS[pkg.offer.status] ?? {
                  label: pkg.offer.status,
                  dim: "neutral" as const,
                };
                return (
                  <Panel key={pkg.key}>
                    <PanelHeader
                      title={pkg.offer.title || pkg.title}
                      meta={pkg.title !== pkg.offer.title ? pkg.title : undefined}
                      actions={
                        <div className="flex flex-wrap items-center gap-2">
                          <Pill dim={st.dim}>{st.label}</Pill>
                          <Pill>{pkg.shareable ? "Shareable" : "Private"}</Pill>
                        </div>
                      }
                    />

                    {pkg.offer.summary && (
                      <p className="text-[14px] text-ink-1 leading-relaxed mb-4">{pkg.offer.summary}</p>
                    )}

                    {pkg.offer.audiences.length > 0 && (
                      <div className="mb-4">
                        <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                          Audiences
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {pkg.offer.audiences.map((aud) => (
                            <Pill key={aud}>{aud}</Pill>
                          ))}
                        </div>
                      </div>
                    )}

                    {pkg.offer.services.length > 0 && (
                      <div className="mb-4">
                        <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                          Deliverables
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {pkg.offer.services.map((svc) => {
                            const linked = pkg.skills.find((s) => s.key === svc.skill);
                            return (
                              <div
                                key={svc.key}
                                className="rounded-[10px] border border-line-1 p-4 flex flex-col gap-2"
                              >
                                <div className="text-[14px] font-medium text-ink-1">{svc.title}</div>
                                {svc.includes.length > 0 && (
                                  <ul className="space-y-1 text-[13px] text-ink-2">
                                    {svc.includes.map((inc, idx) => (
                                      <li key={idx} className="flex items-start gap-2">
                                        <span className="mt-1.5 shrink-0">
                                          <Marker dim="blue" filled />
                                        </span>
                                        <span>{inc}</span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                                {svc.price_note && (
                                  <p className="text-[12px] text-ink-3 pt-1 border-t border-line-1">
                                    {svc.price_note}
                                  </p>
                                )}
                                {linked && (
                                  <div className="pt-1">
                                    <button
                                      type="button"
                                      onClick={() => void openSkill(pkg.key, linked.key)}
                                      className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer transition-colors"
                                    >
                                      {linked.name}
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {pkg.offer.steps.length > 0 && (
                      <div className="mb-4">
                        <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                          Steps
                        </div>
                        <ol className="space-y-1.5 text-[13px] text-ink-2 list-decimal list-inside">
                          {pkg.offer.steps.map((step, i) => (
                            <li key={i}>{step}</li>
                          ))}
                        </ol>
                      </div>
                    )}

                    {pkg.offer.notes.length > 0 && (
                      <div className="mb-4">
                        <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                          Notes
                        </div>
                        <ul className="space-y-1 text-[13px] text-ink-2">
                          {pkg.offer.notes.map((note, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="mt-1.5 shrink-0">
                                <Marker dim="warn" />
                              </span>
                              <span>{note}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {pkg.skills.length > 0 && (
                      <div className="pt-3 border-t border-line-1">
                        <div className="mono text-[12px] uppercase tracking-[0.08em] text-ink-3 mb-2">
                          Included skills
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {pkg.skills.map((skill) => (
                            <button
                              key={skill.key}
                              type="button"
                              onClick={() => void openSkill(pkg.key, skill.key)}
                              className="text-left rounded-[10px] border border-[color:var(--border)] px-3 py-2 min-h-[40px] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] cursor-pointer transition-colors"
                            >
                              <div className="mono text-[12px] text-ink-1">{skill.name}</div>
                              {skill.description && (
                                <div className="text-[12px] text-ink-3 mt-0.5 max-w-md">
                                  {skill.description}
                                </div>
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </Panel>
                );
              })}
            </div>
          )}
        </>
      )}

      {(selectedSkill || skillLoading) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 print-hidden"
          role="dialog"
          aria-modal="true"
          onClick={() => setSelectedSkill(null)}
        >
          <div
            className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-[10px] border border-[color:var(--border-strong)] p-6"
            style={{ background: "var(--surface)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 pb-3 mb-4 border-b border-line-1">
              <div>
                <h2 className="text-[18px] font-medium text-ink-1">
                  {skillLoading ? "Loading skill…" : selectedSkill?.name}
                </h2>
                {selectedSkill?.description && (
                  <p className="text-[13px] text-ink-2 mt-1">{selectedSkill.description}</p>
                )}
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setSelectedSkill(null)}
                className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:text-ink-1 hover:border-[color:var(--primary)] cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
              </button>
            </div>
            {selectedSkill && <MarkdownRenderer content={selectedSkill.content} />}
          </div>
        </div>
      )}
    </PageShell>
  );
}
