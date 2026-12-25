"use client";

import { Suspense, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import { ArrowLeft, Loader2 } from "lucide-react";
import Link from "next/link";
import {
  PageShell,
  PageHeader,
  Panel,
  StatTile,
  TabBar,
  Pill,
  Marker,
  ColumnTip,
  EmptyState,
} from "@/components/ui/chrome";

interface SkillMeta {
  name: string;
  dir?: string;
  description: string;
  effort: string;
  hasWorkflows: boolean;
  lastModified: string;
}

// A skill is "private" purely by naming convention: its on-disk directory
// starts with "_" and the rest is all-caps (e.g. _EXAMPLE, _MY_TOOL).
function isPrivateSkill(skill: SkillMeta): boolean {
  const key = skill.dir ?? skill.name;
  return key.startsWith("_") && key === key.toUpperCase();
}

interface SkillDetail {
  name: string;
  description: string;
  effort: string;
  content: string;
  filePath: string;
  lastModified: string;
  wordCount: number;
}

function SkillsLanding({ skills }: { skills: SkillMeta[] }) {
  const [tab, setTab] = useState<"public" | "private">("public");
  const privateSkills = skills.filter(isPrivateSkill);
  const publicSkills = skills.filter((s) => !isPrivateSkill(s));
  const withWorkflows = skills.filter((s) => s.hasWorkflows).length;
  const active = tab === "public" ? publicSkills : privateSkills;

  return (
    <PageShell>
      <PageHeader
        art="skills"
        title="Skills"
        subtitle="Reusable capabilities that activate automatically when you ask for them."
        help="Each skill packages instructions, workflows, and tools for a specific domain. Click any skill to read or edit its definition."
        techTitle="Skills Architecture"
        techEyebrow="Capability Units"
        techSections={[
          {
            heading: "Trigger & Packaging",
            body: "Domain-specific capabilities that activate on trigger phrases. Each skill bundles prompts, workflows, tools, and templates into a self-contained directory.",
          },
          {
            heading: "Public vs. Private Convention",
            body: "Directories prefixed with an underscore and written in ALL_CAPS are automatically treated as private personal integrations and masked in Observer mode.",
            mono: "_PRIVATE_SKILL/SKILL.md",
          },
          {
            heading: "API & Live Editing",
            body: "Listed and edited directly against your local skills directory.",
            mono: "GET /api/wiki/skills · GET/PUT /api/wiki/skills/:name",
          },
        ]}
      />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatTile
          label="Total Skills"
          value={skills.length}
          dim="blue"
          tip="All installed skills discovered in your skills directory."
        />
        <StatTile
          label="Public"
          value={publicSkills.length}
          dim="ok"
          tip="General-purpose skills shared across standard workflows."
        />
        <StatTile
          label="Private"
          value={privateSkills.length}
          tip="Personal integrations prefixed with _ and ALL_CAPS; blurred in Observer mode."
        />
        <StatTile
          label="With Workflows"
          value={withWorkflows}
          tip="Skills that ship structured multi-step workflow files in addition to SKILL.md."
        />
      </div>

      <TabBar
        tabs={[
          { id: "public", label: "Public", hint: publicSkills.length },
          { id: "private", label: "Private", hint: privateSkills.length },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === "private" && (
        <p className="-mt-2 text-[13px] text-ink-3">
          Personal integrations and platform-specific automations read live from your local skills directory.
        </p>
      )}

      {/* Private skills describe personal domains — Observer mode blurs them. */}
      <Panel className="p-0 overflow-hidden" data-sensitive={tab === "private" ? "" : undefined}>
        {active.length === 0 ? (
          <EmptyState
            title={`No ${tab} skills found`}
            hint={
              tab === "private"
                ? "Private skills use an underscore ALL_CAPS folder name."
                : "No public skills were discovered."
            }
          />
        ) : (
          <div className="overflow-x-auto" data-sensitive={tab === "private" ? "" : undefined}>
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-line-2">
                  <th className="py-2.5 px-4 w-52">
                    <ColumnTip label="Skill" tip="Skill name and directory identifier. Click to open and edit." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Triggers & Scope" tip="Description and trigger cues telling the assistant when to load this skill." />
                  </th>
                  <th className="py-2.5 px-4 w-32">
                    <ColumnTip label="Effort" tip="Configured reasoning or execution effort tier for this skill." />
                  </th>
                  <th className="py-2.5 px-4 w-32">
                    <ColumnTip label="Workflows" tip="Whether this skill includes dedicated step-by-step workflow files." />
                  </th>
                  <th className="py-2.5 px-4 w-32 text-right">
                    <ColumnTip label="Updated" tip="Date the skill definition was last modified on disk." align="right" />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-1">
                {active.map((skill) => (
                  <tr
                    key={skill.name}
                    className="hover:bg-[color:var(--surface-3)] transition-colors align-top"
                  >
                    <td className="py-3 px-4">
                      <Link
                        href={`/skills?name=${encodeURIComponent(skill.name)}`}
                        className="font-medium text-[14px] text-ink-1 hover:text-[color:var(--primary)] transition-colors break-words"
                      >
                        {skill.name}
                      </Link>
                    </td>
                    <td className="py-3 px-4 text-[13px] text-ink-2 leading-relaxed break-words">
                      <Link
                        href={`/skills?name=${encodeURIComponent(skill.name)}`}
                        className="block text-ink-2 hover:text-ink-1 transition-colors"
                      >
                        {skill.description}
                      </Link>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      <Pill>{skill.effort || "standard"}</Pill>
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">
                      {skill.hasWorkflows ? (
                        <Pill dim="ok">workflows</Pill>
                      ) : (
                        <span className="mono text-[12px] text-ink-3">—</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap mono text-[12px] text-ink-3">
                      {skill.lastModified
                        ? new Date(skill.lastModified).toLocaleDateString("en-US", {
                            month: "short",
                            day: "numeric",
                          })
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </PageShell>
  );
}

function SkillDetailView({ skill }: { skill: SkillDetail }) {
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState(skill.content);
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (content: string) => {
      const res = await fetch(`/api/wiki/skills/${encodeURIComponent(skill.name)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!res.ok) throw new Error("Failed to save");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["skill-detail", skill.name] });
      setEditing(false);
    },
  });

  const btnBase =
    "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border mono text-[12px] uppercase tracking-[0.08em] cursor-pointer transition-colors hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1";

  const isPrivate = skill.name.startsWith("_") && skill.name === skill.name.toUpperCase();

  return (
    <div
      className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 flex flex-col gap-4"
      data-sensitive={isPrivate ? "" : undefined}
    >
      <div className="flex items-center justify-between flex-wrap gap-4 pb-4 border-b border-line-1">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/skills"
            aria-label="Back to skills"
            className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 transition-colors shrink-0"
          >
            <ArrowLeft className="w-4 h-4" strokeWidth={1.5} />
          </Link>
          <div className="min-w-0">
            <h1 className="page-title text-ink-1 break-words">{skill.name}</h1>
            <p className="mt-0.5 mono text-[12px] text-ink-3">
              {skill.wordCount} words ·{" "}
              {new Date(skill.lastModified).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
                year: "numeric",
              })}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {editing ? (
            <>
              <button
                type="button"
                onClick={() => mutation.mutate(editContent)}
                disabled={mutation.isPending}
                className={`${btnBase} border-[color:var(--primary)] bg-[color:var(--primary-soft)] text-ink-1`}
                style={{
                  cursor: mutation.isPending ? "not-allowed" : "pointer",
                  opacity: mutation.isPending ? 0.6 : 1,
                }}
              >
                {mutation.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin text-ink-3" strokeWidth={1.5} />}
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setEditContent(skill.content);
                }}
                className={`${btnBase} border-line-2 text-ink-2`}
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                setEditing(true);
                setEditContent(skill.content);
              }}
              className={`${btnBase} border-line-2 text-ink-2`}
            >
              Edit
            </button>
          )}
        </div>
      </div>

      {mutation.isError && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-[10px] border border-line-2 text-[13px] text-ink-2">
          <Marker dim="err" />
          Failed to save changes.
        </div>
      )}

      {editing ? (
        <textarea
          value={editContent}
          onChange={(e) => setEditContent(e.target.value)}
          className="w-full h-[600px] rounded-[10px] p-4 text-[13px] mono resize-y bg-transparent border border-line-2 text-ink-1 outline-none focus:border-[color:var(--primary)] transition-colors"
          spellCheck={false}
        />
      ) : (
        <Panel>
          <div className="prose prose-invert max-w-none">
            <MarkdownRenderer content={skill.content} />
          </div>
        </Panel>
      )}
    </div>
  );
}

function SkillsPageInner() {
  const searchParams = useSearchParams();
  const skillName = searchParams.get("name");
  const isViewing = !!skillName;

  const { data: listData } = useQuery<{ skills: SkillMeta[]; total: number }>({
    queryKey: ["skills-list"],
    queryFn: async () => {
      const res = await fetch("/api/wiki/skills");
      if (!res.ok) throw new Error("Failed to fetch skills");
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isViewing,
  });

  const { data: detailData } = useQuery<SkillDetail>({
    queryKey: ["skill-detail", skillName],
    queryFn: async () => {
      const res = await fetch(`/api/wiki/skills/${encodeURIComponent(skillName!)}`);
      if (!res.ok) throw new Error("Failed to fetch skill");
      return res.json();
    },
    enabled: isViewing,
  });

  if (isViewing && detailData) {
    return <SkillDetailView skill={detailData} />;
  }

  if (!isViewing && listData) {
    return <SkillsLanding skills={listData.skills} />;
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[13px] text-ink-3">Loading…</div>
    </div>
  );
}

export default function SkillsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[13px] text-ink-3">Loading…</div>
        </div>
      }
    >
      <SkillsPageInner />
    </Suspense>
  );
}
