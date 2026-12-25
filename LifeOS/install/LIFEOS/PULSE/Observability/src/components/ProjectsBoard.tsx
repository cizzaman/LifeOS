"use client";

import { useMemo, useState } from "react";
import { ExternalLink, Terminal, FolderClosed, FolderGit2 } from "lucide-react";
import {
  Panel,
  Pill,
  StatusBadge,
  EmptyState,
  StatTile,
  ColumnTip,
  InfoTip,
  TabBar,
  type Dim,
} from "@/components/ui/chrome";

/**
 * ProjectsBoard — renders one project group (a tab's worth) from /api/projects.
 * Pure view: the parent owns the fetch and passes the group in. Zero data in this
 * component; every card is derived from the USER source files at request time
 * (code/content separation — nothing about any specific project is hardcoded).
 */

type Badge = "system-of-record" | "sensitive" | "in-design" | "decommissioned" | "concept";

export interface Project {
  name: string;
  rawName: string;
  path: string;
  url: string;
  href: string | null;
  deploy: string;
  stack: string;
  badges: Badge[];
  openSession: boolean;
}

export interface ProjectGroup {
  key: string;
  label: string;
  source: string;
  count: number;
  projects: Project[];
  error?: string;
}

const BADGE_META: Record<Badge, { label: string; dim: Dim; tip: string }> = {
  "system-of-record": {
    label: "System of Record",
    dim: "money",
    tip: "Authoritative store for domain data; handle migrations and writes carefully.",
  },
  sensitive: {
    label: "Sensitive",
    dim: "err",
    tip: "Contains private credentials, personal records, or protected operational data.",
  },
  "in-design": {
    label: "In Design",
    dim: "blue",
    tip: "Architecture or specification is actively being shaped prior to full rollout.",
  },
  decommissioned: {
    label: "Decommissioned",
    dim: "neutral",
    tip: "Retired project kept in the index for historical reference.",
  },
  concept: {
    label: "Concept",
    dim: "relationships",
    tip: "Early-stage idea or exploratory prototype.",
  },
};

