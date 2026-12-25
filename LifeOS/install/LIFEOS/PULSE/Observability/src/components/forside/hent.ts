"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { TOMT, type Svar } from "./data";

/**
 * Bare lesinger, og bare fra ruter som finnes. /api/usage/limits og /api/upgrades er utelatt med vilje: den første henter
 * nye tall utenfra, og den andre rydder i køen. Forsiden skal ikke gjøre noe av seg selv.
 */
const KILDER: Array<{ felt: keyof Svar; navn: string; url: string; les: (j: any) => unknown }> = [
  { felt: "godkjenninger", navn: "godkjenningene", url: "/api/approvals?limit=100", les: (j) => j.approvals },
  { felt: "katalog", navn: "godkjenningene", url: "/api/approvals/actions", les: (j) => j.actions },
  { felt: "kjoringer", navn: "jobbene", url: "/api/jobs/runs?days=2&limit=500", les: (j) => j.runs },
  { felt: "jobber", navn: "jobbene", url: "/api/jobs", les: (j) => j.jobs },
  { felt: "maal", navn: "målene", url: "/api/harness", les: (j) => j.tasks },
  { felt: "oppgaver", navn: "oppgavene", url: "/api/worklist?status=all", les: (j) => j.tasks },
  { felt: "hypoteser", navn: "forslagene", url: "/api/hypotheses", les: (j) => j.hypotheses },
  { felt: "automasjoner", navn: "automasjonene", url: "/api/automations", les: (j) => j.automations },
  { felt: "onskeko", navn: "ønskene", url: "/api/wishes/queue", les: (j) => j },
  { felt: "okter", navn: "øktene", url: "/api/algorithm", les: (j) => j.algorithms },
  { felt: "livet", navn: "målene", url: "/api/life/home", les: (j) => j },
  { felt: "forbruk", navn: "forbruket", url: "/api/usage", les: (j) => j },
];
const HVERT = 60_000;

export interface Forsidedata {
  svar: Svar;
  /** Når det sist ble hentet noe. Null til det første svaret er her. */
  hentet: number | null;
  /** Kildene som ikke svarte sist. Det gamle står igjen i svar. */
  mangler: string[];
  hentNaa: () => Promise<void>;
}

export function useForside(): Forsidedata {
  const [svar, setSvar] = useState<Svar>(TOMT);
  const [hentet, setHentet] = useState<number | null>(null);
  const [mangler, setMangler] = useState<string[]>([]);
  const lever = useRef(true);

  const hentNaa = useCallback(async () => {
    const nytt: Partial<Record<keyof Svar, unknown>> = {};
    const feil = new Set<string>();
    await Promise.all(
      KILDER.map(async ({ felt, navn, url, les }) => {
        try {
          const r = await fetch(url, { cache: "no-store" });
          // 404 betyr at modulen er slått av i PULSE.toml. Da finnes det ikke noe å vise, og det er ikke en feil.
          if (r.status === 404) nytt[felt] = TOMT[felt];
          else if (!r.ok) feil.add(navn);
          else {
            const verdi = les(await r.json());
            nytt[felt] = Array.isArray(TOMT[felt]) && !Array.isArray(verdi) ? [] : (verdi ?? null);
          }
        } catch {
          feil.add(navn);
        }
      }),
    );
    if (!lever.current) return;
    setSvar((for_) => ({ ...for_, ...(nytt as Partial<Svar>) }));
    setMangler([...feil]);
    if (Object.keys(nytt).length > 0) setHentet(Date.now());
  }, []);

  useEffect(() => {
    lever.current = true;
    void hentNaa();
    const hvisSynlig = () => {
      if (!document.hidden) void hentNaa();
    };
    const klokken = window.setInterval(hvisSynlig, HVERT);
    document.addEventListener("visibilitychange", hvisSynlig);
    return () => {
      lever.current = false;
      window.clearInterval(klokken);
      document.removeEventListener("visibilitychange", hvisSynlig);
    };
  }, [hentNaa]);

  return { svar, hentet, mangler, hentNaa };
}

/** Et trykk fra ham. Svarer med feilteksten fra Pulse, eller null når det gikk bra. */
export async function send(url: string, kropp: Record<string, unknown> = {}): Promise<{ feil: string | null; data: any }> {
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(kropp) });
    const data = await r.json().catch(() => null);
    if (r.ok) return { feil: null, data };
    return { feil: data?.message || data?.reason || `Pulse svarte ${r.status}.`, data };
  } catch {
    return { feil: "Fikk ikke kontakt med Pulse.", data: null };
  }
}
