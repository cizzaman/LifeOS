"use client";

/**
 * Forsiden i den nye visningen (docs/forside.md): setningen, det som venter, det som skjer, skrivelinjen og fem faner.
 * Utseendet er settet i public/studio. Detaljene ligger ett trykk unna, på raden eller på siden den hører til.
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { navGroups } from "@/lib/nav-manifest";
import { safeLocalUrl } from "@/lib/palette/search-kit";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { useRader } from "@/lib/visning";
import {
  antall,
  arbeiderNaa,
  detSomSkjer,
  jobbRader,
  klokke,
  maalRader,
  oppgaveRader,
  setningen,
  siden,
  stor,
  venterPaaDeg,
  type Grunnlag,
  type Lenke,
  type Rad,
  type Sak,
  type Svar,
} from "./data";
import { send, useForside } from "./hent";
import { Skrivelinje } from "./Skrivelinje";

const I_FANEN = 7;

const lenkeHref = (href: string) => (href.startsWith("https://") ? href : safeLocalUrl(href, "/"));

function Lenkeknapp({ lenke }: { lenke: Lenke }) {
  const href = lenkeHref(lenke.href);
  return href.startsWith("https://") ? (
    <a className="st-knapp" href={href} rel="noopener noreferrer" target="_blank">
      {lenke.navn}
    </a>
  ) : (
    <Link className="st-knapp" href={href}>
      {lenke.navn}
    </Link>
  );
}

function Detaljer({ grunnlag }: { grunnlag: Grunnlag }) {
  if (grunnlag.length === 0) return null;
  return (
    <dl data-sensitive>
      {grunnlag.map(([ord, verdi], i) => (
        <div key={i} style={{ display: "contents" }}>
          <dt>{ord}</dt>
          <dd>{verdi}</dd>
        </div>
      ))}
    </dl>
  );
}

/** En rad som åpner seg på stedet. Bare én er åpen om gangen, så det er høyst én hovedknapp på siden. */
function Apenrad({ rad, apen, velg, children }: { rad: Rad; apen: boolean; velg: (id: string | null) => void; children?: ReactNode }) {
  return (
    <details className="st-dypp" open={apen} data-shortcut-row="" data-shortcut-label={rad.tekst} data-shortcut-id={rad.id}>
      <summary
        className="st-rad"
        onClick={(e) => {
          e.preventDefault();
          velg(apen ? null : rad.id);
        }}
      >
        <i className={`st-merke ${rad.merke}`} aria-hidden="true" />
        <span data-sensitive>{rad.tekst}</span>
        <span>{rad.hoyre}</span>
      </summary>
      {apen && (
        <div className="forside-sak">
          {children ?? (
            <>
              <Detaljer grunnlag={rad.grunnlag} />
              {rad.lenke && (
                <div className="st-knapper">
                  <Lenkeknapp lenke={rad.lenke} />
                </div>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}

function Boks({ navn, rader, hoyst, tomt, vis }: { navn: string; rader: Rad[]; hoyst: number; tomt: string; vis: (rad: Rad) => ReactNode }) {
  const [alle, setAlle] = useState(false);
  const id = useId();
  const synlige = alle ? rader : rader.slice(0, hoyst);
  return (
    <section className="st-boks" aria-labelledby={id}>
      <header>
        <span id={id}>{navn}</span>
        {rader.length > hoyst && (
          <button type="button" aria-expanded={alle} onClick={() => setAlle(!alle)}>
            {alle ? "Vis færre" : `Vis alt (${rader.length})`}
          </button>
        )}
      </header>
      {synlige.map(vis)}
      {rader.length === 0 && <p className="st-tomt">{tomt}</p>}
    </section>
  );
}

/** Knappen gjør noe først når han har trykket. Det som ikke kan angres, spør én gang til på samme sted. */
function Knapp({ navn, sporsmal, hoved, opptatt, trykk }: { navn: string; sporsmal?: string; hoved?: boolean; opptatt: boolean; trykk: () => void }) {
  const [spor, setSpor] = useState(false);
  if (spor) {
    return (
      <span className="st-knapper" role="group" aria-label={sporsmal}>
        <span className="st-dempet">{sporsmal}</span>
        <button type="button" className={`st-knapp${hoved ? " hoved" : ""}`} disabled={opptatt} onClick={trykk} autoFocus>
          Ja, {navn.toLowerCase()}
        </button>
        <button type="button" className="st-knapp stille" onClick={() => setSpor(false)}>
          Avbryt
        </button>
      </span>
    );
  }
  return (
    <button type="button" className={`st-knapp${hoved ? " hoved" : ""}`} disabled={opptatt} onClick={() => (sporsmal ? setSpor(true) : trykk())}>
      {navn}
    </button>
  );
}

/** Spørsmålene i CONTINUOUS har ingen rute som kan skrive svaret. Derfor kopieres kommandoen som gjør det i terminalen. */
function Sporsmal({ sak, si }: { sak: Sak; si: (t: string) => void }) {
  const h = sak.handling?.slag === "sporsmal" ? sak.handling : null;
  const [valgt, setValgt] = useState(h?.valg.find((v) => v.anbefalt)?.bokstav ?? h?.valg[0]?.bokstav ?? "");
  const navn = useId();
  if (!h || h.valg.length === 0) return null;
  const kommando = `bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts answer ${h.tracker} "${h.nummer}${valgt}"`;
  return (
    <>
      <fieldset className="forside-valg" data-sensitive>
        <legend className="st-dempet">Svarene</legend>
        {h.valg.map((v) => (
          <label key={v.bokstav}>
            <input type="radio" name={navn} checked={valgt === v.bokstav} onChange={() => setValgt(v.bokstav)} />
            <span>
              {v.tekst} {v.anbefalt && <span className="st-brikke aksent">anbefalt</span>}
            </span>
          </label>
        ))}
      </fieldset>
      <div className="st-knapper">
        <button
          type="button"
          className="st-knapp hoved"
          onClick={() =>
            navigator.clipboard.writeText(kommando).then(
              () => si("Svaret er kopiert. Lim det inn i terminalen, så er det lagret."),
              () => si(`Nettleseren lot meg ikke kopiere. Kjør dette i terminalen: ${kommando}`),
            )
          }
        >
          Kopier svaret til terminalen
        </button>
        {sak.lenke && <Lenkeknapp lenke={sak.lenke} />}
      </div>
    </>
  );
}

function SakInnhold({ sak, laast, si, ferdig }: { sak: Sak; laast: boolean; si: (t: string) => void; ferdig: () => Promise<void> }) {
  const [opptatt, setOpptatt] = useState(false);
  const [feil, setFeil] = useState<string | null>(null);
  const h = sak.handling;

  const gjor = async (url: string, kvittering: (data: any) => string) => {
    setOpptatt(true);
    setFeil(null);
    const svar = await send(url);
    setOpptatt(false);
    if (svar.feil) return setFeil(svar.feil);
    si(kvittering(svar.data));
    await ferdig();
  };

  return (
    <>
      {h?.slag === "forslag" && <p data-sensitive>{h.tekst}</p>}
      <Detaljer grunnlag={sak.grunnlag} />
      {feil && (
        <p className="st-feil" role="alert">
          {feil}
        </p>
      )}
      {h?.slag === "sporsmal" ? (
        <Sporsmal sak={sak} si={si} />
      ) : (
        <div className="st-knapper">
          {!laast && h?.slag === "godkjenning" && (
            <>
              <Knapp
                navn="Godkjenn" hoved opptatt={opptatt} sporsmal={h.kanAngres ? undefined : "Dette kan ikke angres."}
                trykk={() => void gjor(`/api/approvals/${encodeURIComponent(h.id)}/approve`, (d) => (d?.approval?.status === "failed" ? `Godkjent, men det feilet: ${d.approval.result?.message ?? "ukjent feil"}` : "Godkjent og gjort."))}
              />
              <Knapp navn="Avvis" opptatt={opptatt} sporsmal="Et avslag kan ikke angres." trykk={() => void gjor(`/api/approvals/${encodeURIComponent(h.id)}/reject`, () => "Avvist.")} />
            </>
          )}
          {!laast && h?.slag === "jobb" && (
            <Knapp
              navn="Kjør igjen" hoved opptatt={opptatt} sporsmal="Jobben kjøres på ordentlig nå."
              trykk={() => void gjor(`/api/jobs/${encodeURIComponent(h.navn)}/run`, (d) => (d?.status === "ok" ? "Jobben gikk bra denne gangen." : "Jobben feilet igjen."))}
            />
          )}
          {!laast && h?.slag === "forslag" && (
            <>
              <Knapp navn="Ja" hoved opptatt={opptatt} trykk={() => void gjor(`/api/upgrades/${encodeURIComponent(h.id)}/accept`, () => "Forslaget er godtatt.")} />
              <Knapp navn="Nei" opptatt={opptatt} sporsmal="Et avslag kan ikke angres." trykk={() => void gjor(`/api/upgrades/${encodeURIComponent(h.id)}/reject`, () => "Forslaget er avvist.")} />
            </>
          )}
          {sak.lenke && <Lenkeknapp lenke={sak.lenke} />}
          {laast && h && <span className="st-dempet">Lesemodus er på, så svarene er sperret.</span>}
        </div>
      )}
    </>
  );
}

function Radliste({ rader, tomt }: { rader: Rad[]; tomt: ReactNode }) {
  const [apen, setApen] = useState<string | null>(null);
  const [alle, setAlle] = useState(false);
  if (rader.length === 0) return <div className="st-boks st-tomt">{tomt}</div>;
  return (
    <div className="st-boks st-liste">
      {(alle ? rader : rader.slice(0, I_FANEN)).map((r) => (
        <Apenrad key={r.id} rad={r} apen={apen === r.id} velg={setApen} />
      ))}
      {rader.length > I_FANEN && (
        <button type="button" className="st-rad" aria-expanded={alle} onClick={() => setAlle(!alle)}>
          <i className="st-merke" style={{ visibility: "hidden" }} aria-hidden="true" />
          <span className="st-dempet">{alle ? "Vis færre" : `Vis alt (${rader.length})`}</span>
        </button>
      )}
    </div>
  );
}

function Kvote({ navn, prosent }: { navn: string; prosent: number | null }) {
  if (prosent === null) return null;
  const p = Math.max(0, Math.min(100, Math.round(prosent)));
  return (
    <div>
      <div className="st-rad">
        <i className={`st-merke ${p >= 95 ? "feil" : p >= 80 ? "jobber" : "ok"}`} aria-hidden="true" />
        <span>{navn}</span>
        <span>{p} % brukt</span>
      </div>
      <div className="forside-maaler">
        <div className="st-maaler" role="meter" aria-label={navn} aria-valuenow={p} aria-valuemin={0} aria-valuemax={100}>
          <i className={p >= 95 ? "tomt" : p >= 80 ? "lite" : undefined} style={{ width: `${p}%` }} />
        </div>
      </div>
    </div>
  );
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toLocaleString("nb-NO", { maximumFractionDigits: 1 })} mill.` : n >= 1000 ? `${Math.round(n / 1000).toLocaleString("nb-NO")} tusen` : String(n));

function Forbruk({ forbruk, naa }: { forbruk: Svar["forbruk"]; naa: number }) {
  const abo = forbruk?.subscription;
  if (!forbruk || (abo?.fiveHourPct == null && abo?.sevenDayPct == null && !forbruk.hasDaily)) {
    return (
      <div className="st-boks st-tomt">
        Ingen tall om forbruket er lest ennå. <Link href="/usage">Se siden for forbruk</Link>
      </div>
    );
  }
  return (
    <div className="st-boks st-liste" data-sensitive>
      <Kvote navn="Femtimerskvoten" prosent={abo?.fiveHourPct ?? null} />
      <Kvote navn="Ukekvoten" prosent={abo?.sevenDayPct ?? null} />
      {forbruk.hasDaily && (
        <div className="st-rad">
          <i className="st-merke av" aria-hidden="true" />
          <span>
            {tokens(forbruk.today.totalTokens)} tokens i dag, {tokens(forbruk.week.totalTokens)} de siste sju dagene
          </span>
        </div>
      )}
      <Link className="st-rad" href="/usage">
        <i className="st-merke" style={{ visibility: "hidden" }} aria-hidden="true" />
        <span className="st-dempet">Se modeller, kostnad og utvikling</span>
        <span>{forbruk.ts ? `lest ${siden(Date.parse(forbruk.ts), naa)}` : ""}</span>
      </Link>
    </div>
  );
}

function AlleSider() {
  const erPaa = useEnabledModules();
  return (
    <div className="st-boks forside-sider">
      {navGroups.map((g) => (
        <nav key={g.id} aria-label={g.labelNb}>
          <h3>{g.labelNb}</h3>
          {g.items.filter((s) => s.href !== "/" && erPaa(s)).map((s) => (
            <Link key={s.href} href={s.href}>
              <span>{s.labelNb}</span>
              {s.goKey && <kbd>g {s.goKey}</kbd>}
            </Link>
          ))}
        </nav>
      ))}
    </div>
  );
}

type Fane = "oppgaver" | "maal" | "jobber" | "forbruk" | "sider";

export default function Forside() {
  const { svar, hentet, mangler, hentNaa } = useForside();
  const { readOnly } = useObserverMode();
  const hoyst = useRader();
  const [apen, setApen] = useState<string | null>(null);
  const [fane, setFane] = useState<Fane>("oppgaver");
  const [kvittering, setKvittering] = useState<string | null>(null);
  const fanene = useRef<HTMLElement>(null);

  // Tiden regnes på nytt for hver henting. Før det finnes det ingen data å si noe om.
  const naa = hentet ?? 0;
  const { saker, skjer, oppgaver, maal, jobber } = useMemo(
    () => ({ saker: venterPaaDeg(svar, naa), skjer: detSomSkjer(svar, naa), oppgaver: oppgaveRader(svar, naa), maal: maalRader(svar), jobber: jobbRader(svar, naa) }),
    [svar, naa],
  );
  const iArbeid = svar.okter.filter((o) => arbeiderNaa(o, naa)).length;

  useEffect(() => {
    if (!kvittering) return;
    const t = window.setTimeout(() => setKvittering(null), 12_000);
    return () => window.clearTimeout(t);
  }, [kvittering]);

  const FANER: Array<{ id: Fane; navn: string; antall?: number; innhold: ReactNode }> = [
    { id: "oppgaver", navn: "Oppgaver", antall: oppgaver.length, innhold: <Radliste rader={oppgaver} tomt={<>Ingen åpne oppgaver. <Link href="/worklist">Se hele arbeidslisten</Link></>} /> },
    { id: "maal", navn: "Mål", innhold: <Radliste rader={maal} tomt={<>Ingen mål eller neste steg er skrevet ned. <Link href="/telos">Åpne TELOS</Link></>} /> },
    { id: "jobber", navn: "Jobber", innhold: <Radliste rader={jobber} tomt={<>Ingen planlagte jobber. <Link href="/jobs">Se jobbene</Link></>} /> },
    { id: "forbruk", navn: "Forbruk", innhold: <Forbruk forbruk={svar.forbruk} naa={naa} /> },
    { id: "sider", navn: "Alle sider", innhold: <AlleSider /> },
  ];

  const flytt = (steg: number) => {
    const i = (FANER.findIndex((f) => f.id === fane) + steg + FANER.length) % FANER.length;
    setFane(FANER[i]!.id);
    fanene.current?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus();
  };

  return (
    <div className="studio shell-forside">
      <div className="st-side">
        <h1 className="st-setning">
          {hentet ? setningen(saker) : "Et øyeblikk."}
          <small>
            {hentet ? `Hentet kl. ${klokke(hentet)}.${iArbeid > 0 ? ` ${stor(antall(iArbeid, "økt arbeider", "økter arbeider"))} nå.` : ""}` : "Henter det som venter og det som skjer."}
          </small>
        </h1>
        {hentet !== null && mangler.length > 0 && (
          <p className="st-feil" role="alert">
            Fikk ikke hentet {mangler.join(", ")}. Det som står om dem, er fra forrige gang.
          </p>
        )}
        <p className="forside-kvittering" role="status" hidden={!kvittering}>
          {kvittering}
        </p>
        <div className="st-to" aria-busy={hentet === null}>
          <Boks
            navn="Venter på deg" rader={saker} hoyst={hoyst} tomt={hentet ? "Ingenting akkurat nå." : "Henter."}
            vis={(r) => (
              <Apenrad key={r.id} rad={r} apen={apen === r.id} velg={setApen}>
                <SakInnhold sak={r as Sak} laast={readOnly} si={setKvittering} ferdig={hentNaa} />
              </Apenrad>
            )}
          />
          <Boks
            navn="Det som skjer" rader={skjer} hoyst={hoyst} tomt={hentet ? "Ingenting har skjedd det siste døgnet." : "Henter."}
            vis={(r) => <Apenrad key={r.id} rad={r} apen={apen === r.id} velg={setApen} />}
          />
        </div>
        <Skrivelinje endret={hentNaa} visSak={(id) => setApen(id)} />
        <nav
          ref={fanene} className="st-faner" role="tablist" aria-label="Mer"
          onKeyDown={(e) => {
            const steg = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
            if (!steg) return;
            e.preventDefault();
            flytt(steg);
          }}
        >
          {FANER.map((f) => (
            <button key={f.id} type="button" role="tab" id={`fane-${f.id}`} aria-controls={`del-${f.id}`} aria-selected={fane === f.id} tabIndex={fane === f.id ? 0 : -1} onClick={() => setFane(f.id)}>
              {f.navn} {f.antall ? <b>{f.antall}</b> : null}
            </button>
          ))}
        </nav>
        {FANER.map((f) => (
          <section key={f.id} role="tabpanel" id={`del-${f.id}`} aria-labelledby={`fane-${f.id}`} hidden={fane !== f.id}>
            {fane === f.id && f.innhold}
          </section>
        ))}
      </div>
    </div>
  );
}
