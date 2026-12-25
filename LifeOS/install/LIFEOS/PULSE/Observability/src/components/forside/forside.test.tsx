import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import App from "@/app/telos/_v7/app";
import { NY_PORT, themeScript } from "@/lib/theme-script";
import { isLoopbackHostHeader } from "../../../../lib/host-guard";
import Forside from "./Forside";
import { TOMT, detSomSkjer, kortTekst, setningen, venterPaaDeg, type Svar } from "./data";

const NAA = Date.parse("2026-12-24T08:00:00Z");
const iso = (timer: number) => new Date(NAA + timer * 3_600_000).toISOString();

const svar: Svar = {
  ...TOMT,
  katalog: [{ id: "varsle", title: "Send varsel", description: "Sender et varsel.", reversible: false }],
  godkjenninger: [
    { id: "a", actionId: "varsle", summary: "Send et varsel til Kari", requestedVia: "mcp", status: "pending", expiresAt: iso(30), createdAt: iso(-1), decidedAt: null, hasUnrevealedSecret: false, secretLabel: null },
    { id: "b", actionId: "varsle", summary: "Send et varsel til Ola", requestedVia: "mcp", status: "pending", expiresAt: iso(3), createdAt: iso(-2), decidedAt: null, hasUnrevealedSecret: false, secretLabel: null },
    { id: "c", actionId: "varsle", summary: "Gammel sak", requestedVia: "mcp", status: "expired", expiresAt: iso(-3), createdAt: iso(-80), decidedAt: null, hasUnrevealedSecret: false, secretLabel: null },
  ],
  jobber: [{ id: "runtime-backup", title: "runtime-backup", executor: "pulse", cadence: "daily 03:00" }],
  kjoringer: [
    { job_name: "healthcheck", executor: "pulse", started_at: iso(-1), finished_at: null, status: "ok", duration_ms: 10, summary: null },
    { job_name: "healthcheck", executor: "pulse", started_at: iso(-2), finished_at: null, status: "error", duration_ms: 10, summary: null },
    { job_name: "runtime-backup", executor: "pulse", started_at: iso(-5), finished_at: null, status: "error", duration_ms: 10, summary: "disk full" },
  ],
  maal: [{ slug: "kutt", title: "Kutt", status: "active", updatedAt: iso(-4), openQuestions: [{ number: 2, question: "Skal **avtalen** sies opp?", resolved: false, options: [{ letter: "a", text: "(Recommended): Ja, i januar", recommended: true }, { letter: "b", text: "Nei", recommended: false }] }] }],
};

describe("bunken på forsiden", () => {
  test("har det som haster først, bare det som faktisk venter, og det anbefalte svaret", () => {
    const saker = venterPaaDeg(svar, NAA);
    expect(saker.map((s) => s.id)).toEqual(["godkjenning:b", "godkjenning:a", "jobb:runtime-backup", "sporsmal:kutt:2"]);
    // Ikke kjent som mulig å angre betyr at den spør én gang til.
    expect(saker[0]!.handling).toEqual({ slag: "godkjenning", id: "b", kanAngres: false });
    expect(saker[3]!.tekst).toBe("Skal avtalen sies opp?");
    expect(saker[3]!.handling).toMatchObject({ valg: [{ bokstav: "a", tekst: "Ja, i januar", anbefalt: true }, { bokstav: "b", anbefalt: false }] });
    expect(setningen(saker)).toBe("Fire ting venter på deg. Én av dem har feilet.");
    expect(setningen([])).toBe("Ingenting venter på deg. Alt går som det skal.");
  });

  test("en jobb som feilet, står bare i bunken, og teksten kuttes aldri midt i en setning", () => {
    expect(detSomSkjer(svar, NAA).map((r) => r.id)).toEqual(["jobb:healthcheck"]);
    expect(kortTekst(`En første setning som er lang nok. ${"ord ".repeat(60)}`)).toBe("En første setning som er lang nok.");
    expect(kortTekst("ord ".repeat(60).trim())).toBe("ord ".repeat(60).trim());
  });
});

describe("begge visningene svarer", () => {
  const ruter: any = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
  const tegn = (el: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={ruter}>{el}</AppRouterContext.Provider>);

  test("den nye har setningen, de to boksene, linjen og fem faner. Den gamle er TELOS", () => {
    const ny = tegn(<Forside />);
    for (const del of ["st-setning", "Venter på deg", "Det som skjer", "st-linje"]) expect(ny).toContain(del);
    expect(ny.match(/role="tab"/g)).toHaveLength(5);
    expect(tegn(<App />)).toContain("telos-loading");
  });

  const ekte = { document: globalThis.document, localStorage: globalThis.localStorage, location: globalThis.location };
  afterEach(() => void Object.assign(globalThis, ekte));

  function kjorForTegning(port: string, lagret: Record<string, string>): Record<string, string | null> {
    const attr: Record<string, string | null> = { "data-stil": "fosfor", "data-base": "mork" };
    const rot = {
      setAttribute: (n: string, v: string) => (attr[n] = v), removeAttribute: (n: string) => delete attr[n], getAttribute: (n: string) => attr[n] ?? null,
      classList: { toggle: (n: string, paa: boolean) => (attr[`klasse-${n}`] = paa ? "ja" : "nei") }, style: {},
    };
    Object.assign(globalThis, { location: { protocol: "https:", hostname: "pulse.test", port }, document: { documentElement: rot, querySelector: () => null, querySelectorAll: () => [], createElement: () => rot, head: null }, localStorage: { getItem: (n: string) => lagret[n] ?? null, setItem() {} } });
    new Function(themeScript())();
    return attr;
  }

  test("adressen avgjør før siden tegnes, og det gamle temaet røres ikke av den nye visningen", () => {
    const ny = kjorForTegning(NY_PORT, { "shell-theme": "light-pink" });
    expect(ny).toMatchObject({ "data-visning": "ny", "klasse-dark": "ja", lang: "nb", "data-gammel": "https://pulse.test:31337" });
    expect(ny["data-theme"]).toBeUndefined();
    expect(kjorForTegning(NY_PORT, { studio_pulse_farger: "paper-light" })).toMatchObject({ "data-visning": "ny", "data-theme": "paper-light", "klasse-dark": "nei" });
    // Den gamle er styrende på alle andre adresser, også når nettleseren husker det gamle valget «ny».
    for (const port of ["31337", "", "3000"]) {
      const gammel = kjorForTegning(port, { studio_pulse_visning: "ny" });
      expect(gammel).toMatchObject({ "data-visning": "gammel", "data-theme": "light-green", "klasse-dark": "nei", lang: "en" });
      expect(gammel["data-gammel"]).toBeUndefined();
    }
    expect(kjorForTegning("31337", { "shell-theme": "light-pink" })).toMatchObject({ "data-theme": "light-pink" });
  });

  test("tjeneren godtar porten til den nye visningen på vertsnavnet den alt stoler på, og ingen andre", () => {
    expect(isLoopbackHostHeader(`127.0.0.1:${NY_PORT}`, 31337)).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:31339", 31337)).toBe(false);
    expect(isLoopbackHostHeader(`ond.example:${NY_PORT}`, 31337)).toBe(false);
  });
});
