"use client";

// Legacy route — knowledge moved under memory (2026-07-19). Preserves query
// params so old deep links (?category=X&slug=Y) keep resolving.
import { Suspense, useEffect } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";

function KnowledgeLegacyRedirect() {
  const router = useRouter();
  const params = useSearchParams();
  const qs = params.toString();
  const dest = `/memory/knowledge${qs ? `?${qs}` : ""}`;

  useEffect(() => {
    router.replace(dest);
  }, [router, dest]);

  return (
    <PageShell>
      <PageHeader
        art="knowledge"
        title="Knowledge"
        subtitle="Opening the unified Memory Knowledge archive."
        help="Knowledge now lives under Memory so notes, work sessions, and lessons are browsed together."
        techTitle="Knowledge — Legacy Redirect"
        techEyebrow="Navigation"
        techSections={[
          {
            heading: "Query-preserving redirect",
            body: "Deep links with category and slug query parameters are forwarded directly to the Memory Knowledge route.",
            mono: dest,
          },
        ]}
      />
      <Panel className="text-[14px] text-ink-2">
        Redirecting to{" "}
        <Link href={dest} className="text-ink-1 underline">
          Memory Knowledge
        </Link>
        …
      </Panel>
    </PageShell>
  );
}

export default function KnowledgeLegacyPage() {
  return (
    <Suspense fallback={null}>
      <KnowledgeLegacyRedirect />
    </Suspense>
  );
}
