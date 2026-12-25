"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, RotateCcw } from "lucide-react";
import {
  PageShell,
  Panel,
  StatusBadge,
} from "@/components/ui/chrome";
import {
  ReportIssueLink,
  sanitizeReportPath,
} from "@/components/controls";

export interface ErrorPageProps {
  error: Error & { digest?: string };
  reset: () => void;
}

const SAFE_DIGEST_RE = /^[A-Za-z0-9_-]{1,48}$/;

function extractSafeDigest(error: Error & { digest?: string } | null | undefined): string | null {
  const raw = typeof error?.digest === "string" ? error.digest.trim() : "";
  if (!raw || !SAFE_DIGEST_RE.test(raw)) return null;
  return raw;
}

export default function GlobalError({ error, reset }: ErrorPageProps) {
  const pathname = usePathname();
  const [browserPath, setBrowserPath] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setBrowserPath(window.location.pathname);
    }
  }, []);

  const currentPath = sanitizeReportPath(pathname ?? browserPath ?? "/");
  const safeDigest = extractSafeDigest(error);
  const reportTitle = safeDigest ? `Kjøretidsfeil (${safeDigest})` : "Kjøretidsfeil";

  return (
    <PageShell className="py-6">
      <div className="w-full max-w-[680px] mx-auto">
        <Panel dim="err" className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2.5">
            <StatusBadge dim="err">Feil</StatusBadge>
            <span className="label-caps">Kjøretidsfeil</span>
          </div>

          <div className="flex flex-col gap-2 min-w-0">
            <h1 className="page-title text-ink-1">Noe gikk galt</h1>
            <p className="text-[14px] text-ink-2 leading-relaxed m-0">
              Det oppstod en uventet feil ved visning av denne siden. Lokale data og konfigurasjon
              er urørte. Prøv å laste visningen på nytt, eller gå tilbake til forsiden.
            </p>

            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] mono text-[12px] text-ink-2 break-words min-w-0">
              <span>
                Sti: <span className="text-ink-1">{currentPath}</span>
              </span>
              {safeDigest && (
                <span>
                  Referanse: <span className="text-ink-1">{safeDigest}</span>
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-line-1">
            <button
              type="button"
              onClick={() => reset()}
              className="inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] font-normal cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>Prøv igjen</span>
            </button>

            <Link
              href="/"
              className="inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 mono text-[12px] font-normal no-underline"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden="true" />
              <span>Til forsiden</span>
            </Link>

            <ReportIssueLink
              fromPath={currentPath}
              wishType="feil"
              errorTitle={reportTitle}
              label="Meld fra"
              className="min-h-[40px] px-3.5 py-2"
            />
          </div>
        </Panel>
      </div>
    </PageShell>
  );
}
