# Pulse widgets

## Pulse-oversikt på iPhone (`PulseOverview.js`)

Kompakt statuswidget som henter samlet tilstand fra Pulse `GET /api/mobile/summary` over Tailscale: overordnet status (`OK` / `Degradert` / `Lesemodus`), aktive moduler, åpne ønsker, ventende godkjenninger, uleste varsler, feilende jobber, AI-grense (`5t` og `7d`) og dataferskhet. Ingen hemmeligheter eller tokens lagres på telefonen.

**Krav:** iPhone på tailnet (Tailscale-appen på) og appen [Scriptable](https://apps.apple.com/app/scriptable/id1405459188).

1. Kopier innholdet i `PulseOverview.js` til et nytt skript i Scriptable. Kall det `Pulse-oversikt`.
2. Hjemskjerm: legg til en Scriptable-widget (liten eller medium) og velg `Pulse-oversikt`.
3. Låseskjerm: legg til Scriptable som rektangulær widget med samme skript.
4. Sett din egen Pulse-adresse i widgetens `Parameter`-felt (for eksempel `https://your-tailnet-host.ts.net:31337`).

## AI-grenser på iPhone (`AiLimits.js`)

Viser Claude (`5t` og `7d`) og Codex (ukesvindu) fra Pulse `GET /api/usage/limits`, med prosent, stolpe og tid til reset. Samme idé som CodexBar på Mac, men dataene kommer fra Pulse-verten der agentene kjører. Ingen tokens ligger på telefonen.

**Krav:** iPhone på tailnet (Tailscale-appen på) og appen [Scriptable](https://apps.apple.com/app/scriptable/id1405459188).

1. Kopier innholdet i `AiLimits.js` til et nytt skript i Scriptable. Kall det `AI-grenser`.
2. Hjemskjerm: legg til en Scriptable-widget (liten eller medium). Velg skriptet `AI-grenser`.
3. Låseskjerm: legg til Scriptable som rektangulær widget med samme skript.
4. Annen Pulse-adresse: skriv den i widgetens `Parameter`-felt.

**Datakilder** (lest av `modules/usage.ts`):

- Claude: `~/.claude/LIFEOS/MEMORY/STATE/usage-cache.json`, skrevet av `UpdateCounts`-hooken når en Claude-økt avsluttes. Er tallene eldre enn 10 minutter, eller har et vindu passert reset, kjører Pulse hooken på nytt (høyst hvert 5. minutt, hvert minutt med `?refresh=1`).
- Codex: siste `rate_limits` i nyeste `~/.codex/sessions/**/*.jsonl`, skrevet av Codex CLI per tur.

Codex-tallene er like ferske som siste Codex-økt på Pulse-verten. Et vindu som har passert reset uten nye tall, kommer som `pct: null` og `expired: true` og vises som «–» (aldri 0 %), og leverandøren får `stale: true` når tallene er eldre enn 10 minutter. Mislyktes siste oppdatering, får Claude `refreshError` med tidspunkt, HTTP-kode og årsak. Pulse fornyer aldri OAuth-tokenet; det gjør Claude Code mens en økt kjører. Har ingen økt brukt standardmappen på 8 timer, er tokenet utløpt, og tallene blir stående til neste økt. iOS bestemmer selv hvor ofte widgeten oppdateres (typisk 15 til 30 min).
