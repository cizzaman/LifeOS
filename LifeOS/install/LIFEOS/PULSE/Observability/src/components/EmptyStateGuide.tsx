"use client";

import { Sparkles, MessageSquare, FolderOpen, BookOpen } from "lucide-react";

interface EmptyStateGuideProps {
  /** What this section is — used in the headline. e.g. "Telos", "Knowledge Archive". */
  section: string;
  /** Short sentence describing what kind of content lives here. */
  description: string;
  /** Subdir under LIFEOS/USER/ that holds this section's data, if any. e.g. "TELOS". */
  userDir?: string;
  /** Concrete interview command to surface. Defaults to "/interview". */
  interviewCommand?: string;
  /** Optional CTA-style example prompt the user can paste to the DA. */
  daPromptExample?: string;
  /** Hide a path if it doesn't apply (e.g. some sections aren't interview-driven). */
  hideInterview?: boolean;
}

export default function EmptyStateGuide({
  section,
  description,
  userDir,
  interviewCommand = "/interview",
  daPromptExample,
  hideInterview = false,
}: EmptyStateGuideProps) {
  const userPath = userDir ? `~/.claude/LIFEOS/USER/${userDir}/` : "~/.claude/LIFEOS/USER/";
  const readmePath = userDir ? `~/.claude/LIFEOS/USER/${userDir}/README.md` : "~/.claude/LIFEOS/USER/README.md";
  const defaultDaPrompt = daPromptExample ?? `help me set up my ${section.toLowerCase()}`;
  const inlineCode =
    "mono text-[12px] px-1.5 py-0.5 rounded-[6px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] text-ink-1";

  return (
    <div className="rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] p-6">
      <div className="mb-4">
        <h3 className="text-[15px] font-medium text-ink-1">
          {section} is empty — let&apos;s fill it in
        </h3>
        <p className="text-[14px] text-ink-2 mt-1 leading-relaxed">{description}</p>
      </div>

      <div className="space-y-3">
        {!hideInterview && (
          <div className="flex items-start gap-2.5 text-[14px] leading-relaxed">
            <MessageSquare className="w-4 h-4 text-ink-3 mt-1 shrink-0" strokeWidth={1.5} />
            <div>
              <span className="text-ink-1">Run </span>
              <code className={inlineCode}>{interviewCommand}</code>
              <span className="text-ink-2">
                {" "}— your DA walks you through the questions and writes the answers to disk.
              </span>
            </div>
          </div>
        )}

        <div className="flex items-start gap-2.5 text-[14px] leading-relaxed">
          <FolderOpen className="w-4 h-4 text-ink-3 mt-1 shrink-0" strokeWidth={1.5} />
          <div className="min-w-0 break-words">
            <span className="text-ink-1">Edit files at </span>
            <code className={`${inlineCode} break-all`}>{userPath}</code>
            <span className="text-ink-2">
              {" "}— or import existing data (Obsidian, Notion, journals) with the{" "}
            </span>
            <code className={inlineCode}>Migrate</code>
            <span className="text-ink-2"> skill.</span>
          </div>
        </div>

        <div className="flex items-start gap-2.5 text-[14px] leading-relaxed">
          <BookOpen className="w-4 h-4 text-ink-3 mt-1 shrink-0" strokeWidth={1.5} />
          <div className="min-w-0 break-words">
            <span className="text-ink-1">Read </span>
            <code className={`${inlineCode} break-all`}>{readmePath}</code>
            <span className="text-ink-2"> for the full layout and customization guide.</span>
          </div>
        </div>

        <div className="flex items-start gap-2.5 text-[14px] leading-relaxed pt-1">
          <Sparkles className="w-4 h-4 text-ink-3 mt-1 shrink-0" strokeWidth={1.5} />
          <div>
            <span className="text-ink-1">Or just ask your DA: </span>
            <span className="text-ink-2">&ldquo;{defaultDaPrompt}&rdquo;</span>
          </div>
        </div>
      </div>
    </div>
  );
}
