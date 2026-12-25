// Det public/studio/studio.js legger på window. Filen lages av bygg.py i settet og skal ikke endres her.
interface StudioValgt {
  stil: string;
  base: "auto" | "mork" | "lys";
  plass: "oppe" | "nede";
  str: "vanlig" | "stor";
  /** Det som vises nå, når base er «auto». */
  vist: "mork" | "lys";
}

interface StudioLinje {
  id: string;
  navn: string;
  valg: Array<[verdi: string, navn: string]>;
  hint?: string;
  standard?: string;
}

interface Window {
  Studio?: {
    velg: (nytt: Partial<Omit<StudioValgt, "vist">>) => void;
    valg: (app: string, linje: StudioLinje, ved?: (verdi: string) => void) => () => string;
    apne: () => void;
    valgt: () => StudioValgt;
    ved: (lytter: (valgt: StudioValgt) => void) => () => void;
  };
}
