"use client";

import { Suspense, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import {
  PageShell,
  PageHeader,
  Panel,
  PanelHeader,
  StatTile,
  Pill,
  ColumnTip,
  EmptyState,
  dimStyle,
} from "@/components/ui/chrome";
import SystemHealthPanel from "@/components/SystemHealthPanel";

interface HookEntry {
  event: string;
  matcher: string;
  type: string;
  command: string;
  fileName: string;
}

interface HookDetail {
  name: string;
  content: string;
  filePath: string;
  lastModified: string;
  size: number;
}

function HooksLanding({ hooks, events }: { hooks: HookEntry[]; events: string[] }) {
  const [selectedEvent, setSelectedEvent] = useState<string>("All");

  const grouped = useMemo(() => {
    const map = new Map<string, HookEntry[]>();
    for (const event of events) {
      map.set(event, []);
    }
    for (const hook of hooks) {
      const list = map.get(hook.event) ?? [];
      list.push(hook);
      map.set(hook.event, list);
    }
    return map;
  }, [hooks, events]);

  const sortedEvents = useMemo(() => [...grouped.keys()].sort(), [grouped]);
  const activeEventCount = useMemo(
    () => sortedEvents.filter((ev) => (grouped.get(ev)?.length ?? 0) > 0).length,
    [sortedEvents, grouped]
  );

  const visibleHooks = useMemo(
    () => (selectedEvent === "All" ? hooks : hooks.filter((h) => h.event === selectedEvent)),
    [hooks, selectedEvent]
  );

  return (
    <PageShell>
      {hooks.length === 0 && (
        <EmptyStateGuide
          section="Hook Activity"
          description="Per-hook health, latency, and recent invocations. Populates as hooks fire during your sessions."
          hideInterview
          daPromptExample="show me which hooks fired in this session"
        />
      )}

      <PageHeader
        art="hooks"
        title="Hooks"
        subtitle="Automated scripts that respond to tool calls, sessions, and system events."
        help="Hooks run shell commands or HTTP calls at specific lifecycle points. Click any hook to inspect its source code."
        techTitle="Lifecycle Hooks Architecture"
        techEyebrow="Event Handlers"
        techSections={[
          {
            heading: "Configuration",
            body: "Lifecycle event handlers are wired in settings.json and intercept tool calls, session boundaries, and system changes.",
            mono: "~/.claude/settings.json → hooks",
          },
          {
            heading: "Health & Reconciliation",
            body: "System Health probes local capabilities via Doctor.ts and verifies that every hook script on disk matches registered settings.",
            mono: "GET /api/wiki/hooks · GET /api/doctor",
          },
        ]}
      />

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <StatTile
          label="Registered Hooks"
          value={hooks.length}
          dim="blue"
          tip="Total hook handlers currently registered across all lifecycle events."
        />
        <StatTile
          label="Lifecycle Events"
          value={sortedEvents.length}
          tip="Supported lifecycle event points where hooks can attach."
        />
        <StatTile
          label="Active Event Types"
          value={activeEventCount}
          dim="ok"
          tip="Number of lifecycle events that have at least one hook attached."
        />
      </div>

      <SystemHealthPanel />

      <Panel className="p-0 overflow-hidden">
        <div className="px-5 pt-4 pb-3 border-b border-line-1 flex flex-col gap-3">
          <PanelHeader
            title="Registered Hooks"
            meta={`${visibleHooks.length} shown`}
            className="mb-0"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedEvent("All")}
              className="px-2.5 py-1 rounded-[10px] mono text-[12px] cursor-pointer transition-colors"
              style={dimStyle("neutral", selectedEvent === "All")}
            >
              All ({hooks.length})
            </button>
            {sortedEvents.map((ev) => {
              const count = grouped.get(ev)?.length ?? 0;
              return (
                <button
                  key={ev}
                  type="button"
                  onClick={() => setSelectedEvent(ev)}
                  className="px-2.5 py-1 rounded-[10px] mono text-[12px] cursor-pointer transition-colors"
                  style={dimStyle("neutral", selectedEvent === ev)}
                >
                  {ev} ({count})
                </button>
              );
            })}
          </div>
        </div>

        {visibleHooks.length === 0 ? (
          <EmptyState
            title="No hooks registered"
            hint={
              selectedEvent === "All"
                ? "Add hook entries in settings.json to attach scripts to lifecycle events."
                : `No hooks are currently registered for ${selectedEvent}.`
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-line-2">
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Event" tip="Lifecycle event that triggers this hook (e.g. PreToolUse, PostToolUse, Stop)." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Hook Script" tip="Filename of the hook handler. Click to view source code." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Matcher" tip="Pattern or tool filter restricting which calls trigger this hook." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Type" tip="Execution transport used by the hook (command or HTTP)." />
                  </th>
                  <th className="py-2.5 px-4">
                    <ColumnTip label="Command" tip="Full command invocation configured in settings.json." />
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line-1">
                {visibleHooks.map((hook, i) => (
                  <tr
                    key={`${hook.event}-${hook.matcher}-${hook.fileName}-${i}`}
                    className="hover:bg-[color:var(--surface-3)] transition-colors align-top"
                  >
                    <td className="py-2.5 px-4 whitespace-nowrap mono text-[12px] text-ink-2">
                      {hook.event}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <Link
                        href={`/hooks?name=${encodeURIComponent(hook.fileName)}`}
                        className="mono text-[13px] text-ink-1 hover:text-[color:var(--primary)] transition-colors break-all"
                      >
                        {hook.fileName}
                      </Link>
                    </td>
                    <td className="py-2.5 px-4 mono text-[12px] text-ink-2 break-all">
                      {hook.matcher || "*"}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <Pill>{hook.type}</Pill>
                    </td>
                    <td className="py-2.5 px-4 mono text-[12px] text-ink-3 break-all">
                      {hook.command}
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

function HookDetailView({ hook }: { hook: HookDetail }) {
  return (
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 py-6 flex flex-col gap-4">
      <div className="flex items-center gap-3 pb-4 border-b border-line-1">
        <Link
          href="/hooks"
          aria-label="Back to hooks"
          className="inline-flex items-center justify-center w-8 h-8 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 transition-colors shrink-0"
        >
          <ArrowLeft className="w-4 h-4" strokeWidth={1.5} />
        </Link>
        <div className="min-w-0">
          <h1 className="page-title text-ink-1 break-words">{hook.name}</h1>
          <p className="mt-0.5 mono text-[12px] text-ink-3">
            {(hook.size / 1024).toFixed(1)} KB ·{" "}
            {new Date(hook.lastModified).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
          </p>
        </div>
      </div>

      <Panel className="p-0 overflow-hidden">
        <pre className="text-[12px] mono overflow-x-auto max-h-[700px] overflow-y-auto leading-relaxed p-4 m-0 bg-ground text-ink-2">
          <code>{hook.content}</code>
        </pre>
      </Panel>
    </div>
  );
}

function HooksPageInner() {
  const searchParams = useSearchParams();
  const hookName = searchParams.get("name");
  const isViewing = !!hookName;

  const { data: listData } = useQuery<{ hooks: HookEntry[]; total: number; events: string[] }>({
    queryKey: ["hooks-list"],
    queryFn: async () => {
      const res = await fetch("/api/wiki/hooks");
      if (!res.ok) throw new Error("Failed to fetch hooks");
      return res.json();
    },
    staleTime: 30_000,
    enabled: !isViewing,
  });

  const { data: detailData } = useQuery<HookDetail>({
    queryKey: ["hook-detail", hookName],
    queryFn: async () => {
      const res = await fetch(`/api/wiki/hooks/${encodeURIComponent(hookName!)}`);
      if (!res.ok) throw new Error("Failed to fetch hook");
      return res.json();
    },
    enabled: isViewing,
  });

  if (isViewing && detailData) {
    return <HookDetailView hook={detailData} />;
  }

  if (!isViewing && listData) {
    return <HooksLanding hooks={listData.hooks} events={listData.events} />;
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[13px] text-ink-3">Loading…</div>
    </div>
  );
}

export default function HooksPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[13px] text-ink-3">Loading…</div>
        </div>
      }
    >
      <HooksPageInner />
    </Suspense>
  );
}