export default function ProjectsBoard({ group }: { group: ProjectGroup }) {
  const [q, setQ] = useState("");
  const [view, setView] = useState<"cards" | "table">("cards");

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return group.projects;
    return group.projects.filter((p) =>
      [p.name, p.stack, p.path, p.url].some((f) => f?.toLowerCase().includes(needle)),
    );
  }, [group, q]);

  const activeSessions = useMemo(
    () => group.projects.filter((p) => p.openSession).length,
    [group.projects],
  );
  const systemOfRecordCount = useMemo(
    () => group.projects.filter((p) => p.badges.includes("system-of-record")).length,
    [group.projects],
  );

  // An empty group used to render a near-blank card that never said what fed it,
  // so there was no way to tell a missing file from an empty one, or to find the
  // file you were supposed to edit (public issue #1792, @waveman2020-sudo).
  // Every group knows its own source path, so the empty state can just say it.
  if (group.projects.length === 0) {
    const sourcePath = `~/.claude/LIFEOS/${group.source}`;
    return (
      <EmptyState
        icon={FolderGit2}
        title={group.error ? `Couldn't read ${group.source}` : `No projects in ${group.label} yet`}
        hint={
          <>
            {group.error ? `${group.error}. ` : ""}
            This board is generated from{" "}
            <code className="mono text-[12px] px-1.5 py-0.5 rounded border border-line-2 text-ink-1 break-all">
              {sourcePath}
            </code>{" "}
            — add a row there, or ask your DA to &ldquo;add this project to my projects file&rdquo;.
          </>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* KPI summary strip */}
      <div className="grid gap-3 sm:grid-cols-3">
        <StatTile
          label="Projects"
          value={group.count}
          unit={group.count === 1 ? "entry" : "entries"}
          dim="blue"
          tip={`Total projects parsed from ${group.source}.`}
        />
        <StatTile
          label="Open Sessions"
          value={activeSessions}
          unit="resumable"
          dim={activeSessions > 0 ? "ok" : "neutral"}
          tip="Projects with an active or resumable agent session currently detected."
        />
        <StatTile
          label="Systems of Record"
          value={systemOfRecordCount}
          unit="authoritative"
          dim={systemOfRecordCount > 0 ? "money" : "neutral"}
          tip="Projects marked as a primary system of record in your project index."
        />
      </div>

      {/* Filter & view toolbar */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap text-ink-3 text-[13px] min-w-0">
          <ColumnTip
            label="Source"
            tip={`Generated live from ~/.claude/LIFEOS/${group.source}. Edit that file to add or update entries.`}
            className="label-caps"
          />
          <code className="mono text-[12px] text-ink-2 break-all">{group.source}</code>
          <span className="mono text-[12px] text-ink-3 tabular-nums">
            {filtered.length}/{group.count}
          </span>
        </div>
        <div className="flex items-center gap-3 flex-wrap w-full sm:w-auto">
          <TabBar<"cards" | "table">
            tabs={[
              { id: "cards", label: "Cards" },
              { id: "table", label: "Table" },
            ]}
            active={view}
            onChange={setView}
          />
          <input
            type="text"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by name, stack, path…"
            aria-label="Filter projects"
            className="w-full sm:w-64 px-3 py-1.5 rounded-[10px] bg-transparent border border-line-2 text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none focus:border-[color:var(--primary)]"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Panel>
          <EmptyState
            title="No matching projects"
            hint={`No entries in ${group.label} match “${q}”.`}
          />
        </Panel>
      ) : view === "table" ? (
        <Panel className="p-0 overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line-2">
                <th className="px-4 py-3">
                  <ColumnTip
                    label="Project"
                    tip="Project name and external link or repository reference."
                  />
                </th>
                <th className="px-4 py-3">
                  <ColumnTip
                    label="Status"
                    tip="Live session availability and governance badges (System of Record, Sensitive, In Design, Concept, Decommissioned)."
                  />
                </th>
                <th className="px-4 py-3">
                  <ColumnTip
                    label="Stack"
                    tip="Primary languages, frameworks, and runtime summary."
                  />
                </th>
                <th className="px-4 py-3">
                  <ColumnTip
                    label="Location & Deploy"
                    tip="Local repository path and deploy command or target. Blurred automatically in Observer mode."
                  />
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p, i) => (
                <tr
                  key={`${p.name}-${i}`}
                  className="border-b border-line-1 last:border-b-0 align-top hover:bg-[color:var(--surface-subtle)]"
                >
                  <td className="px-4 py-3 min-w-[180px]">
                    <div className="text-[14px] font-medium text-ink-1">{p.name}</div>
                    {p.href ? (
                      <a
                        href={p.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-start gap-1 text-ink-2 hover:text-ink-1 text-[12px] mt-0.5 max-w-full"
                      >
                        <ExternalLink className="w-3 h-3 shrink-0 mt-1 text-ink-3" strokeWidth={1.5} />
                        <span className="break-all">{p.url}</span>
                      </a>
                    ) : (
                      p.url && p.url !== "—" && (
                        <div className="text-ink-3 text-[12px] mt-0.5 break-all">{p.url}</div>
                      )
                    )}
                  </td>
                  <td className="px-4 py-3 min-w-[160px]">
                    <div className="flex flex-wrap gap-1.5">
                      {p.openSession && <StatusBadge dim="ok">Resume</StatusBadge>}
                      {p.badges.map((b) => (
                        <span key={b} className="inline-flex items-center gap-1">
                          <Pill dim={BADGE_META[b].dim} showMarker>
                            {BADGE_META[b].label}
                          </Pill>
                        </span>
                      ))}
                      {!p.openSession && p.badges.length === 0 && (
                        <span className="text-[12px] text-ink-3">—</span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-[13px] text-ink-2 min-w-[180px]">
                    {p.stack || <span className="text-ink-3">—</span>}
                  </td>
                  <td className="px-4 py-3 min-w-[200px]">
                    <div className="flex flex-col gap-1 text-[12px]">
                      {p.path && (
                        <div className="flex items-start gap-1.5 text-ink-3 min-w-0">
                          <FolderClosed className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.5} />
                          <code className="mono break-all" data-sensitive>
                            {p.path}
                          </code>
                        </div>
                      )}
                      {p.deploy && p.deploy !== "—" && (
                        <div className="flex items-start gap-1.5 text-ink-3 min-w-0">
                          <Terminal className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.5} />
                          <code className="mono break-all" data-sensitive>
                            {p.deploy}
                          </code>
                        </div>
                      )}
                      {!p.path && (!p.deploy || p.deploy === "—") && (
                        <span className="text-ink-3">—</span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {filtered.map((p, i) => (
            <Panel key={`${p.name}-${i}`} hover className="p-4 flex flex-col gap-2.5">
              {/* Title row */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[14px] text-ink-1 font-medium">{p.name}</div>
                  {p.href ? (
                    <a
                      href={p.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-start gap-1 text-ink-2 hover:text-ink-1 text-[13px] mt-0.5 max-w-full"
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0 mt-0.5 text-ink-3" strokeWidth={1.5} />
                      <span className="break-all">{p.url}</span>
                    </a>
                  ) : (
                    p.url && p.url !== "—" && (
                      <div className="text-ink-3 text-[13px] mt-0.5 break-all">{p.url}</div>
                    )
                  )}
                </div>
                {p.openSession && (
                  <StatusBadge dim="ok" className="shrink-0">
                    Resume
                  </StatusBadge>
                )}
              </div>

              {/* Badges */}
              {p.badges.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {p.badges.map((b) => (
                    <span key={b} className="inline-flex items-center gap-1">
                      <Pill dim={BADGE_META[b].dim} showMarker>
                        {BADGE_META[b].label}
                      </Pill>
                      <InfoTip
                        size="sm"
                        title={BADGE_META[b].label}
                        text={BADGE_META[b].tip}
                        label={`About ${BADGE_META[b].label}`}
                      />
                    </span>
                  ))}
                </div>
              )}

              {/* Stack / description */}
              {p.stack && <div className="text-ink-2 text-[13px] leading-snug">{p.stack}</div>}

              {/* Path + deploy — sensitive (local paths, deploy commands may carry
                  secrets); marked data-sensitive so Observer mode blurs them. */}
              {(p.path || (p.deploy && p.deploy !== "—")) && (
                <div className="flex flex-col gap-1 mt-auto pt-2 border-t border-line-1 text-[12px]">
                  {p.path && (
                    <div className="flex items-start gap-1.5 text-ink-3 min-w-0">
                      <FolderClosed className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.5} />
                      <code className="mono break-all" data-sensitive>
                        {p.path}
                      </code>
                    </div>
                  )}
                  {p.deploy && p.deploy !== "—" && (
                    <div className="flex items-start gap-1.5 text-ink-3 min-w-0">
                      <Terminal className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.5} />
                      <code className="mono break-all" data-sensitive>
                        {p.deploy}
                      </code>
                    </div>
                  )}
                </div>
              )}
            </Panel>
          ))}
        </div>
      )}
    </div>
  );
}
