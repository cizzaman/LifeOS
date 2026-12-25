"use client";

/**
 * Dynamic 3-column Keyboard Shortcuts modal (`?` and `Ctrl/⌘+/`, F-069).
 *
 * Columns:
 *   1. AI & søk (global shell chords and 4-step Escape chain)
 *   2. På denne siden (read dynamically from live DOM capabilities in `#innhold`)
 *   3. Gå til (`g + key` generated from `nav-manifest.ts` filtered by enabled modules)
 *
 * Includes a direct link to `/shortcuts` (full reference + interactive practice zone).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, X } from "lucide-react";
import { goShortcutsForModules } from "@/lib/nav-manifest";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import {
  detectIsMac,
  formatModKey,
  inspectPageCapabilities,
  type PageShortcutCapabilities,
} from "@/lib/shortcuts";
import {
  SHORTCUTS_OPEN_EVENT,
  ShellDialogChannel,
} from "@/lib/palette/events";
import { safeLocalUrl } from "@/lib/palette/search-kit";

function KeyCap({ children }: { children: React.ReactNode }) {
  return <kbd className="shortcut-kbd">{children}</kbd>;
}

export default function KeyboardShortcutsModal() {
  const router = useRouter();
  const isEnabled = useEnabledModules();

  const [open, setOpen] = useState(false);
  const [isMac, setIsMac] = useState(true);
  const [caps, setCaps] = useState<PageShortcutCapabilities | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setIsMac(detectIsMac());
  }, []);

  // Coordinate via ShellDialogChannel (and legacy SHORTCUTS_OPEN_EVENT)
  useEffect(() => {
    const unsub = ShellDialogChannel.subscribe((detail) => {
      if (detail.active === "shortcuts") {
        setCaps(inspectPageCapabilities(document));
        setOpen(true);
      } else {
        setOpen(false);
      }
    });

    const onLegacyOpen = () => {
      setCaps(inspectPageCapabilities(document));
      setOpen(true);
    };
    window.addEventListener(SHORTCUTS_OPEN_EVENT, onLegacyOpen);

    return () => {
      unsub();
      window.removeEventListener(SHORTCUTS_OPEN_EVENT, onLegacyOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const t = setTimeout(() => closeBtnRef.current?.focus(), 20);
    return () => {
      clearTimeout(t);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  const goItems = useMemo(() => goShortcutsForModules(isEnabled), [isEnabled]);
  const showShortcutsPageLink = isEnabled({ module: "shortcuts" });

  const close = () => {
    setOpen(false);
    ShellDialogChannel.close("shortcuts");
  };

  if (!open) return null;

  const mod = formatModKey(isMac);
  const modSep = isMac ? "" : "+";
  const anyPageCapability =
    caps &&
    (caps.hasPageSearch ||
      caps.hasTablist ||
      caps.hasRows ||
      caps.hasSwitcher ||
      caps.hasNewButton ||
      caps.hasPeriodSteps);

  return (
    <div
      data-shortcuts-modal
      className="shell-modal-scrim print-hidden"
      onClick={close}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Tastatursnarveier"
        className="palette-dialog relative w-full max-w-[920px] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-4 px-5 py-4 border-b border-[color:var(--border)]">
          <div className="min-w-0">
            <h2 className="panel-title">Tastatursnarveier</h2>
            <p className="mono text-[12px] text-ink-3 mt-0.5">
              Vises for {isMac ? "macOS (⌘)" : "Windows / Linux (Ctrl)"}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={close}
            aria-label="Lukk tastatursnarveier"
            className="inline-flex items-center justify-center w-9 h-9 rounded-[10px] border border-[color:var(--border)] text-ink-2 hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] hover:text-ink-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" strokeWidth={1.5} />
          </button>
        </div>

        {/* Dynamic 3-column body */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 p-5 max-h-[72vh] overflow-y-auto">
          {/* Column 1: AI & søk */}
          <section className="flex flex-col gap-3 min-w-0">
            <div className="label-caps">AI & søk</div>
            <div className="flex flex-col gap-2.5 text-[13px] text-ink-2">
              <div className="shortcuts-modal-row">
                <span>Åpne søkepalett</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>{mod}{modSep}K</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>Åpne Spør-panel (overfør tekst)</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>{mod}{modSep}J</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>Spør med aktiv side / rad</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>{mod}{modSep}⇧J</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>Smart søk (sidefelt først, ellers palett)</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>/</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>Skjul / vis sidemeny</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>{mod}{modSep}B</KeyCap>
                  <span className="text-ink-3">/</span>
                  <KeyCap>[</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>Vis / skjul snarveier</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>?</KeyCap>
                  <span className="text-ink-3">/</span>
                  <KeyCap>{mod}{modSep}/</KeyCap>
                </span>
              </div>
              <div className="shortcuts-modal-row">
                <span>4-stegs Esc (dialog → g → søk → rad)</span>
                <span className="shortcuts-modal-keys">
                  <KeyCap>Esc</KeyCap>
                </span>
              </div>
            </div>
          </section>

          {/* Column 2: På denne siden (read dynamically from DOM attributes) */}
          <section className="flex flex-col gap-3 min-w-0 lg:border-l lg:border-[color:var(--border)] lg:pl-6">
            <div className="label-caps">På denne siden</div>
            {anyPageCapability && caps ? (
              <div className="flex flex-col gap-2.5 text-[13px] text-ink-2">
                {caps.hasPageSearch && (
                  <div className="shortcuts-modal-row">
                    <span>Fokuser sidesøk</span>
                    <span className="shortcuts-modal-keys">
                      <KeyCap>/</KeyCap>
                    </span>
                  </div>
                )}
                {caps.hasTablist && (
                  <>
                    <div className="shortcuts-modal-row">
                      <span>Bytt fane (1–{Math.min(9, caps.tabCount)})</span>
                      <span className="shortcuts-modal-keys">
                        <KeyCap>1</KeyCap>
                        <span className="text-ink-3">–</span>
                        <KeyCap>{Math.min(9, caps.tabCount)}</KeyCap>
                      </span>
                    </div>
                    <div className="shortcuts-modal-row">
                      <span>Forrige / neste fane</span>
                      <span className="shortcuts-modal-keys">
                        <KeyCap>h</KeyCap>
                        <KeyCap>l</KeyCap>
                      </span>
                    </div>
                  </>
                )}
                {caps.hasRows && (
                  <>
                    <div className="shortcuts-modal-row">
                      <span>Flytt radmarkering ({caps.rowCount} rader)</span>
                      <span className="shortcuts-modal-keys">
                        <KeyCap>j</KeyCap>
                        <KeyCap>k</KeyCap>
                      </span>
                    </div>
                    <div className="shortcuts-modal-row">
                      <span>Åpne markert rad / ny fane</span>
                      <span className="shortcuts-modal-keys">
                        <KeyCap>Enter</KeyCap>
                        <KeyCap>o</KeyCap>
                      </span>
                    </div>
                    {caps.hasRowCheckbox && (
                      <div className="shortcuts-modal-row">
                        <span>Kryss av markert rad</span>
                        <span className="shortcuts-modal-keys">
                          <KeyCap>x</KeyCap>
                        </span>
                      </div>
                    )}
                    <div className="shortcuts-modal-row">
                      <span>Spør AI om markert rad</span>
                      <span className="shortcuts-modal-keys">
                        <KeyCap>a</KeyCap>
                      </span>
                    </div>
                  </>
                )}
                {caps.hasSwitcher && (
                  <div className="shortcuts-modal-row">
                    <span>Fokuser velger</span>
                    <span className="shortcuts-modal-keys">
                      <KeyCap>s</KeyCap>
                    </span>
                  </div>
                )}
                {caps.hasNewButton && (
                  <div className="shortcuts-modal-row">
                    <span>{caps.newButtonLabel || "Opprett ny"}</span>
                    <span className="shortcuts-modal-keys">
                      <KeyCap>n</KeyCap>
                    </span>
                  </div>
                )}
                {caps.hasPeriodSteps && (
                  <div className="shortcuts-modal-row">
                    <span>Forrige / neste periode</span>
                    <span className="shortcuts-modal-keys">
                      <KeyCap>Alt+←</KeyCap>
                      <KeyCap>Alt+→</KeyCap>
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-[13px] text-ink-3 leading-relaxed">
                Ingen ekstra sidekontroller oppdaget her. Bruk søkepaletten, Spør-panelet eller{" "}
                <kbd className="shortcut-kbd">g</kbd>-snarveier for å navigere.
              </p>
            )}
          </section>

          {/* Column 3: Gå til (filtered on active modules) */}
          <section className="flex flex-col gap-3 min-w-0 lg:border-l lg:border-[color:var(--border)] lg:pl-6">
            <div className="label-caps">Gå til (2s vindu)</div>
            <div className="flex flex-col gap-1.5 text-[13px] text-ink-2">
              {goItems.map((route) => (
                <button
                  key={route.key}
                  type="button"
                  onClick={() => {
                    close();
                    router.push(safeLocalUrl(route.href, "/"));
                  }}
                  className="shortcuts-go-row"
                >
                  <span className="text-left break-words min-w-0">
                    <span className="text-ink-1">{route.label}</span>{" "}
                    <span className="mono text-[12px] text-ink-3">{route.href}</span>
                  </span>
                  <span className="shortcuts-modal-keys shrink-0">
                    <KeyCap>g</KeyCap>
                    <KeyCap>{route.key}</KeyCap>
                  </span>
                </button>
              ))}
            </div>
          </section>
        </div>

        {/* Footer with link to /shortcuts */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-t border-[color:var(--border)]">
          <span className="mono text-[12px] text-ink-3">
            Trykk Esc eller ? for å lukke
          </span>
          {showShortcutsPageLink && (
            <Link
              href="/shortcuts"
              onClick={close}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] border border-[color:var(--border)] hover:border-[color:var(--primary)] hover:bg-[color:var(--primary-soft)] mono text-[12px] text-ink-1 no-underline"
            >
              <span>Alle snarveier & øvingssone</span>
              <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.5} />
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
