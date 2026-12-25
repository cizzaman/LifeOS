"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft, Search } from "lucide-react";
import {
  PageShell,
  Panel,
  StatusBadge,
} from "@/components/ui/chrome";
import {
  ReportIssueLink,
  sanitizeReportPath,
} from "@/components/controls";
import { openPalette } from "@/lib/palette/events";
import { detectIsMac, formatModKey } from "@/lib/shortcuts";

function resolveIsMac(): boolean {
  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem("shell-os-pref")?.trim().toLowerCase();
      if (stored === "mac") return true;
      if (stored === "other" || stored === "win" || stored === "windows" || stored === "linux") {
        return false;
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return detectIsMac();
}

export default function NotFound() {
  const pathname = usePathname();
  const [isMac, setIsMac] = useState(true);
  const [browserPath, setBrowserPath] = useState<string | null>(null);

  useEffect(() => {
    setIsMac(resolveIsMac());
    if (typeof window !== "undefined") {
      setBrowserPath(window.location.pathname);
    }
  }, []);

  const rawPath =
    pathname && pathname !== "/_not-found"
      ? pathname
      : browserPath ?? "/";
  const currentPath = sanitizeReportPath(rawPath);
  const mod = formatModKey(isMac);
  const modSep = isMac ? "" : "+";

  return (
    <PageShell className="py-6">
      <div className="w-full max-w-[680px] mx-auto">
        <Panel dim="warn" className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2.5">
            <StatusBadge dim="warn">404</StatusBadge>
            <span className="label-caps">Siden ble ikke funnet</span>
          </div>

          <div className="flex flex-col gap-2 min-w-0">
            <h1 className="page-title text-ink-1">Fant ikke siden</h1>
            <p className="text-[14px] text-ink-2 leading-relaxed m-0">
              Adressen du prøvde å åpne finnes ikke, har flyttet, eller tilhører en modul som er
              slått av i konfigurasjonen.
            </p>
            {currentPath && currentPath !== "/" && (
              <div className="mt-1 px-3 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface-subtle)] mono text-[12px] text-ink-2 break-words min-w-0">
                Sti: <span className="text-ink-1">{currentPath}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-line-1">
            <Link
              href="/"
              className="inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-[10px] border border-[color:var(--primary)] bg-[color:var(--primary)] text-[color:var(--on-primary)] mono text-[12px] font-normal no-underline"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>Tilbake til forsiden</span>
            </Link>

            <button
              type="button"
              onClick={() => openPalette()}
              className="inline-flex items-center gap-2 min-h-[40px] px-3.5 py-2 rounded-[10px] border border-[color:var(--border)] bg-[color:var(--surface)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] text-ink-1 mono text-[12px] font-normal cursor-pointer"
            >
              <Search className="w-3.5 h-3.5 shrink-0 text-ink-2" strokeWidth={1.5} aria-hidden="true" />
              <span>Åpne søkepalett</span>
              <kbd className="shortcut-kbd">
                {mod}
                {modSep}K
              </kbd>
            </button>

            <ReportIssueLink
              fromPath={currentPath}
              errorTitle={`404: ${currentPath}`}
              wishType="feil"
              label="Meld fra"
              className="min-h-[40px] px-3.5 py-2"
            />
          </div>

          <p className="mono text-[12px] text-ink-3 m-0 leading-relaxed">
            Tips: Trykk <kbd className="shortcut-kbd">g</kbd> <kbd className="shortcut-kbd">h</kbd>{" "}
            for forsiden eller <kbd className="shortcut-kbd">?</kbd> for snarveier.
          </p>
        </Panel>
      </div>
    </PageShell>
  );
}
