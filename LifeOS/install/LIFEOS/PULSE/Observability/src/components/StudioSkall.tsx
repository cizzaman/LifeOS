"use client";

/**
 * Skallet i den nye visningen: toppfeltet, og valgene Pulse legger i «Innstillinger» ved siden av settets egne.
 * Sidemenyen er den samme som før (AppHeader), men hentes med «Meny», tasten [ eller Ctrl/⌘+B.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { findManifestEntry } from "@/lib/nav-manifest";
import { openPalette, toggleSidebar } from "@/lib/palette/events";
import { detectIsMac, formatModKey } from "@/lib/shortcuts/kit";
import { THEMES, setTheme, syncStoredTheme, watchIcons, watchStudio, type Theme } from "@/lib/theme";
import { meldRader, useVisning } from "@/lib/visning";

// Studio.valg legger til en linje per kall, så de meldes inn én gang selv om React monterer på nytt.
let meldtInn = false;
let privatEndret: (skjul: boolean) => void = () => {};

/** Studio.valg melder det lagrede svaret med en gang. themeScript har allerede satt det på siden, så det hoppes over. */
function etterForste(ved: (verdi: string) => void) {
  let forste = true;
  return (verdi: string) => {
    if (!forste) ved(verdi);
    forste = false;
  };
}

function meldInnValg() {
  const studio = window.Studio;
  if (!studio || meldtInn) return;
  meldtInn = true;
  studio.valg(
    "pulse",
    {
      id: "farger",
      navn: "Eldre tema",
      valg: [["studio", "Utseendet over"], ...THEMES.map((t): [string, string] => [t.id, t.altLabel])],
      hint: "De seks temaene fra før. Gjelder i den nye visningen.",
    },
    // Panelet har lagret svaret. «studio» er ikke et tema, men beskjeden om å følge utseendet over.
    etterForste((verdi) => (verdi === "studio" ? syncStoredTheme() : setTheme(verdi as Theme))),
  );
  studio.valg(
    "pulse",
    {
      id: "rader",
      navn: "Rader på forsiden",
      valg: [["3", "Tre"], ["5", "Fem"], ["7", "Sju"]],
      hint: "Hvor mange som vises før «Vis alt».",
    },
    etterForste(meldRader),
  );
  studio.valg(
    "pulse",
    {
      id: "privat",
      navn: "Private tekster",
      valg: [["vis", "Vis"], ["skjul", "Skjul"]],
      hint: "Gjør navn, mål og tall uleselige når andre ser på skjermen.",
    },
    etterForste((verdi) => privatEndret(verdi === "skjul")),
  );
}

export default function StudioSkall() {
  const ny = useVisning() === "ny";
  const pathname = usePathname() || "/";
  const { observerMode, toggleObserverMode } = useObserverMode();
  const observer = useRef(observerMode);
  const [sokTast, setSokTast] = useState("Ctrl K");

  useEffect(() => {
    if (detectIsMac()) setSokTast(`${formatModKey(true)}K`);
    // Linjen for private tekster leser denne nøkkelen, og Observer-modus kan også være slått på fra menyen eller søket.
    meldInnValg();
    syncStoredTheme();
    const stopp = [watchStudio(), watchIcons()];
    return () => stopp.forEach((f) => f());
  }, []);

  useEffect(() => {
    observer.current = observerMode;
    privatEndret = (skjul) => {
      if (skjul !== observer.current) toggleObserverMode();
    };
    try {
      localStorage.setItem("studio_pulse_privat", observerMode ? "skjul" : "vis");
    } catch {
      /* privat modus: valget varer så lenge siden er åpen */
    }
  }, [observerMode, toggleObserverMode]);

  if (!ny) return null;
  // En underside uten eget navn i menyen heter det samme som siden den hører til.
  const funnet = pathname === "/" ? null : findManifestEntry(pathname);
  const side = funnet && "parentHref" in funnet && funnet.parentHref ? findManifestEntry(funnet.parentHref) : funnet;
  const navn = side ? ("labelNb" in side ? side.labelNb : side.label) : null;

  return (
    <header className="studio shell-topp print-hidden">
      <div className="st-topp">
        <Link className="st-navn" href="/" title="Til forsiden">
          Pulse
        </Link>
        {navn && <span>{navn}</span>}
        <span className="st-hoyre">
          <button type="button" className="st-knapp stille" onClick={() => toggleSidebar()}>
            Meny <kbd>[</kbd>
          </button>
          <button type="button" className="st-knapp stille" onClick={() => openPalette(null)}>
            Søk <kbd>{sokTast}</kbd>
          </button>
          <button type="button" className="st-knapp stille" data-innstillinger="">
            <i className="st-palett" aria-hidden="true" /> Innstillinger <kbd>,</kbd>
          </button>
        </span>
      </div>
    </header>
  );
}
