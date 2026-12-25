/* Studio på nett: innstillingene (utseende, plassering, størrelse), faner og valgene appen selv legger til. Laget av styrhus/design/bygg.py, ikke rett her.
   Last filen fra hodet på siden, før noe tegnes, så blinker den ikke. */
(() => {
  const STILER = [{"id": "terminal", "navn": "Terminal", "om": "Varme farger, tynne rammer og klammer", "en": ["Terminal", "Warm colors, thin frames and brackets"]}, {"id": "fosfor", "navn": "Fosfor", "om": "Grønn skjerm om natta, listepapir om dagen", "en": ["Phosphor", "Green screen at night, printout paper by day"]}, {"id": "kommandor", "navn": "Kommandør", "om": "Blå flater og doble rammer", "en": ["Commander", "Blue panels and double frames"]}, {"id": "blaakopi", "navn": "Blåkopi", "om": "Teknisk tegning på rutepapir", "en": ["Blueprint", "A technical drawing on graph paper"]}, {"id": "avgang", "navn": "Avgang", "om": "Avgangstavlen på en stasjon", "en": ["Departures", "The departure board at a station"]}, {"id": "guide", "navn": "Guide", "om": "Oransje felt og tykke titler", "en": ["Guide", "An orange field and heavy titles"]}, {"id": "tastatur", "navn": "Tastatur", "om": "Knappene ser ut som taster", "en": ["Keyboard", "Buttons that look like keys"]}, {"id": "bane", "navn": "Bane", "om": "Rolig verdensrom og runde kort", "en": ["Orbit", "Quiet space and round cards"]}];
  const rot = document.documentElement, mork = matchMedia("(prefers-color-scheme: dark)");
  // Seks ord i en informasjonskapsel. Den gjelder for alle porter på samme maskin, så ett valg følger med til alle appene der.
  const FASTE = [["stil", STILER.map((s) => s.id)], ["base", ["auto", "mork", "lys"]], ["plass", ["oppe", "nede"]], ["str", ["vanlig", "stor"]], ["farge", ["egen", "rod", "gul", "gronn", "bla", "rosa"]], ["knapp", ["ren", "striper"]]];
  const lager = (nokkel, verdi) => { try { if (verdi === undefined) return localStorage.getItem(nokkel); localStorage.setItem(nokkel, verdi); } catch {} return null; };
  const lest = (() => { try { return document.cookie.match(/(?:^|; )studio_utseende=([^;]*)/)?.[1]; } catch {} })() ?? lager("studio_utseende") ?? "";
  const valgt = Object.fromEntries(FASTE.map(([navn, lov], i) => [navn, lov.includes(lest.split(".")[i]) ? lest.split(".")[i] : navn === "stil" ? rot.dataset.stil || "terminal" : lov[0]]));
  const lyttere = new Set();
  function bruk() {
    const styrt = ["dark", "light"].includes(rot.dataset.theme) && rot.dataset.theme; // claude.ai sier selv om siden vises lys eller mørk
    rot.dataset.stil = valgt.stil; rot.dataset.plass = valgt.plass; rot.dataset.str = valgt.str; rot.dataset.farge = valgt.farge; rot.dataset.knapp = valgt.knapp;
    rot.dataset.base = valgt.base !== "auto" ? valgt.base : styrt ? (styrt === "dark" ? "mork" : "lys") : mork.matches ? "mork" : "lys";
    rot.style.colorScheme = rot.dataset.base === "mork" ? "dark" : "light";
    for (const f of lyttere) f({ ...valgt, vist: rot.dataset.base });
  }
  function velg(nytt) {
    Object.assign(valgt, nytt);
    const verdi = FASTE.map(([navn]) => valgt[navn]).join("."), tailnett = location.hostname.match(/[^.]+\.ts\.net$/)?.[0];
    try { document.cookie = `studio_utseende=${verdi}; path=/; max-age=31536000; samesite=lax${tailnett ? `; domain=${tailnett}` : ""}`; } catch {}
    lager("studio_utseende", verdi); bruk();
  }
  bruk();
  mork.addEventListener("change", bruk);
  new MutationObserver(bruk).observe(rot, { attributes: true, attributeFilter: ["data-theme"] });

  // Ordene i panelet. Siden sier selv hvilket språk den er på, og norsk brukes når språket ikke står her.
  const ORD = {
    nb: { inn: "Innstillinger", lukk: "Lukk", utseende: "Utseende", ja: "Ja", base: "Lyst eller mørkt", mork: "Mørkt", lys: "Lyst", auto: "Følg maskinen", plass: "Plassering", oppe: "Øverst", nede: "Nederst", hint: "Gjelder det som venter, det som skjer og skrivelinjen.", str: "Størrelse", vanlig: "Vanlig", stor: "Større", farge: "Farge", egen: "Utseendets egen", rod: "Rød", gul: "Gul", gronn: "Grønn", bla: "Blå", rosa: "Rosa", fargehint: "Fargen på det som venter, hovedknappen og skrivelinjen.", knapp: "Knappen øverst", ren: "Vanlig", striper: "Med fargestriper", utgave: "Visning", ny: "Ny", gammel: "Gammel", utgavehint: "Den gamle ligger på sin egen adresse, med de samme dataene." },
    en: { inn: "Settings", lukk: "Close", utseende: "Appearance", ja: "Yes", base: "Light or dark", mork: "Dark", lys: "Light", auto: "Follow this device", plass: "Placement", oppe: "Top", nede: "Bottom", hint: "Applies to what is waiting, what is happening and the input line.", str: "Size", vanlig: "Normal", stor: "Larger", farge: "Color", egen: "The look's own", rod: "Red", gul: "Yellow", gronn: "Green", bla: "Blue", rosa: "Pink", fargehint: "Colors what is waiting, the main button and the input line.", knapp: "Button at the top", ren: "Plain", striper: "With color stripes", utgave: "View", ny: "New", gammel: "Old", utgavehint: "The old one has its own address, with the same data." },
  };
  const ord = ORD[rot.lang.slice(0, 2)] ?? ORD.nb, par = (...x) => x.map((v) => [v, ord[v]]);
  if (ord === ORD.en) for (const s of STILER) [s.navn, s.om] = s.en;

  // Valgene på linjer under stilene. Appen legger til sine egne med Studio.valg(…), og de huskes per app.
  const linjer = [
    { id: "farge", navn: ord.farge, valg: par("egen", "rod", "gul", "gronn", "bla", "rosa"), striper: true, hint: ord.fargehint, les: () => valgt.farge, sett: (v) => velg({ farge: v }) },
    { id: "base", navn: ord.base, valg: par("mork", "lys", "auto"), les: () => valgt.base, sett: (v) => velg({ base: v }) },
    { id: "plass", navn: ord.plass, valg: par("oppe", "nede"), hint: ord.hint, les: () => valgt.plass, sett: (v) => velg({ plass: v }) },
    { id: "str", navn: ord.str, valg: par("vanlig", "stor"), les: () => valgt.str, sett: (v) => velg({ str: v }) },
    { id: "knapp", navn: ord.knapp, valg: par("ren", "striper"), les: () => valgt.knapp, sett: (v) => velg({ knapp: v }) },
  ], FELLES = linjer.length;
  // Har siden en gammel utgave på en annen adresse (<html data-gammel="https://…">), åpner denne linjen den på samme sted. Adressen avgjør, så valget huskes ikke.
  const utgave = { id: "utgave", navn: ord.utgave, valg: par("ny", "gammel"), hint: ord.utgavehint, les: () => "ny", sett: (v) => { if (v === "gammel") location.href = new URL(location.pathname + location.search + location.hash, rot.dataset.gammel).href; } };
  const alle = () => (rot.dataset.gammel ? [...linjer.slice(0, FELLES), utgave, ...linjer.slice(FELLES)] : linjer);
  let panel;
  const ren = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const knapp = (l, [v, navn], stripe) => `<button type="button" ${stripe ? "" : 'class="st-knapp" '}role="radio" aria-checked="${v === l.les()}" data-linje="${l.id}" data-verdi="${ren(v)}"><span>${ren(navn)}</span></button>`;
  const knapper = (l) => (l.striper ? `${knapp(l, l.valg[0])}<span class="st-striper">${l.valg.slice(1).map((v) => knapp(l, v, true)).join("")}</span>` : l.valg.map((v) => knapp(l, v)).join(""));
  function tegn() {
    panel.innerHTML = `<header><strong>${ord.inn}</strong><button type="button" class="st-knapp stille" data-lukk>${ord.lukk} <kbd>esc</kbd></button></header>
      <div class="st-ruter" role="radiogroup" aria-label="${ord.utseende}">${STILER.map((s, i) => `<button type="button" class="st-rute" role="radio" aria-checked="${s.id === valgt.stil}" data-stil-valg="${s.id}"><span data-stil="${s.id}" data-base="${rot.dataset.base}" data-farge="${valgt.farge}"><i class="st-palett" aria-hidden="true"></i><b>${s.navn}</b><span class="om">${s.om}</span><em>${ord.ja}</em> <kbd>${i + 1}</kbd></span></button>`).join("")}</div>
      ${alle().map((l) => `<div class="st-valg"><span id="stv-${l.id}">${ren(l.navn)}</span><span class="st-knapper" role="radiogroup" aria-labelledby="stv-${l.id}">${knapper(l)}</span>${l.hint ? `<small>${ren(l.hint)}</small>` : ""}</div>`).join("")}`;
  }
  function lagPanel() {
    panel = document.createElement("dialog");
    panel.className = "st-galleri"; panel.setAttribute("aria-label", ord.inn);
    panel.addEventListener("click", (e) => {
      const b = e.target.closest("button"), d = b?.dataset ?? {};
      if (d.stilValg) velg({ stil: d.stilValg });
      else if (d.linje) alle().find((l) => l.id === d.linje)?.sett(d.verdi);
      else if (b || e.target === panel) return panel.close();
      tegn();
      panel.querySelector(d.stilValg ? `[data-stil-valg="${d.stilValg}"]` : d.linje ? `[data-linje="${d.linje}"][data-verdi="${CSS.escape(d.verdi)}"]` : "[data-lukk]")?.focus();
    });
    panel.addEventListener("keydown", (e) => {
      const n = Number(e.key), steg = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      const gruppe = [...(document.activeElement?.closest?.('[role="radiogroup"]')?.querySelectorAll('[role="radio"]') ?? [])], naa = gruppe.indexOf(document.activeElement);
      const ny = n >= 1 && n <= STILER.length ? panel.querySelectorAll(".st-rute")[n - 1] : steg && naa >= 0 ? gruppe[(naa + steg + gruppe.length) % gruppe.length] : null;
      if (ny) { e.preventDefault(); ny.click(); }
    });
    // Panelet må ligge under .studio for å få skriftene og fargene.
    (document.querySelector(".studio") ?? document.body).append(panel);
  }
  function apne() { if (!panel) lagPanel(); tegn(); panel.showModal(); panel.querySelector(`[data-stil-valg="${valgt.stil}"]`)?.focus(); }

  // Studio.valg("vaktportal", { id: "rader", navn: "Rader", valg: [["7", "Sju"], ["15", "Femten"]] }, (v) => …) gir det valgte svaret med en gang og ved bytte.
  function valg(app, linje, ved = () => {}) {
    const nokkel = `studio_${app}_${linje.id}`, lov = linje.valg.map(([v]) => v), les = () => { const v = lager(nokkel); return lov.includes(v) ? v : linje.standard ?? lov[0]; };
    linjer.push({ ...linje, les, sett: (v) => { lager(nokkel, v); ved(v); } });
    ved(les());
    return les;
  }

  // Faner: en nav med klassen st-faner og role="tablist", med knapper som har aria-controls. Piltastene flytter seg mellom dem.
  function faner(nav, ved = () => {}) {
    const alle = () => [...nav.querySelectorAll('[role="tab"]')];
    const vis = (f, flytt) => {
      for (const x of alle()) {
        const paa = x === f, del = document.getElementById(x.getAttribute("aria-controls"));
        x.setAttribute("aria-selected", paa); x.tabIndex = paa ? 0 : -1; if (del) del.hidden = !paa;
      }
      nav.scrollTo({ left: f.offsetLeft - nav.offsetLeft - 40 }); if (flytt) f.focus(); ved(f);
    };
    nav.addEventListener("click", (e) => { const f = e.target.closest('[role="tab"]'); if (f) vis(f); });
    nav.addEventListener("keydown", (e) => {
      const steg = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (!steg) return;
      const a = alle(), i = a.indexOf(document.activeElement); if (i < 0) return;
      e.preventDefault(); vis(a[(i + steg + a.length) % a.length], true);
    });
    const forst = alle().find((f) => f.getAttribute("aria-selected") === "true") ?? alle()[0]; if (forst) vis(forst);
    return { vis: (id) => { const f = alle().find((x) => x.getAttribute("aria-controls") === id); if (f) vis(f); } };
  }

  // En ferdig side som er den samme på begge adressene, sier fra med data-visning="gammel". Da sover settet.
  const sover = () => rot.dataset.visning === "gammel";
  addEventListener("click", (e) => { if (!sover() && e.target.closest?.("[data-innstillinger]")) apne(); });
  addEventListener("keydown", (e) => {
    if (sover() || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || panel?.open || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    if (e.key === "," || e.key === "u") { e.preventDefault(); apne(); }
    const linje = e.key === "/" && document.querySelector(".st-linje > input"); if (linje) { e.preventDefault(); linje.focus(); }
  });
  window.Studio = { stiler: STILER, velg, valg, apne, faner, valgt: () => ({ ...valgt, vist: rot.dataset.base }), ved: (f) => { lyttere.add(f); f({ ...valgt, vist: rot.dataset.base }); return () => lyttere.delete(f); } };
})();
