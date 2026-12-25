"use client";

// /hypotheses folded into /upgrades (2026-07-23): the deriver's pending
// hypotheses now appear in the unified Upgrades queue as source=autonomous.
// This route survives only as a redirect so old links and muscle memory work.

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";

export default function HypothesesRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/upgrades");
  }, [router]);
  return (
    <PageShell>
      <PageHeader
        art="hypotheses"
        title="Hypotheses"
        subtitle="Autonomous improvement proposals now live in Upgrades."
        help="Pending hypotheses from the deriver appear inside the unified Upgrades queue."
        techTitle="Hypotheses — Legacy Redirect"
        techEyebrow="Navigation"
        techSections={[
          {
            heading: "Unified Upgrades queue",
            body: "Autonomous hypotheses were consolidated into /upgrades with source=autonomous so all proposed system changes are reviewed in one place.",
            mono: "/upgrades (source=autonomous)",
          },
        ]}
      />
      <Panel className="text-[14px] text-ink-2">
        Hypotheses moved — redirecting to{" "}
        <Link href="/upgrades" className="text-ink-1 underline">
          Upgrades
        </Link>
        …
      </Panel>
    </PageShell>
  );
}
