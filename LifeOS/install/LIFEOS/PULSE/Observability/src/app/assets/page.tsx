"use client";

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";

/** The Assets tab became Gear (2026-07-16). Old links land here and forward. */
export default function AssetsRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/gear");
  }, [router]);

  return (
    <PageShell>
      <PageHeader
        title="Assets"
        art="assets"
        subtitle="Assets moved to Gear — redirecting you automatically."
        help="Personal inventory and live network device tracking now live under the Gear page. Any bookmarks to /assets forward to /gear."
        techEyebrow="Route Forward"
        techSections={[
          {
            heading: "Redirect Target",
            body: "This legacy route automatically forwards to /gear using client-side navigation.",
            mono: "/assets -> /gear",
          },
        ]}
      />
      <Panel>
        <p className="text-sm text-ink-2">
          Redirecting to{" "}
          <Link href="/gear" className="text-ink-1 underline underline-offset-4">
            Gear
          </Link>
          …
        </p>
      </Panel>
    </PageShell>
  );
}
