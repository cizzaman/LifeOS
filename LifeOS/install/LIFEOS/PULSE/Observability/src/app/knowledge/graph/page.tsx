"use client";

// Legacy route — the knowledge graph merged into the memory graph (2026-07-19).
import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";

export default function KnowledgeGraphLegacyPage() {
  const router = useRouter();

  useEffect(() => {
    router.replace("/memory/graph");
  }, [router]);

  return (
    <PageShell>
      <PageHeader
        art="knowledge"
        title="Knowledge Graph"
        subtitle="Opening the unified Memory Graph."
        help="The Knowledge Graph merged into Memory Graph so every note, ISA, and lesson appears in one connected map."
        techTitle="Knowledge Graph — Legacy Redirect"
        techEyebrow="Navigation"
        techSections={[
          {
            heading: "Unified graph destination",
            body: "All links pointing to /knowledge/graph forward automatically to /memory/graph.",
            mono: "/memory/graph",
          },
        ]}
      />
      <Panel className="text-[14px] text-ink-2">
        Redirecting to{" "}
        <Link href="/memory/graph" className="text-ink-1 underline">
          Memory Graph
        </Link>
        …
      </Panel>
    </PageShell>
  );
}
