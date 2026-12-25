"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import SystemHealthVitals from "@/components/activity/insights/SystemHealthVitals";
import CapabilityStrip from "@/components/activity/CapabilityStrip";
import {
  PageHeader,
  PageShell,
  TabBar,
  type TabSpec,
} from "@/components/ui/chrome";

// The tab bodies are the heavy code on this route — WorkBoard pulls framer-motion,
// ObservabilityDashboard pulls the live chart. Split each into its own chunk so
// the shell paints immediately and the inactive tab never downloads until opened.
const TabFallback = () => (
  <div className="flex items-center justify-center h-64 text-ink-3 text-[13px]">Loading…</div>
);
const WorkBoard = dynamic(() => import("@/components/activity/WorkBoard"), {
  ssr: false,
  loading: TabFallback,
});
const ObservabilityDashboard = dynamic(() => import("@/components/activity/ObservabilityDashboard"), {
  ssr: false,
  loading: TabFallback,
});

type Tab = "work" | "activity";

const tabs: TabSpec<Tab>[] = [
  { id: "work", label: "Work" },
  { id: "activity", label: "Activity" },
];

export default function AgentsPage() {
  const [tab, setTab] = useState<Tab>("work");

  return (
    <PageShell fullBleed className="gap-4">
      <PageHeader
        art="agents"
        title="Agents"
        subtitle="Track active work runs, open sessions, and live agent events."
        help="Use Work to follow tracked runs closing on evidence, or switch to Activity for the real-time hook, tool, and subagent event stream."
        techTitle="Agents & Live Activity Surfaces"
        techEyebrow="Runtime Observability"
        techSections={[
          {
            heading: "Work Board",
            body: "Displays tracked runs as climbs (claims verified by evidence) alongside live untracked sessions. Lifecycle state is derived directly from run data.",
            mono: "GET /api/algorithm · src/lib/lifecycle.ts",
          },
          {
            heading: "Live Activity Stream",
            body: "Real-time observability dashboard showing hooks, tool calls, and spawned agent events.",
            mono: "GET /api/events/recent",
          },
        ]}
      />

      <SystemHealthVitals />
      <CapabilityStrip />

      <TabBar
        className="pt-2 shrink-0"
        tabs={tabs}
        active={tab}
        onChange={setTab}
      />

      {tab === "work" && <WorkBoard />}
      {tab === "activity" && <ObservabilityDashboard />}
    </PageShell>
  );
}
