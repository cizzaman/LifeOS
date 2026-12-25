"use client";

/**
 * Skrivelinjen: sidene mens han skriver, og reglene i /api/ask/rules når han trykker enter. Ingen modell blir spurt før
 * han trykker «Spør modellen», og da er det dagens Spør-panel som svarer.
 */

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { paletteEntries } from "@/lib/nav-manifest";
import { openAskPanel, openPalette, openShortcutsModal, toggleSidebar } from "@/lib/palette/events";
import { normalizeSearchText, safeLocalUrl } from "@/lib/palette/search-kit";
import { setTheme, type Theme } from "@/lib/theme";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { send } from "./hent";

interface Svaret {
  sporsmal: string;
  tekst: string;
  treff: Array<{ tittel: string; utdrag: string; href: string }>;
  kanSporre: boolean;
}

/** «[[L1]]» og «[1]» er merker for lenkene, som her står som egne rader. */
const utenMerker = (s: string) => s.replace(/\s*\[\[L\d+\]\]/g, "").replace(/\s*\[\d+\]/g, "").trim();
/** Utdraget fra søket er klippet i begge ender. Det vises som hele ord, uten de tre prikkene. */
const utdraget = (s: string) => {
  const t = s.replace(/^[\s…-]+|[\s…-]+$/g, "");
  return t.length > 160 ? t.slice(0, t.lastIndexOf(" ", 160)) : t;
};

function lesSvar(sporsmal: string, d: any): Svaret {
  const refs = Array.isArray(d?.refs) ? d.refs : [];
  const lenker = Object.values((d?.links ?? {}) as Record<string, { title?: string; href?: string }>);
  const treff = (refs.length > 0 ? refs : lenker)
    .map((r: any) => ({ tittel: String(r.title ?? ""), utdrag: refs.length > 0 ? utdraget(String(r.excerpt ?? "")) : "", href: safeLocalUrl(r.href, "") }))
    .filter((t: { tittel: string; href: string }) => t.tittel && t.href);
  const tekst =
    d?.matchedBy === "search" ? "Dette ligner mest." : d?.matchedBy === "none" ? "Fant ikke noe som passer." : utenMerker(String(d?.answer ?? ""));
  return { sporsmal, tekst, treff, kanSporre: d?.canEscalateToAi === true };
}

export function Skrivelinje({ endret, visSak }: { endret: () => Promise<void>; visSak: (id: string) => void }) {
  const router = useRouter();
  const erPaa = useEnabledModules();
  const { observerMode, readOnly } = useObserverMode();
  const [tekst, setTekst] = useState("");
  const [svar, setSvar] = useState<Svaret | null>(null);
  const [feil, setFeil] = useState<string | null>(null);
  const [opptatt, setOpptatt] = useState(false);

  const sok = normalizeSearchText(tekst);
  const sider = useMemo(() => {
    if (sok.length < 2 || svar) return [];
    return paletteEntries
      .filter((s) => erPaa(s) && s.href !== "/")
      .filter((s) => [s.labelNb, s.label, ...(s.keywords ?? [])].some((ord) => normalizeSearchText(ord).startsWith(sok)))
      .slice(0, 4);
  }, [sok, svar, erPaa]);

  const sporReglene = async (e: FormEvent) => {
    e.preventDefault();
    const sporsmal = tekst.trim();
    if (!sporsmal || opptatt) return;
    setOpptatt(true);
    setFeil(null);
    const r = await send("/api/ask/rules", { question: sporsmal, path: "/", observer: observerMode });
    setOpptatt(false);
    if (r.feil) return setFeil(r.feil);

    const h = r.data?.clientAction;
    if (h?.type === "navigate" && typeof h.href === "string") return router.push(safeLocalUrl(h.href, "/"));
    if (h?.type === "set_theme" && typeof h.theme === "string") setTheme(h.theme as Theme);
    if (h?.type === "toggle_sidebar") toggleSidebar();
    if (h?.type === "open_shortcuts") openShortcutsModal();
    setSvar(lesSvar(sporsmal, r.data));
    // En handling som må godkjennes, legger seg i bunken som venter. Den åpnes, så svaret er ett trykk unna.
    if (r.data?.actionCard?.approvalId) {
      setSvar({ sporsmal, tekst: "Dette må du godkjenne først. Det står under «Venter på deg».", treff: [], kanSporre: false });
      await endret();
      visSak(`godkjenning:${r.data.actionCard.approvalId}`);
    }
  };

  const lukk = () => {
    setSvar(null);
    setFeil(null);
  };

  return (
    <>
      <form className="st-linje" role="search" onSubmit={sporReglene}>
        <input
          data-page-search="" value={tekst} autoComplete="off" enterKeyHint="search"
          aria-label="Søk, spør eller gjør noe" placeholder="søk, spør eller gjør noe"
          onChange={(e) => {
            setTekst(e.target.value);
            lukk();
          }}
        />
        <kbd>/</kbd>
      </form>
      {(feil || svar || sider.length > 0) && (
        <section className="st-boks forside-svar" aria-live="polite">
          <header>
            <span>{svar ? `Svar på «${svar.sporsmal}», uten modell` : feil ? "Det gikk ikke" : "Sider"}</span>
            {(svar || feil) && (
              <button type="button" onClick={lukk}>
                Lukk
              </button>
            )}
          </header>
          {feil && <p>{feil}</p>}
          {sider.map((s) => (
            <Link key={s.href} className="st-rad" href={s.href}>
              <i className="st-merke av" aria-hidden="true" />
              <span>{s.labelNb}</span>
              <span>{s.goKey ? `g ${s.goKey}` : ""}</span>
            </Link>
          ))}
          {svar?.tekst && <p>{svar.tekst}</p>}
          {svar?.treff.map((t, i) => (
            <Link key={i} className="st-rad" href={t.href}>
              <i className="st-merke av" aria-hidden="true" />
              <span data-sensitive>{t.tittel}</span>
              {t.utdrag && !t.tittel.includes(t.utdrag) && <small data-sensitive>{t.utdrag}</small>}
            </Link>
          ))}
          {svar && (
            <div className="st-knapper">
              {svar.kanSporre && !readOnly && !observerMode && (
                <button type="button" className="st-knapp" onClick={() => openAskPanel({ initialPrompt: svar.sporsmal })}>
                  Spør modellen
                </button>
              )}
              <button type="button" className="st-knapp" onClick={() => openPalette(null, { transferQuery: svar.sporsmal })}>
                Søk i alt
              </button>
            </div>
          )}
        </section>
      )}
    </>
  );
}
