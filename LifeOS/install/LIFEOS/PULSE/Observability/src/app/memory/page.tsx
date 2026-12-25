"use client";

// /memory lands on the knowledge wiki — the section's default child.
import { Suspense, useEffect } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";

function MemoryIndexRedirect() {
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
        art="memory"
        title="Memory"
        subtitle="Opening your searchable memory and knowledge archive."
        help="Memory is organized into the Knowledge archive and the interactive Memory Graph."
        techTitle="Memory — Route Index"
        techEyebrow="Navigation"
        techSections={[
          {
            heading: "Default destination",
            body: "This index route forwards automatically to the Memory Knowledge archive while preserving any query parameters.",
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

export default function MemoryIndexPage() {
  return (
    <Suspense fallback={null}>
      <MemoryIndexRedirect />
    </Suspense>
  );
}
