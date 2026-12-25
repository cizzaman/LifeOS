"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { ReportIssueLink } from "@/components/controls";
import { THEMES, isDarkTheme, useTheme, type Theme } from "@/lib/theme";
import {
  EmptyState,
  Marker,
  PageHeader,
  PageShell,
  Panel,
  type TechDetailSection,
} from "@/components/ui/chrome";

interface AnatomyStatus {
  available: boolean;
  hasModels: boolean;
  appUrl: string;
}

const TECH_SECTIONS: TechDetailSection[] = [
  {
    heading: "BodyParts3D Studio",
    body: "Interactive 3D anatomy atlas covering 15 organ systems and 26 primary joint controls. Served locally by Pulse from $LIFEOS_ANATOMY_DIST or ~/.claude/LIFEOS/MEMORY/DATA/anatomy-atlas.",
    mono: "GET /anatomy-app/ · GET /anatomy-assets/*",
  },
  {
    heading: "Live theme sync",
    body: "Theme changes are forwarded to the embedded studio via postMessage and same-origin DOM attributes so the 3D scene stays mounted without reloading models.",
  },
  {
    heading: "Educational approximation",
    body: "Joint motion and soft-tissue deformation are educational visualizations, not biomechanical strain or injury predictions.",
  },
];

function applyThemeToIframe(iframe: HTMLIFrameElement | null, valgt: Theme): void {
  const dark = isDarkTheme(valgt);
  // Atlaset kjenner bare de seks temaene, så et utseende fra settet blir det nærmeste av dem.
  const theme = THEMES.find((t) => t.id === valgt)?.id ?? (dark ? "dark" : "paper-light");
  try {
    localStorage.setItem("personal-os-theme", theme);
    if (theme === valgt) localStorage.setItem("shell-theme", theme);
  } catch {
    /* ignore storage failures */
  }

  const win = iframe?.contentWindow;
  if (!win) return;

  try {
    const origin = typeof window !== "undefined" ? window.location.origin : "*";
    win.postMessage(
      {
        type: "lifeos-theme-change",
        theme,
        dark,
      },
      origin,
    );
  } catch {
    /* ignore cross-origin postMessage restrictions */
  }

  try {
    const doc = iframe?.contentDocument;
    if (doc?.documentElement) {
      doc.documentElement.setAttribute("data-theme", theme);
      doc.documentElement.classList.toggle("dark", dark);
      doc.documentElement.style.colorScheme = dark ? "dark" : "light";
    }
    win.dispatchEvent(new CustomEvent("shell-theme-change", { detail: { theme, dark } }));
    if (typeof StorageEvent === "function") {
      win.dispatchEvent(
        new StorageEvent("storage", {
          key: "personal-os-theme",
          newValue: theme,
        }),
      );
    }
  } catch {
    /* ignore if sandboxed or cross-origin */
  }
}

export default function AnatomyPage() {
  const theme = useTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [status, setStatus] = useState<AnatomyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const syncTheme = useCallback(() => {
    applyThemeToIframe(iframeRef.current, theme);
  }, [theme]);

  useEffect(() => {
    syncTheme();
  }, [syncTheme]);

  useEffect(() => {
    fetch("/api/anatomy/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((json: AnatomyStatus) => setStatus(json))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  return (
    <PageShell>
      <PageHeader
        art="anatomy"
        title="Anatomy"
        subtitle="Interactive 3D BodyParts3D human atlas with organ systems and joint controls."
        help="Explore skeletal, muscular, and organ systems in 3D. Use the layer panel, search, and motion controls inside the studio."
        techTitle="Anatomy — 3D BodyParts3D Atlas"
        techEyebrow="3D Interactive Studio"
        techSections={TECH_SECTIONS}
        actions={
          status?.available ? (
            <a
              href="/anatomy-app/"
              className="mono text-[12px] px-3 min-h-[40px] rounded-[10px] border border-[color:var(--border)] text-ink-1 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] inline-flex items-center gap-1.5 print-hidden"
            >
              <span>Full screen</span>
              <ExternalLink className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
            </a>
          ) : undefined
        }
      />

      {error && (
        <Panel dim="err">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-[14px] text-ink-1">
              <Marker dim="err" filled /> Failed to check anatomy atlas: {error}
            </p>
            <ReportIssueLink fromPath="/anatomy" errorTitle={`Anatomy atlas check failed: ${error}`} />
          </div>
        </Panel>
      )}

      {!status && !error && (
        <div className="text-[13px] text-ink-2">Loading anatomy atlas…</div>
      )}

      {status && !status.available && (
        <EmptyState
          title="Anatomy atlas bundle not installed"
          hint="Place the built anatomy atlas bundle in $LIFEOS_ANATOMY_DIST or ~/.claude/LIFEOS/MEMORY/DATA/anatomy-atlas/."
        />
      )}

      {status && status.available && (
        <Panel className="p-0 overflow-hidden">
          <iframe
            ref={iframeRef}
            title="Human Anatomy Atlas"
            src="/anatomy-app/"
            onLoad={syncTheme}
            className="w-full border-0 block"
            style={{ height: "calc(100vh - 210px)", minHeight: 560 }}
          />
        </Panel>
      )}
    </PageShell>
  );
}
