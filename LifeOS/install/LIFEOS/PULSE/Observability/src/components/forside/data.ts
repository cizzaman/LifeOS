/**
 * Fra svarene Pulse allerede gir, til det forsiden viser: én bunke med det som venter, og en liste over det som skjer.
 * Ren og uten DOM, så reglene kan prøves. Alt er tekst fra data og skrives ut som tekst.
 */

export type Merke = "venter" | "jobber" | "ok" | "ferdig" | "feil" | "av" | "sover";
export type Grunnlag = Array<[ord: string, verdi: string]>;
export interface Lenke {
  navn: string;
  href: string;
}

export interface Rad {
  id: string;
  merke: Merke;
  tekst: string;
  hoyre: string;
  grunnlag: Grunnlag;
  lenke: Lenke | null;
}

export interface SvarValg {
  bokstav: string;
  tekst: string;
  anbefalt: boolean;
}

/** Det som kan gjøres med en sak. Hver av dem går til en rute som finnes fra før. */
export type Handling =
  | { slag: "godkjenning"; id: string; kanAngres: boolean }
  | { slag: "jobb"; navn: string }
  | { slag: "sporsmal"; tracker: string; nummer: number; valg: SvarValg[] }
  | { slag: "forslag"; id: string; tekst: string; antall: number };

export interface Sak extends Rad {
  /** Lavest først: det som utløper eller har stoppet, før det som kan vente. */
  rang: number;
  tid: number;
  handling: Handling | null;
}

// ── Svarene fra Pulse, bare feltene forsiden bruker ──

export interface Godkjenning {
  id: string;
  actionId: string;
  summary: string;
  payload?: Record<string, unknown>;
  requestedVia: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  hasUnrevealedSecret: boolean;
  secretLabel: string | null;
}
export interface Katalog {
  id: string;
  title: string;
  description: string;
  reversible?: boolean;
}
export interface Kjoring {
  job_name: string;
  executor: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  duration_ms: number | null;
  summary: string | null;
}
export interface Jobb {
  id: string;
  title: string;
  executor: string;
  cadence: string;
  enabled?: boolean;
  lastRun?: string;
  nextRun?: string;
  scheduleError?: string;
}
export interface Maal {
  slug: string;
  title: string;
  status: string;
  updatedAt: string;
  openQuestions: Array<{ number: number; question: string; resolved: boolean; options: Array<{ letter: string; text: string; recommended: boolean }> }>;
  awaitingApproval?: Array<{ week: string; app: string; branch: string; finding: string; status: string }>;
}
export interface Oppgave {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceKind: string;
  title: string;
  importance: string;
  status: string;
  submittedAt: string | null;
  doneAt: string | null;
  url: string | null;
}
export interface Automasjon {
  id: string;
  name: string;
  enabled: boolean;
  pausedReason: string | null;
  consecutiveFailures: number;
  updatedAt: string;
}
export interface Okt {
  active: boolean;
  sessionId: string;
  taskDescription: string;
  phaseStartedAt: number;
  algorithmStartedAt: number;
  currentPhase: string;
  progress: { done: number; total: number };
  completedAt?: number;
}

export interface Svar {
  godkjenninger: Godkjenning[];
  katalog: Katalog[];
  kjoringer: Kjoring[];
  jobber: Jobb[];
  maal: Maal[];
  oppgaver: Oppgave[];
  hypoteser: Array<{ slug: string; claim: string; expires_in_days: number | null; generated: string }>;
  automasjoner: Automasjon[];
  onskeko: { enabled: boolean; mode: string; waitingApprovalCount: number } | null;
  okter: Okt[];
  livet: { nextActions?: string[]; topGoals?: Array<{ id: string; text: string }> } | null;
  forbruk: {
    ts: string | null;
    subscription: { fiveHourPct: number | null; sevenDayPct: number | null };
    today: { totalTokens: number };
    week: { totalTokens: number };
    hasDaily: boolean;
  } | null;
}

export const TOMT: Svar = {
  godkjenninger: [], katalog: [], kjoringer: [], jobber: [], maal: [], oppgaver: [], hypoteser: [], automasjoner: [],
  onskeko: null, okter: [], livet: null, forbruk: null,
};

// ── Ord ──

