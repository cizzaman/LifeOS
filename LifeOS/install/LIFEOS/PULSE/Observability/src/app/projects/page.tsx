"use client";

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { PageShell, Panel } from "@/components/ui/chrome";

/**
 * /projects folded into the Work hub — projects are areas (tabs) under /work.
 * Client-side redirect keeps Next.js static export clean (no __next_error__ marker)
 * while preserving bookmarks and muscle memory.
 */
export default function ProjectsRedirect() {
  const router = useRouter();

  useEffect(() => {
    router.replace("/work?tab=live");
  }, [router]);

  return (
    <div className="h-full overflow-y-auto p-6 max-sm:p-4">
      <PageShell className="max-w-xl">
        <Panel className="p-5 flex flex-col gap-2">
          <div className="label-caps text-ink-3">Redirecting</div>
          <p className="text-[14px] text-ink-1 break-words">
            Projects live under the Work hub.
          </p>
          <div>
            <Link
              href="/work?tab=live"
              className="inline-flex items-center px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] mono text-[12px] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] transition-colors"
            >
              Open /work?tab=live →
            </Link>
          </div>
        </Panel>
      </PageShell>
    </div>
  );
}