const TALLORD = ["null", "én", "to", "tre", "fire", "fem", "seks", "sju", "åtte", "ni", "ti", "elleve", "tolv"];
export const antall = (n: number, en: string, flere: string, ett: "én" | "ett" = "én") => (n === 1 ? `${ett} ${en}` : `${TALLORD[n] ?? n} ${flere}`);
export const stor = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function klokke(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}.${String(d.getMinutes()).padStart(2, "0")}`;
}

const MIN = 60_000;
const TIME = 60 * MIN;
const DOGN = 24 * TIME;
const midnatt = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);

export function siden(ms: number, naa: number): string {
  if (!Number.isFinite(ms)) return "";
  const gaatt = naa - ms;
  if (gaatt < 2 * MIN) return "nå nettopp";
  if (gaatt < TIME) return `${Math.floor(gaatt / MIN)} min siden`;
  const dager = Math.round((midnatt(naa) - midnatt(ms)) / DOGN);
  if (dager === 0) return `kl. ${klokke(ms)}`;
  if (dager === 1) return "i går";
  return dager < 14 ? `${dager} dager siden` : `${Math.floor(dager / 7)} uker siden`;
}

export function igjen(ms: number, naa: number): string {
  const om = ms - naa;
  if (!Number.isFinite(om)) return "";
  if (om <= 0) return "utløpt";
  if (om < TIME) return `utløper om ${Math.max(1, Math.floor(om / MIN))} min`;
  if (om < 2 * DOGN) return `utløper om ${Math.floor(om / TIME)} t`;
  return `utløper om ${Math.floor(om / DOGN)} dager`;
}

const tid = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
const naar = (iso: string | null | undefined, naa: number) => (Number.isFinite(tid(iso)) ? siden(tid(iso), naa) : "ukjent");

/** Markdown fra trackerne blir ren tekst: ingen stjerner, ingen kodetegn, og lenker blir navnet sitt. */
export const ren = (s: string) => s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();

/** Kortes ved et setningsskille, aldri midt i en setning. Hele teksten står når raden åpnes. */
export function kortTekst(s: string, maks = 140): string {
  const t = ren(s);
  if (t.length <= maks) return t;
  const slutt = [...t.slice(0, maks).matchAll(/[.?!:](?=\s)/g)].at(-1)?.index;
  return slutt && slutt > 20 ? t.slice(0, slutt + 1) : t;
}

const JOBBNAVN: Record<string, string> = {
  "assistant-heartbeat": "Assistentens puls",
  "assistant-tasks": "Assistentens oppgaver",
  "assistant-diary": "Assistentens dagbok",
  "assistant-growth": "Assistentens utvikling",
  "continuous-tasks-daily": "Daglig arbeid med målene",
  "cost-aggregation": "Kostnadstallene",
  "docs-portal-check": "Sjekk av dokumentasjonen",
  healthcheck: "Helsesjekken",
  "life-morning-brief": "Morgenoversikten",
  "memory-consolidation": "Rydding i minnet",
  "proposal-gc": "Rydding i forslagene",
  "runtime-backup": "Sikkerhetskopien",
  "runtime-prune": "Rydding i loggene",
};
/** Navnet i konfigurasjonen er internt og står bak raden. Ukjente jobber får navnet sitt uten bindestreker. */
export const jobbNavn = (navn: string) => JOBBNAVN[navn] ?? stor(navn.replace(/[-_.]+/g, " ").trim());

const UKEDAG = ["søndag", "mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag"];
export function takt(cadence: string): string {
  const m = cadence.trim();
  const hver = /^every (\d+)([mh])$/.exec(m);
  if (hver) return hver[1] === "1" ? (hver[2] === "m" ? "hvert minutt" : "hver time") : `hver ${hver[1]}. ${hver[2] === "m" ? "minutt" : "time"}`;
  const daglig = /^daily (\d+):(\d+)$/.exec(m);
  if (daglig) return `hver dag kl. ${daglig[1]}.${daglig[2]}`;
  const ukentlig = /^weekly \(dow (\d)\) (\d+):(\d+)$/.exec(m);
  if (ukentlig) return `hver ${UKEDAG[Number(ukentlig[1])] ?? "uke"} kl. ${ukentlig[2]}.${ukentlig[3]}`;
  return (
    ({ "every minute": "hvert minutt", hourly: "hver time", daily: "hver dag", weekly: "hver uke", "systemd timer": "fast tid", "inactive timer": "av", "invalid schedule": "ugyldig tid" } as Record<string, string>)[m] ?? m
  );
}

const VIA: Record<string, string> = { mcp: "en agent (MCP)", automation: "en automasjon", ask: "Spør", "ask-rules": "skrivelinjen", http: "Pulse", token: "et program" };
const feilet = (status: string) => status === "error" || status === "timeout";

/** Den nyeste kjøringen av hver jobb. Listen fra Pulse er sortert med den nyeste først. */
export function sisteKjoringer(kjoringer: Kjoring[]): Map<string, Kjoring> {
  const siste = new Map<string, Kjoring>();
  for (const k of kjoringer) if (!siste.has(k.job_name)) siste.set(k.job_name, k);
  return siste;
}

const kjoringGrunnlag = (k: Kjoring, naa: number): Grunnlag => [
  ["Navn", k.job_name],
  ["Startet", naar(k.started_at, naa)],
  ...(k.duration_ms !== null ? [["Varte", k.duration_ms < 1000 ? "under ett sekund" : k.duration_ms < 90_000 ? `${Math.round(k.duration_ms / 1000)} sekunder` : `${Math.round(k.duration_ms / MIN)} minutter`] as [string, string]] : []),
  ...(k.summary ? [["Melding", k.summary] as [string, string]] : []),
];

// Den samme regelen som på /approvals: verdien til et felt som kan være hemmelig, vises aldri.
const HEMMELIG = /token|secret|password|passwd|api_?key|key|cookie|authorization|verifier/i;
const FELT: Record<string, string> = { channel: "Kanal", title: "Tittel", message: "Tekst", module: "Modul", enabled: "Slått på", jobName: "Jobb", schedule: "Tid", name: "Navn", scope: "Tilgang" };
const innholdet = (payload: Record<string, unknown> | undefined): Grunnlag =>
  Object.entries(payload ?? {})
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v) && v !== "")
    .map(([navn, v]) => [FELT[navn] ?? stor(navn), HEMMELIG.test(navn) ? "skjult" : typeof v === "boolean" ? (v ? "ja" : "nei") : ren(String(v))]);

// ── Bunken som venter ──

export function venterPaaDeg(s: Svar, naa: number): Sak[] {
  const saker: Sak[] = [];
  const legg = (sak: Omit<Sak, "merke"> & { merke?: Merke }) => saker.push({ merke: "venter", ...sak });
  const katalog = new Map(s.katalog.map((k) => [k.id, k]));

  for (const g of s.godkjenninger) {
    const k = katalog.get(g.actionId);
    if (g.status === "pending") {
      legg({
        id: `godkjenning:${g.id}`, rang: 1, tid: tid(g.expiresAt), tekst: ren(g.summary), hoyre: igjen(tid(g.expiresAt), naa),
        grunnlag: [...innholdet(g.payload), ["Handling", k ? `${k.title}. ${k.description}` : g.actionId], ["Bedt om av", VIA[g.requestedVia] ?? g.requestedVia], ["Kom inn", naar(g.createdAt, naa)]],
        lenke: { navn: "Se alt om saken", href: "/approvals" },
        handling: { slag: "godkjenning", id: g.id, kanAngres: k?.reversible === true },
      });
    }
    if (g.hasUnrevealedSecret) {
      legg({
        id: `nokkel:${g.id}`, rang: 1, tid: naa, tekst: `Hent engangsnøkkelen «${g.secretLabel ?? k?.title ?? "uten navn"}»`, hoyre: "vises én gang",
        grunnlag: [["Hva", "Nøkkelen vises bare én gang, og slettes når du har sett den."]],
        lenke: { navn: "Hent nøkkelen", href: "/approvals?tab=handled" }, handling: null,
      });
    }
  }

  const pulseJobber = new Set(s.jobber.filter((j) => j.executor === "pulse").map((j) => j.id));
  for (const k of sisteKjoringer(s.kjoringer).values()) {
    if (!feilet(k.status)) continue;
    legg({
      id: `jobb:${k.job_name}`, rang: 2, tid: -tid(k.started_at), merke: "feil",
      tekst: `${jobbNavn(k.job_name)} ${k.status === "timeout" ? "ble ikke ferdig i tide" : "feilet"}`, hoyre: siden(tid(k.started_at), naa),
      grunnlag: kjoringGrunnlag(k, naa), lenke: { navn: "Se jobben", href: "/jobs" },
      handling: pulseJobber.has(k.job_name) ? { slag: "jobb", navn: k.job_name } : null,
    });
  }

  for (const m of s.maal) {
    if (m.status !== "active") continue;
    for (const q of m.openQuestions) {
      if (q.resolved) continue;
      const valg = q.options.map((o) => ({ bokstav: o.letter, tekst: ren(o.text.replace(/\(recommended\)\s*:?/i, "")), anbefalt: o.recommended }));
      legg({
        id: `sporsmal:${m.slug}:${q.number}`, rang: 3, tid: -tid(m.updatedAt), tekst: kortTekst(q.question), hoyre: valg.some((v) => v.anbefalt) ? "har et anbefalt svar" : "spørsmål",
        grunnlag: [...(kortTekst(q.question) === ren(q.question) ? [] : [["Hele spørsmålet", ren(q.question)] as [string, string]]), ["Gjelder", ren(m.title)]],
        lenke: { navn: "Se målet", href: "/harness" }, handling: { slag: "sporsmal", tracker: m.slug, nummer: q.number, valg },
      });
    }
    for (const g of m.awaitingApproval ?? []) {
      if (/merged|slått sammen|ferdig|done|avvist|rejected|lukket|closed/i.test(g.status)) continue;
      legg({
        id: `gren:${m.slug}:${g.app}:${g.branch}`, rang: 5, tid: -tid(m.updatedAt), tekst: `Se over endringen i ${ren(g.app) || "et repo"}`, hoyre: /(\d{1,2})\D*$/.test(g.week) ? `uke ${Number(/(\d{1,2})\D*$/.exec(g.week)![1])}` : "",
        grunnlag: [["Funnet", ren(g.finding) || "ikke beskrevet"], ["Gren", g.branch], ["Gjelder", ren(m.title)]],
        lenke: { navn: "Se målet", href: "/harness" }, handling: null,
      });
    }
  }

  for (const o of s.oppgaver) {
    if (o.sourceKind !== "wishes" || o.status !== "needs_answer") continue;
    legg({
      id: o.id, rang: 4, tid: -tid(o.submittedAt), tekst: `Svar på ønsket «${ren(o.title)}»`, hoyre: naar(o.submittedAt, naa),
      grunnlag: [["Hva", "Ønsket mangler et svar fra deg før noen kan begynne."]], lenke: { navn: "Svar på ønsket", href: o.url ?? "/wishes" }, handling: null,
    });
  }
  for (const a of s.automasjoner) {
    if (a.enabled || !a.pausedReason || a.consecutiveFailures < 1) continue;
    legg({
      id: `automasjon:${a.id}`, rang: 4, tid: -tid(a.updatedAt), merke: "feil", tekst: `Automasjonen «${ren(a.name)}» er satt på pause`, hoyre: naar(a.updatedAt, naa),
      grunnlag: [["Hvorfor", `Den feilet ${antall(a.consecutiveFailures, "gang", "ganger")} på rad.`]], lenke: { navn: "Se automasjonen", href: "/automations" }, handling: null,
    });
  }
  const ko = s.onskeko;
  if (ko?.enabled && ko.mode === "approval" && ko.waitingApprovalCount > 0) {
    legg({
      id: "onskeko", rang: 6, tid: 0, tekst: `Slipp ${antall(ko.waitingApprovalCount, "ønske", "ønsker", "ett")} til kodeagenten`, hoyre: "når du vil",
      grunnlag: [["Hva", "Kodeagenten begynner først når du har sagt ja til hvert ønske."]], lenke: { navn: "Se ønskene", href: "/wishes" }, handling: null,
    });
  }

  // Forslagene kommer i dusinvis. De er én sak, og viser det som utløper først.
  const forslag = [
    ...s.hypoteser.map((h) => ({ id: `hyp:${h.slug}`, tekst: ren(h.claim || h.slug), dager: h.expires_in_days ?? 999, laget: h.generated })),
    ...s.oppgaver.filter((o) => o.sourceKind === "upgrades" && o.status === "new").map((o) => ({ id: o.id.replace(/^upgrades:/, ""), tekst: ren(o.title), dager: 999, laget: o.submittedAt })),
  ].sort((a, b) => a.dager - b.dager);
  const forste = forslag[0];
  if (forste) {
    legg({
      id: "forslag", rang: 7, tid: 0, tekst: `Si ja eller nei til ${antall(forslag.length, "forslag", "forslag", "ett")} til forbedring`, hoyre: "når du vil",
      grunnlag: [["Laget", naar(forste.laget, naa)], ...(forste.dager < 999 ? [["Utløper", `om ${antall(forste.dager, "dag", "dager")}`] as [string, string]] : [])],
      lenke: { navn: "Se alle forslagene", href: "/upgrades" }, handling: { slag: "forslag", id: forste.id, tekst: forste.tekst, antall: forslag.length },
    });
  }

  return saker.sort((a, b) => a.rang - b.rang || (a.tid || 0) - (b.tid || 0));
}

// ── Det som skjer ──

const ARBEIDER_NAA = 5 * MIN;
export const arbeiderNaa = (o: Okt, naa: number) => o.active && naa - o.phaseStartedAt < ARBEIDER_NAA;

export function detSomSkjer(s: Svar, naa: number): Rad[] {
  const rader: Array<Rad & { tid: number }> = [];
  const doegn = (ms: number) => Number.isFinite(ms) && naa - ms < DOGN;

  for (const o of s.okter) {
    const naaJobber = arbeiderNaa(o, naa);
    if (!naaJobber && !(o.currentPhase === "COMPLETE" && doegn(o.completedAt ?? Number.NaN))) continue;
    const { done, total } = o.progress;
    rader.push({
      id: `okt:${o.sessionId}`, merke: naaJobber ? "jobber" : "ferdig", tekst: naaJobber ? ren(o.taskDescription) : `Ferdig: ${ren(o.taskDescription)}`,
      hoyre: naaJobber ? "arbeider nå" : siden(o.completedAt ?? Number.NaN, naa), tid: naaJobber ? Number.POSITIVE_INFINITY : (o.completedAt ?? 0),
      grunnlag: [["Fremdrift", total > 0 ? `${done} av ${total} punkter er ferdige` : "uten punkter å følge"], ["Startet", siden(o.algorithmStartedAt, naa)]],
      lenke: { navn: "Se økten", href: "/agents" },
    });
  }
  for (const k of sisteKjoringer(s.kjoringer).values()) {
    // En jobb som feilet, står i bunken som venter. Den skal ikke stå to steder.
    if (feilet(k.status) || !doegn(tid(k.started_at))) continue;
    rader.push({
      id: `jobb:${k.job_name}`, merke: k.status === "skipped" ? "av" : "ok", tekst: `${jobbNavn(k.job_name)} ${k.status === "skipped" ? "ble hoppet over" : "gikk bra"}`,
      hoyre: siden(tid(k.started_at), naa), tid: tid(k.started_at), grunnlag: kjoringGrunnlag(k, naa), lenke: { navn: "Se jobbene", href: "/jobs" },
    });
  }
  for (const g of s.godkjenninger) {
    if (!doegn(tid(g.decidedAt)) || !["approved", "rejected", "failed"].includes(g.status)) continue;
    const ord = g.status === "approved" ? "Godkjent" : g.status === "rejected" ? "Avvist" : "Godkjent, men feilet";
    rader.push({
      id: `svar:${g.id}`, merke: g.status === "failed" ? "feil" : "ok", tekst: `${ord}: ${ren(g.summary)}`, hoyre: siden(tid(g.decidedAt), naa), tid: tid(g.decidedAt),
      grunnlag: [["Bedt om av", VIA[g.requestedVia] ?? g.requestedVia]], lenke: { navn: "Se godkjenningene", href: "/approvals?tab=handled" },
    });
  }
  for (const o of s.oppgaver) {
    if (o.sourceKind !== "wishes" || o.status !== "done" || !doegn(tid(o.doneAt))) continue;
    rader.push({
      id: o.id, merke: "ferdig", tekst: `Ønsket «${ren(o.title)}» er gjort`, hoyre: siden(tid(o.doneAt), naa), tid: tid(o.doneAt),
      grunnlag: [["Meldt", naar(o.submittedAt, naa)]], lenke: { navn: "Se ønsket", href: o.url ?? "/wishes" },
    });
  }
  return rader.sort((a, b) => (b.tid === a.tid ? 0 : b.tid > a.tid ? 1 : -1)).map(({ tid: _tid, ...rad }) => rad);
}

export function setningen(saker: Sak[]): string {
  if (saker.length === 0) return "Ingenting venter på deg. Alt går som det skal.";
  const feil = saker.filter((s) => s.merke === "feil").length;
  const resten = feil > 0 ? `${stor(antall(feil, "av dem har feilet", "av dem har feilet"))}.` : "Resten går som det skal.";
  return `${stor(antall(saker.length, "ting venter", "ting venter"))} på deg. ${saker.length === 1 && feil === 1 ? "Den har feilet." : resten}`;
}

// ── Fanene ──

const KILDE: Record<string, string> = { wishes: "ønske", work: "arbeid", upgrades: "forbedring", harness: "mål i arbeid" };
const VIKTIG: Record<string, string> = { kritisk: "kritisk", viktig: "viktig", normal: "vanlig", lav: "lav" };

export function oppgaveRader(s: Svar, naa: number): Rad[] {
  // Arbeidslisten kaller et mål det samme som filen når filen ikke har en overskrift. Tittelen står i målet selv.
  const titler = new Map(s.maal.map((m) => [`harness:${m.slug}`, m.title]));
  return s.oppgaver
    .filter((o) => o.status === "in_progress" || (o.status === "new" && o.sourceKind !== "upgrades"))
    .map((o): Rad => ({
      id: o.id, merke: o.status === "in_progress" ? "jobber" : "sover", tekst: ren(titler.get(o.id) ?? o.title), hoyre: KILDE[o.sourceKind] ?? o.sourceName,
      grunnlag: [["Tilstand", o.status === "in_progress" ? "i arbeid" : "ikke begynt"], ["Viktighet", VIKTIG[o.importance] ?? o.importance], ...(o.submittedAt ? [["Meldt", naar(o.submittedAt, naa)] as [string, string]] : [])],
      lenke: { navn: o.sourceKind === "remote" ? "Åpne oppgaven" : "Åpne der den hører til", href: o.url ?? "/worklist" },
    }))
    .sort((a, b) => Number(b.merke === "jobber") - Number(a.merke === "jobber"));
}

export function maalRader(s: Svar): Rad[] {
  const steg = (s.livet?.nextActions ?? []).map((t, i): Rad => ({ id: `steg:${i}`, merke: "jobber", tekst: kortTekst(t), hoyre: "neste steg", grunnlag: kortTekst(t) === ren(t) ? [] : [["Hele steget", ren(t)]], lenke: { navn: "Se tilstanden nå", href: "/life" } }));
  const maal = (s.livet?.topGoals ?? []).map((g): Rad => ({ id: `maal:${g.id}`, merke: "sover", tekst: kortTekst(g.text), hoyre: "mål", grunnlag: kortTekst(g.text) === ren(g.text) ? [] : [["Hele målet", ren(g.text)]], lenke: { navn: "Følg målet i TELOS", href: `/telos/item?id=${encodeURIComponent(g.id)}` } }));
  return [...steg, ...maal];
}

export function jobbRader(s: Svar, naa: number): Rad[] {
  const siste = sisteKjoringer(s.kjoringer);
  const STEDET: Record<string, string> = { pulse: "Pulse", systemd: "maskinen", local: "maskinen", arbol: "skyen", hermes: "Hermes" };
  return s.jobber
    .filter((j) => j.enabled !== false || j.scheduleError)
    .map((j) => {
      const k = siste.get(j.id);
      const merke: Merke = j.scheduleError || (k && feilet(k.status)) ? "feil" : k ? "ok" : "sover";
      const ord = merke === "feil" ? "feilet sist" : merke === "ok" ? "gikk bra sist" : "ingen kjøring å vise";
      return {
        id: `plan:${j.id}`, merke, tekst: jobbNavn(j.title), hoyre: takt(j.cadence),
        grunnlag: [["Tilstand", ord], ["Navn", j.id], ["Kjører på", STEDET[j.executor] ?? j.executor], ["Sist", naar(k?.started_at ?? j.lastRun, naa)], ...(j.nextRun ? [["Neste", `kl. ${klokke(tid(j.nextRun))}`] as [string, string]] : []), ...(j.scheduleError ? [["Feil", j.scheduleError] as [string, string]] : [])] as Grunnlag,
        lenke: { navn: "Se kjøringene", href: "/jobs" },
      };
    })
    .sort((a, b) => Number(b.merke === "feil") - Number(a.merke === "feil"));
}
