# Funksjonsoversikt for LifeOS Pulse

Komplett oversikt over alle 151 leverte plattformfunksjoner (`F-001` til `F-151`) i LifeOS Pulse, bygget på Bun, TypeScript, lokal SQLite (`bun:sqlite`) og Next.js statisk eksport (`LifeOS/install/LIFEOS/PULSE/Observability/`). Alle filstier under `PULSE/`, `TOOLS/` og `DOCUMENTATION/` ligger relativt til `LifeOS/install/LIFEOS/`, og ruter under `Observability/` ligger relativt til `LifeOS/install/LIFEOS/PULSE/Observability/`.

Se også [`docs/design-system.md`](./design-system.md) for designkontrakten og [`.env.example`](../.env.example) for valgfrie miljøvariabler.

## Sammendrag per domene

| Domene | ID-spenn | Antall | Status | Hovedinnhold |
| --- | --- | ---: | --- | --- |
| A. Grunnsikkerhet, lekkasjerydding og kjernestabilitet | `F-001` til `F-016` | 16 | Ferdig | Offentlig repo-hygiene, statisk eksport, TypeScript-sjekk, globale sikkerhetsheadere, rate-limit, AES-256-GCM med nøkkelrotasjon, modulbryter-tetting, feilsider og `/robots.txt` |
| B. Designsystem, skall, kontroller, figurer, grafer og print/eksport | `F-017` til `F-058` | 42 | Ferdig | Seks kanoniske temaer, `--viz-*`/`--chart-*`-tokens, sidemeny, verktøytips, 7 figurtyper, 8 grafkomponenter, interaktive kontroller, `@media print` og CSV/TSV/JSON/XLSX/PDF |
| C. Søk v2, tastaturmotor, `/shortcuts` og AI Spør-panel | `F-059` til `F-085` | 27 | Ferdig | Herdet `POST /api/search`, testbar tastaturmotor (`j/k`, `1` til `9`, `g`-akkorder), `/shortcuts` med øvingssone og regel-først AI Spør-panel (`Ctrl/⌘+J`) med Billing Guard |
| D. Endringsønsker, arbeidsliste, varsler og stilletidskø | `F-086` til `F-104` | 19 | Ferdig | Kryptert `/wishes` med vedlegg og `/wishes/access`, CLI og MCP, føderert `/worklist`, in-app `<NotificationBell>`, konfigurerbar stilletid og at-most-once e-postkø |
| E. Levende dokumentasjonsportal (`/docs` og `/docs/print`) | `F-105` til `F-112` | 8 | Ferdig | Kapittelmanifest med 7 kapitler, datadrevne systemfigurer, 4 autogenererte live vedlegg, SHA-256 kildefingeravtrykk, `DocsPortal.ts` CLI og utskriftsvisning |
| F. Egne dashbord, automasjoner, `/workshop`, `/mcp`, `/approvals` og lesemodus | `F-113` til `F-134` | 22 | Ferdig | Spørringsdrevne `/dashboards`, planlagte `/automations`, opphavsløs iframe-sandkasse `/workshop`, Streamable HTTP `/mcp`, `/approvals` med engangshemmelighet og serverhåndhevet lesemodus |
| G. Drift, overvåking, sikkerhetskopi og kvalitet | `F-135` til `F-151` | 17 | Ferdig | `/jobs`, `/traffic`, `/security` v2, dynamisk `/privacy`, `Readiness`, `RouteAudit`, `Backup`, `PruneRuntime`, `PublicRepoGuard`, `make ci`, mobil-API og PWA-manifest |
| **Totalt** | **`F-001` til `F-151`** | **151** | **Ferdig** | **Komplett lokalt enkeltbruker-OS med 59 ruter, 55 Pulse-moduler og 49 bibliotekfiler** |

## Domene A: Grunnsikkerhet, lekkasjerydding og kjernestabilitet (`F-001` til `F-016`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-001` | Offentlig repo-hygiene og konfigurerbare stier | Ferdig | `PULSE/modules/harness.ts`, `PULSE/modules/anatomy.ts`, `PULSE/modules/services.ts`, `TOOLS/ContinuousRunner.ts`, `PULSE/Widgets/AiLimits.js` bruker kun miljøvariabler og konfigurasjon uten hardkodede private stier eller navn |
| `F-002` | Ren klient-omdirigering for `/projects` i statisk eksport | Ferdig | `Observability/src/app/projects/page.tsx` omdirigerer på klienten til `/work?tab=live` uten `__next_error__`, og `PULSE/modules/search.ts` lenker prosjekttreff dit |
| `F-003` | Ren TypeScript-kompilering uten `ignoreBuildErrors` | Ferdig | `Observability/next.config.ts`, `Observability/tsconfig.json`, `PULSE/lib/user-pages.ts`, `TOOLS/LifeosConfig.ts`, verifisert av `tsc --noEmit` og `TOOLS/Typecheck.ts` i `make test` |
| `F-004` | Globale HTTP-sikkerhetsheadere, streng API-CSP, SHA-256 `scriptHashes` og `HEAD`-støtte | Ferdig | `PULSE/lib/security-headers.ts` (`buildApiCsp()`, `buildDefaultCsp()`, `applySecurityHeaders()`) og `PULSE/pulse.ts` med SHA-256-hashede feilsideskript, `nosniff`, `same-origin`, `Permissions-Policy`, `COOP` og `Cache-Control: private, no-store` på `/api/*` |
| `F-005` | Rate-limiter per rutegruppe, standard feilkonvolutt og body-grenser | Ferdig | `PULSE/lib/rate-limit.ts` (`search`, `ai-regenerate`, `mutations`, `mcp`, `workshop`, `refresh` gir HTTP 429 med `Retry-After`), `errorResponse()` (`{ error, code, message }`) og `readJsonBodyWithLimit()` (256 KB standard, 10 MB vedlegg gir HTTP 413) |
| `F-006` | AES-256-GCM kryptering i ro med nøkkelrotasjon | Ferdig | `PULSE/lib/crypto.ts` (`v1:<iv>:<tag>:<ciphertext>` og binær `LENC\x01`, nøkkel fra `LIFEOS_DATA_KEY` eller lokal `state/.data-key` med `chmod 0600`, samt `LIFEOS_DATA_PREVIOUS_KEYS` for sømløs nøkkelrotasjon) |
| `F-007` | Fikset `/docs`-hovedlenke, harmonisert kvalitetsskala og `wiki.ts` safety-rebuild | Ferdig | `Observability/src/app/docs/page.tsx`, `Observability/src/components/wiki/WikiMeta.tsx`, `PULSE/modules/wiki.ts` |
| `F-008` | Aktiv `tab-freshness`, opprydding i `/api/freshness/summary` og montert `TabFreshnessPill` | Ferdig | `PULSE/modules/tab-freshness.ts`, `PULSE/modules/telos.ts`, `PULSE/pulse.ts`, `Observability/src/components/TabFreshnessPill.tsx` montert i `Observability/src/app/layout.tsx` |
| `F-009` | Komplette modulbrytere for `voice`, `pages`, `air` og skjult `/assistant` når `da=false` | Ferdig | `PULSE/lib/modules.ts`, `PULSE/lib/nav-manifest.ts`, `PULSE/pulse.ts`, `PULSE/modules/search.ts` |
| `F-010` | Fikset `poller-meta-monitor.ts` med dynamisk jobblesing | Ferdig | `PULSE/checks/poller-meta-monitor.ts` leser `state.jobs[name]` og utleder jobber fra `PULSE.toml` og `PULSE.user.toml` |
| `F-011` | Samlet modulregister for `/healthz` og ren shutdown på `SIGTERM`/`SIGINT` | Ferdig | `PULSE/pulse.ts` samler alle lastede moduler for helsesjekk og kaller `stop()` ryddig ved avslutning |
| `F-012` | Feilsider (`404`, `503` og `403`) med alle seks temaer og tester | Ferdig | `PULSE/pulse.ts` (503 og 403 med `shell-theme`, 6 temaer og SHA-256 CSP), `Observability/src/app/not-found.tsx` (med hjem-lenke, `Cmd+K` og `<ReportIssueLink>`) |
| `F-013` | Avklarte ruter (`/air`, `/system`), `observer.ts`, anti-trunkering og pakkenavn | Ferdig | `PULSE/lib/nav-manifest.ts`, `Observability/src/lib/observer.ts`, `Observability/package.json` (`lifeos-pulse-observability`), `Observability/src/app/voice/page.tsx`, `Observability/src/components/activity/WorkBoard.tsx` |
| `F-014` | Full integrasjon av personlige flater i søk, ferskhet, tema og eksport | Ferdig | `PULSE/modules/search.ts`, `PULSE/modules/tab-freshness.ts`, `Observability/src/app/{services,x-likes,travel,anatomy,voice,harness,pages}/page.tsx` |
| `F-015` | Utvidet `scripts/lifeos-ctl.sh sync` og rydding av utdaterte filer | Ferdig | `scripts/lifeos-ctl.sh` synker alle nye `TOOLS/*.ts`, `PULSE/checks/`, `PULSE/workshop/`, `PULSE/Widgets/`, `PULSE.toml.example` og `DOCUMENTATION/`, ekskluderer `example-module.ts` og bevarer `state/`, `PULSE.toml`, `USER` og `MEMORY` |
| `F-016` | Privat `/robots.txt` uten cookies eller sesjon | Ferdig | `PULSE/pulse.ts` svarer `GET` og `HEAD /robots.txt` med `User-agent: *` og `Disallow: /` |

## Domene B: Designsystem, skall, kontroller, figurer, grafer og print/eksport (`F-017` til `F-058`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-017` | Seks kanoniske temaer i felles sannhetskilde og FOUC-fri oppstart | Ferdig | `Observability/src/app/globals.css`, `Observability/src/lib/theme.ts`, `Observability/src/lib/theme-script.ts`, `TOOLS/ISARender/template.css` |
| `F-018` | Polaritetslåste `--viz-*` og `--chart-*` visualiseringstokens | Ferdig | `Observability/src/app/globals.css` (`--viz-1` til `--viz-8`, `--viz-seq-1` til `--viz-seq-7`, `--viz-neg-1` til `--viz-neg-3`, `--viz-pos-1` til `--viz-pos-3`, `--viz-mid`, `--chart-*`) |
| `F-019` | Font-preload, 12px skjermgulv, utvidet `remap-palette.py` og designkontrakt | Ferdig | `Observability/src/app/layout.tsx`, `Observability/scripts/remap-palette.py` (sjekker CSS, JSX og SVG `<12px` utenfor `@media print`), `docs/design-system.md` |
| `F-020` | Temavelger med `startViewTransition` og `7px` fargenøkler | Ferdig | `Observability/src/lib/theme.ts`, `Observability/src/components/ThemeSwitch.tsx`, `Observability/src/app/globals.css` |
| `F-021` | Eksplisitt `data-motion="off"` med `0.01ms` `animation-duration` | Ferdig | `Observability/src/app/globals.css` uten `prefers-reduced-motion`-overstyring slik at `animationend` alltid kjøres |
| `F-022` | Sidemeny med aktiv-seksjon-lås og 64px kollapset rail | Ferdig | `Observability/src/components/AppHeader.tsx`, `Observability/src/styles/shell-v2.css` |
| `F-023` | Kollapsbare undergrupper i sidemeny (`SideGroup`) | Ferdig | `Observability/src/components/controls/SideGroup.tsx`, `PULSE/lib/nav-manifest.ts`, `Observability/src/components/AppHeader.tsx` |
| `F-024` | Seksjons-scrollspy i sidemeny (`SideSubnav` og `usePageSections`) | Ferdig | `Observability/src/components/controls/SideSubnav.tsx`, `Observability/src/contexts/PageSectionsContext.tsx` |
| `F-025` | `TabBar` v2 med rutefaner, tellemerker, mobilscroll og videreført filter | Ferdig | `Observability/src/components/ui/chrome.tsx` (`TabBar`, `useCarriedFilters`, `mergeCarriedParams`) |
| `F-026` | Brødsmulekomponent (`Breadcrumbs`) | Ferdig | `Observability/src/components/controls/Breadcrumbs.tsx` |
| `F-027` | Oppgradert `FreshnessCorner` med 7-dagers statusruter | Ferdig | `Observability/src/components/FreshnessCorner.tsx`, `Observability/src/styles/shell-v2.css` |
| `F-028` | Enhetlig verktøytips-motor (`VizTooltipProvider` og flat `.viz-tooltip`) | Ferdig | `Observability/src/components/viz/VizTooltipProvider.tsx`, `Observability/src/styles/viz-controls.css` |
| `F-029` | Periode- og stegvelger (`PeriodStep` med `Alt+←/→`) | Ferdig | `Observability/src/components/controls/PeriodStep.tsx` |
| `F-030` | Dato- og månedsvelger (`DatePicker` og `MonthPicker`) | Ferdig | `Observability/src/components/controls/DatePicker.tsx`, `Observability/src/components/controls/MonthPicker.tsx` (montert i `/jobs` og `/traffic`) |
| `F-031` | Søkbar nedtrekksliste (`SearchableSelect` med `æ/ø/å`-støtte) | Ferdig | `Observability/src/components/controls/SearchableSelect.tsx` |
| `F-032` | Sorterbar datatabell (`DataTable` med stolper, sparklines og CSV) | Ferdig | `Observability/src/components/controls/DataTable.tsx` |
| `F-033` | Hierarkisk tretabell (`TreeTable`) | Ferdig | `Observability/src/components/controls/TreeTable.tsx` (montert i `DocsPortalView.tsx` Vedlegg A) |
| `F-034` | Utvidet hjelpemodal (`TechDetailsModal` v2 med `wide`, faner og ordliste) | Ferdig | `Observability/src/components/ui/tooltip-modal.tsx` |
| `F-035` | Dokumentlenker og filvelger (`DocumentLink`, `GoLink`, `FileInput`) | Ferdig | `Observability/src/components/controls/DocumentLink.tsx` |
| `F-036` | Standardiserte AI-merker (`AiUse`, `AiMark`, `AiBadge`) | Ferdig | `Observability/src/components/controls/AiMark.tsx` |
| `F-037` | Utvidet `StatTile` med delta, sparkline og målstrek | Ferdig | `Observability/src/components/viz/StatTile.tsx` |
| `F-038` | Kompakt kjøringsoversikt (`RunBoard`) | Ferdig | `Observability/src/components/figures/RunBoard.tsx` |
| `F-039` | Mini-grafsignaturer (`ChartGlyph`) og stramme tomtilstander | Ferdig | `Observability/src/components/viz/ChartGlyph.tsx`, `Observability/src/components/ui/chrome.tsx` (`EmptyState`) |
| `F-040` | Figur 1: `<FigureBars />` (omrissede søyler over tid eller kategorier) | Ferdig | `Observability/src/components/figures/FigureBars.tsx`, `Observability/src/styles/figures.css` |
| `F-041` | Figur 2: `<FigureDaySchedule />` (24-timers døgnplan med 00 til 24 akse) | Ferdig | `Observability/src/components/figures/FigureDaySchedule.tsx` |
| `F-042` | Figur 3: `<FigureFlow />` (arkitektur- og dataflytkart med mobil-liste) | Ferdig | `Observability/src/components/figures/FigureFlow.tsx` |
| `F-043` | Figur 4: `<FigureLevels />` (nivå- og fordelingsstolper) | Ferdig | `Observability/src/components/figures/FigureLevels.tsx` |
| `F-044` | Figur 5: `<FigureMatrix />` (beslutningsmatrise med eksempelsporing) | Ferdig | `Observability/src/components/figures/FigureMatrix.tsx` |
| `F-045` | Figur 6: `<FigureSteps />` (nummerert prosess- og statuslinje) | Ferdig | `Observability/src/components/figures/FigureSteps.tsx` |
| `F-046` | Figur 7: `<FigureTrack />` (gruppert livssyklus-spor) | Ferdig | `Observability/src/components/figures/FigureTrack.tsx` |
| `F-047` | `<DayCalendar />` og `<DayCalendarShares />` (dagkalender med andelsfelt) | Ferdig | `Observability/src/components/figures/DayCalendar.tsx` (montert i `/jobs`) |
| `F-048` | `<VizSparkline />` med nullinje og `null`-brudd | Ferdig | `Observability/src/components/viz/VizSparkline.tsx` |
| `F-049` | `<VizRanking />` (horisontal rangering med sammenligning og grense) | Ferdig | `Observability/src/components/viz/VizRanking.tsx` |
| `F-050` | `<VizHeatmap />` (2D-varmekart med sekvensiell og divergent skala) | Ferdig | `Observability/src/components/viz/VizHeatmap.tsx` |
| `F-051` | `<VizMultiples />` og `robustDomain` (2. til 98. persentil felles skala) | Ferdig | `Observability/src/components/viz/VizMultiples.tsx`, `Observability/src/lib/charts/scale.ts` |
| `F-052` | `<VizScatter />`, `<VizWaterfall />`, `<VizCombo />` og `<VizRing />` | Ferdig | `Observability/src/components/viz/{VizScatter,VizWaterfall,VizCombo,VizRing}.tsx` |
| `F-053` | Komplett delt `@media print`-CSS | Ferdig | `Observability/src/styles/print.css`, importert i `globals.css` og synket i `TOOLS/ISARender/template.css` |
| `F-054` | `<PrintThemeGuard />` (automatisk lyst tema ved utskrift) | Ferdig | `Observability/src/components/PrintThemeGuard.tsx` montert i `Observability/src/app/layout.tsx` |
| `F-055` | Eksportbibliotek (CSV med formelvern, TSV, JSON) og `<ExportMenu>` | Ferdig | `Observability/src/lib/export.ts`, `PULSE/lib/export.ts`, `Observability/src/components/ExportMenu.tsx` |
| `F-056` | Null-avhengighet strømmende OOXML Excel-skriver (`.xlsx`) | Ferdig | `PULSE/lib/xlsx-writer.ts` (`t="inlineStr"`, XML 1.0-rens, frossen topprad, autofilter og forsideark) |
| `F-057` | Valgfri nettverksisolert headless Chromium PDF-renderer | Ferdig | `PULSE/lib/pdf-renderer.ts`, `POST /api/export/pdf` i `PULSE/pulse.ts` (bak `[modules].export_pdf`, `data:`-inlining, per-render CSP-nonce, `--host-resolver-rules=MAP * ~NOTFOUND`, 2-slots semafor) |
| `F-058` | Oppgradert `PreviewMarkdown.ts` med 6 temaer og `@media print` | Ferdig | `TOOLS/PreviewMarkdown.ts` |

## Domene C: Søk v2, sentral tastaturmotor, `/shortcuts` og AI Spør-panel (`F-059` til `F-085`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-059` | Herdet `POST /api/search` uten URL-spørring og lokal lenkevalidering | Ferdig | `PULSE/modules/search.ts`, `Observability/src/components/palette/CommandPalette.tsx`, `Observability/src/app/memory/knowledge/page.tsx` |
| `F-060` | Modul-, Observer- og feilisolasjonsfiltrering i søkemotoren | Ferdig | `PULSE/modules/search.ts` filtrerer mot aktive moduler og Observer-omfang med isolert `try/catch` per kilde |
| `F-061` | Synlig avkortingsmelding (`truncated`/`cutReason`) og gruppetall | Ferdig | `PULSE/modules/search.ts`, `Observability/src/components/palette/CommandPalette.tsx` |
| `F-062` | Fane- og gruppefiltrering v2, spredningstekst og scope-brikke | Ferdig | `Observability/src/components/palette/CommandPalette.tsx`, `POST /api/search` med `scope` og `limit` |
| `F-063` | Delt `search-kit.ts`, `æ/ø/å`-bevisst `<mark>`-utheving og `AreaBonus` | Ferdig | `Observability/src/lib/palette/search-kit.ts`, `PULSE/lib/nav-manifest.ts` (norske søkeord), `PULSE/modules/search.ts` |
| `F-064` | 60-oppføringers LRU-cache, `keepsEarlier`, 120ms loader og ARIA combobox | Ferdig | `Observability/src/components/palette/CommandPalette.tsx` |
| `F-065` | Kontekstuell kildebryter i paletten (`Ctrl/⌘+S` / `Alt+S`) | Ferdig | `Observability/src/components/palette/CommandPalette.tsx` |
| `F-066` | Utvidede hurtighandlinger og klikkbare fotlinjeknapper i paletten | Ferdig | `Observability/src/components/palette/CommandPalette.tsx` |
| `F-067` | Toveis tekstoverføring mellom Søk og Spør samt gjensidig dialog-utelukkelse | Ferdig | `Observability/src/lib/palette/events.ts`, `CommandPalette.tsx`, `AskPanel.tsx` |
| `F-068` | Sentral, DOM-fri testbar tastaturkjerne | Ferdig | `Observability/src/lib/shortcuts/kit.ts` og `Observability/src/components/KeyboardProvider.tsx` |
| `F-069` | Dynamisk 3-kolonners snarveismodal (`?` og `Ctrl/⌘+/`) | Ferdig | `Observability/src/components/KeyboardShortcutsModal.tsx` |
| `F-070` | Sidemeny-toggle med `Ctrl/⌘+B` og `[` | Ferdig | `Observability/src/lib/shortcuts/kit.ts`, `Observability/src/components/KeyboardProvider.tsx` |
| `F-071` | Smart `/`: fokuserer sidens søkefelt før global palett | Ferdig | `Observability/src/lib/shortcuts/kit.ts`, `Observability/src/components/KeyboardProvider.tsx` |
| `F-072` | Fanenavigasjon med `1` til `9` og `h`/`l` | Ferdig | `Observability/src/lib/shortcuts/kit.ts`, `Observability/src/components/KeyboardProvider.tsx` |
| `F-073` | Tabell- og listenavigasjon (`j`/`k`), radhandlinger (`Enter`/`o`/`x`/`a`) og HUD | Ferdig | `Observability/src/lib/shortcuts/kit.ts`, `Observability/src/components/KeyboardProvider.tsx`, `Observability/src/styles/shell-v2.css` |
| `F-074` | Kontekstsnarveier `s` (velger), `n` (ny) og `Alt+←`/`Alt+→` (periode) | Ferdig | `Observability/src/lib/shortcuts/kit.ts`, `Observability/src/components/KeyboardProvider.tsx` |
| `F-075` | Dynamiske `g + tast`-akkorder fra `nav-manifest.ts` med 2000ms HUD | Ferdig | `PULSE/lib/nav-manifest.ts`, `Observability/src/lib/nav-manifest.ts`, `Observability/src/components/KeyboardProvider.tsx` |
| `F-076` | Deterministisk 4-stegs `Esc`-kjede | Ferdig | `Observability/src/lib/shortcuts/kit.ts` (lukk dialog, avbryt `g`, blur søkefelt, fjern radmarkering) |
| `F-077` | Dedikert `/shortcuts`-side med OS-bryter, filter og live øvingssone | Ferdig | `Observability/src/app/shortcuts/page.tsx` (`goKey: x`) |
| `F-078` | Global AI Spør-dialog (`Ctrl/⌘+J`), regel-først (`Uten AI`) og degradering | Ferdig | `Observability/src/components/ask/AskPanel.tsx`, `POST /api/ask/rules` i `PULSE/modules/ask.ts` |
| `F-079` | Mockbar strømmende AI-runtime med Billing Guard og SSE | Ferdig | `PULSE/lib/ai-runtime.ts`, `PULSE/modules/ask.ts` (`POST /api/ask/stream`, `POST /api/ask/stop`, single-flight 409, fjerner `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`) |
| `F-080` | Kontekstfangst fra aktiv side og rad (`Ctrl/⌘+Shift+J` og `a`) med injeksjonsvern | Ferdig | `Observability/src/contexts/AskContext.tsx`, `PULSE/lib/lifeos-context.ts`, `PULSE/lib/sanitize.ts` |
| `F-081` | Nøkkelledede lenker (`[[L1]]`), kildebevis `[n]`-modal og deterministisk tallkontroll | Ferdig | `Observability/src/lib/ask/stream-kit.ts`, `PULSE/lib/number-check.ts`, `GET /api/ai/runs/:runId/refs/:n` |
| `F-082` | SQLite-samtalehistorikk med grener, søk, omdøping og auto-komprimering | Ferdig | `PULSE/lib/ai-conversations.ts` (`ai-studio.sqlite`, `/api/ask/conversations`) |
| `F-083` | Deterministiske tekstkommandoer (`AskActionRegistry`) og Bekreft/Avvis-kort | Ferdig | `PULSE/modules/ask.ts` (`POST /api/ask/rules`, `POST /api/ask/confirm`) |
| `F-084` | Svarmåte (`Rask`/`Grundig`), tilbakemelding, abonnementsvarsel og verifiserte spørringer | Ferdig | `PULSE/lib/ai-runtime.ts`, `PULSE/lib/ai-conversations.ts`, `PULSE/modules/ask.ts` (`POST /api/ask/feedback`) |
| `F-085` | Lagrede personlige prompt-maler | Ferdig | `PULSE/lib/ai-conversations.ts` (`ai_prompts`), `GET/POST/PATCH/DELETE /api/ai/prompts` i `PULSE/modules/ask.ts` |

## Domene D: Endringsønsker, arbeidsliste, varsler og stilletidskø (`F-086` til `F-104`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-086` | Kryptert SQLite-motor (`wishes.sqlite`), livssyklus og null-lekkasje logg | Ferdig | `PULSE/lib/wishes-db.ts` (WAL, `BEGIN IMMEDIATE`, AES-256-GCM på all brukertekst, revisjonslogg `wish_events` uten brukertekst) |
| `F-087` | Dynamisk sidekatalog (`wish-places.ts`) med automatisk rutesjekk-test | Ferdig | `PULSE/lib/wish-places.ts`, `PULSE/lib/wish-places.test.ts` |
| `F-088` | `/wishes`-side, skjema og komplett livssyklusflyt | Ferdig | `PULSE/modules/wishes.ts` (`/api/wishes`), `Observability/src/app/wishes/page.tsx`, `Observability/src/components/wishes/{WishForm,WishDetailDrawer}.tsx` |
| `F-089` | Smart `?fra=`-lenke, avviksvarsel, lenkevakt og `<ReportIssueLink>` | Ferdig | `Observability/src/components/controls/ReportIssueLink.tsx`, `Observability/src/components/wishes/WishForm.tsx`, `PULSE/lib/wish-places.ts` |
| `F-090` | Skjermbilde (`getDisplayMedia`), utklippsliming, drag-and-drop og filvelger | Ferdig | `Observability/src/hooks/useScreenCapture.ts`, `Observability/src/components/wishes/WishAttachmentsField.tsx` |
| `F-091` | Magisk-byte-validering, kvoter, SHA-256 duplikatsjekk og sikker blob-servering | Ferdig | `PULSE/lib/attachment-validator.ts`, `PULSE/lib/wishes-db.ts`, `PULSE/modules/wishes.ts` (`/api/wishes/:id/attachments`) |
| `F-092` | Aktørisolasjon (`lib/actor.ts`), Observer-sperre og `/wishes/access` | Ferdig | `PULSE/lib/actor.ts`, `PULSE/modules/wishes.ts` (`/api/wishes/access`), `Observability/src/app/wishes/access/page.tsx` |
| `F-093` | Utvalg-filter med URL-deling og fasett-telling | Ferdig | `PULSE/lib/wish-filter.ts`, `Observability/src/app/wishes/page.tsx` |
| `F-094` | 12-ukers flytfigur med median ledetid og sammenleggbar tabell | Ferdig | `PULSE/lib/wish-flow.ts`, `Observability/src/components/figures/WishFlowChart.tsx` |
| `F-095` | Agent-brief med kodeoppslag og prompt-injeksjonssitering | Ferdig | `PULSE/lib/wish-agent-brief.ts`, `GET /api/wishes/:id/brief` |
| `F-096` | Kodeagent-bryter, per-ønske godkjenning, atomisk `claim`/`report` og køstatus | Ferdig | `PULSE/lib/wish-agent.ts`, `POST /api/wishes/claim`, `POST /api/wishes/:id/approve`, `POST /api/wishes/:id/report`, `GET /api/wishes/queue` |
| `F-097` | Terminal-CLI for endringsønsker (`TOOLS/Wishes.ts`) | Ferdig | `TOOLS/Wishes.ts` (`list`, `read`, `status`, `create`, `attachments`/`vedlegg`, `claim`, `report`, `agent`, `--json`, kontrolltegnrens, SHA-256 vedleggssjekk, `git merge-base`-kontroll) |
| `F-098` | MCP-verktøy for endringsønsker og arbeidsliste (HTTP og stdio) | Ferdig | `PULSE/modules/mcp-server.ts` og `TOOLS/WishesMcp.ts` (7 `change_wish`-verktøy pluss `worklist`) |
| `F-099` | Føderert Arbeidsliste-feed (`/worklist`, `/api/worklist/v1/*` og 5-min synk) | Ferdig | `PULSE/modules/worklist.ts`, `Observability/src/app/worklist/page.tsx` (`goKey: q`, timing-safe SHA-256 Bearer, HTTPS uten redirect, toveis ferdig-synk) |
| `F-100` | In-app varselbjelle (`<NotificationBell>`) og varsel-API | Ferdig | `PULSE/modules/notifications.ts` (`/api/notifications`, `/api/notifications/read`), `Observability/src/components/NotificationBell.tsx` |
| `F-101` | Varsel-datamodell, faste ikke-sensitive maler og 90-dagers opprydding | Ferdig | `PULSE/modules/notifications.ts` (`ops.sqlite`, `NOTIFICATION_TEMPLATES`, fail-safe `emitNotification()`) |
| `F-102` | Integrasjon av varselbjelle med eksisterende Pulse-kanaler | Ferdig | `PULSE/lib.ts` (`output = "bell"` i `dispatch()`), `PULSE/checks/notification-governor.ts`, `GET /api/notifications/status` |
| `F-103` | Konfigurerbar stilletid (`21:00` til `06:00`) og kryptert `held_mails`-kø | Ferdig | `PULSE/lib/quiet-hours.ts`, `PULSE/lib/mailer.ts`, 1-minutts tømmetick i `PULSE/pulse.ts` |
| `F-104` | At-most-once e-posttjeneste, `MailOutcomeUnknown`, utsendingslogg og maler | Ferdig | `PULSE/lib/mailer.ts`, `PULSE/lib/mail-transport.ts` (`disabled`, `memory`, `gws`, `webhook`), `PULSE/lib/mail-templates.ts` |

## Domene E: Levende dokumentasjonsportal (`/docs` og `/docs/print`) (`F-105` til `F-112`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-105` | Strukturert kapittelmanifest, ordliste, Wiki-sameksistens og stiltest | Ferdig | `DOCUMENTATION/portal/{manifest.json,glossary.json,chapters/01-overview.json .. 07-operations-backup-ci.json}`, `PULSE/modules/docs-portal.ts`, `PULSE/modules/docs-portal.test.ts`, `Observability/src/components/docs/DocsPortalView.tsx` |
| `F-106` | Datadrevne arkitektur- og døgnfigurer i `/docs` med geometritest | Ferdig | `Observability/src/components/docs/DocsFigures.tsx`, `Observability/src/components/docs/DocsFigures.test.tsx` |
| `F-107` | Fire autogenererte live vedlegg (Vedlegg A til D) fra kjørende kode | Ferdig | `PULSE/modules/docs-portal.ts` (`GET /api/docs/portal` genererer sider/moduler/ruter, jobber/døgnplan, `TOOLS`/`Makefile` samt MCP/skills/hooks) |
| `F-108` | Inline fulltekstsøk på `/docs` med norsk diakritikk-folding og `is-found` | Ferdig | `Observability/src/components/docs/DocsPortalView.tsx` (`[data-page-search]`, `search-kit.ts`, `<mark>`-utdrag) |
| `F-109` | Deterministiske SHA-256 kildefingeravtrykk (`portal/state.json`) og driftstatus | Ferdig | `TOOLS/DocsPortalLib.ts`, `DOCUMENTATION/portal/state.json`, live driftstatus i `GET /api/docs/portal` |
| `F-110` | CLI `TOOLS/DocsPortal.ts` (`status`/`stamp`/`check`) og `Makefile`-mål | Ferdig | `TOOLS/DocsPortal.ts`, `make docs-status`, `make docs-stamp` og `make ci` |
| `F-111` | Oppdateringsflyt fra UI, idempotent oppgavebestilling og ukentlig `$0`-kontroll | Ferdig | `POST /api/docs/refresh`, `POST /api/docs/request-update` i `PULSE/modules/docs-portal.ts`, ukentlig jobb `docs-portal-check` i `PULSE/PULSE.toml.example` |
| `F-112` | Dedikert `/docs/print`, valgfri `GET /api/docs/pdf` samt indeks i Søk og Spør | Ferdig | `Observability/src/app/docs/print/page.tsx`, `GET /api/docs/pdf` i `PULSE/modules/docs-portal.ts`, indeksering i `PULSE/modules/search.ts` og `PULSE/modules/ask.ts` |

## Domene F: Egne dashbord, automasjoner, `/workshop`, `/mcp`, `/approvals` og lesemodus (`F-113` til `F-134`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-113` | Deklarative, spørringsdrevne egne dashbord | Ferdig | `PULSE/modules/dashboards.ts` (`ai-studio.sqlite`, `/api/dashboards`), `Observability/src/app/dashboards/page.tsx` (`goKey: b`) |
| `F-114` | Atomisk operasjonsspråk for dashbord-endringer | Ferdig | `PULSE/lib/dashboard-editor.ts`, `POST /api/dashboards/:id/operations` |
| `F-115` | Versjonshistorikk, gjenoppretting, utkast/publisert og «Kontrollert»-merke | Ferdig | `PULSE/modules/dashboards.ts` (`/versions`, `/restore`, `/publish`, `/verify`), `Observability/src/components/dashboards/DashboardEditorModal.tsx` |
| `F-116` | Dashbord-duplisering, kort-nivå historikk og datakilde-forhåndstest | Ferdig | `POST /api/dashboards/:id/duplicate`, `GET /api/dashboards/:id/cards/:cardId/history`, `POST /api/dashboards/:id/sources/test` |
| `F-117` | Startmaler, kort-signatur, favoritter, innlinje omdøping og JSON mal-deling | Ferdig | `PULSE/modules/dashboards.ts` (`/templates`, `/export`), `Observability/src/app/dashboards/page.tsx` |
| `F-118` | `<DashboardCard>` med kryssfiltrering, zoom, datagrunnlag og eksport | Ferdig | `Observability/src/components/dashboards/DashboardCard.tsx` |
| `F-119` | Klient-side render-telemetri og `check_dashboard` | Ferdig | `POST/GET /api/dashboards/:id/reports` i `PULSE/modules/dashboards.ts`, eksponert til AI og MCP |
| `F-120` | Skjemabasert automasjonsplanlegger (tid og betingelsestriggere, maks 10 aktive) | Ferdig | `PULSE/modules/automations.ts` (`/api/automations`), `Observability/src/app/automations/page.tsx` (`goKey: u`) |
| `F-121` | Vedvarende kjørelogg (`automation_runs`), «Kjør nå», «Gjør dette fast» og auto-pause | Ferdig | `PULSE/modules/automations.ts` (`POST /api/automations/:id/run`, `GET /api/automations/:id/runs`, single-flight, 3-feils pause med bjelle-varsel) |
| `F-122` | Godkjenningsstyrt utsending og utkast-pinning for automatiske dashbord-endringer | Ferdig | `PULSE/modules/automations.ts` (`local_only`, `auto_notify`, `approval_required` via `/approvals`, skriver alltid til `draft_spec_json`) |
| `F-123` | Interaktivt `/workshop`-verksted med deklarativt layout-tre og størrelseshåndtak | Ferdig | `PULSE/modules/workshop.ts` (`/api/workshop`), `Observability/src/app/workshop/page.tsx` (`goKey: k`), `Observability/src/components/workshop/WorkshopCanvas.tsx` |
| `F-124` | Opphavsløs `iframe`-sandkasse, streng CSP, WebRTC-sperre og `postMessage`-bro | Ferdig | `Observability/src/components/workshop/WorkshopSandboxFrame.tsx`, `PULSE/modules/workshop.ts` (HMAC-signerte `/api/workshop/scripts/:module/:version.js` og read-only `POST /api/workshop/:id/data`) |
| `F-125` | Typet modul-API, `kit`-runtime og skrivebeskyttede startmoduler med kloning | Ferdig | `PULSE/workshop/{workshop.d.ts,GUIDE.md,kit.js,starter-modules.ts}` |
| `F-126` | `Bun.Transpiler` modulkompilering, escape-skanner, `good_version` og grenseparitetstest | Ferdig | `PULSE/lib/workshop-compiler.ts`, `PULSE/workshop/limits.ts`, `PULSE/modules/workshop.test.ts` |
| `F-127` | Enhetlig `CommandCatalog`, transaksjonell `CommandRunner` (`409`), `undo`/`redo` og nødutgang | Ferdig | `PULSE/lib/workshop-commands.ts` (`BEGIN IMMEDIATE`, optimistisk revisjonslås, `ctrl+alt+shift+r`) |
| `F-128` | Sandkasse-renderrapporter med design-lint, Trygg modus (`?safe=1`) og AI/MCP-verktøy | Ferdig | `POST /api/workshop/:id/reports`, `?safe=1` i `Observability/src/app/workshop/page.tsx`, MCP-verktøy i `PULSE/modules/mcp-server.ts` |
| `F-129` | Integrert Streamable HTTP MCP-server (`POST /mcp`, `GET /mcp`) med policy og Bearer | Ferdig | `PULSE/modules/mcp-server.ts` (JSON-RPC 2.0, `host-guard`/`tailnet-guard`, `LIFEOS_MCP_TOKENS`, `[mcp]`-policy, streng API-CSP på `POST`/`DELETE`) |
| `F-130` | Generelt LifeOS MCP-verktøysett på én side med proveniens og isolasjon | Ferdig | `PULSE/modules/mcp-server.ts` (`sanitize.ts`-innpakning, `via: "mcp"`, audit- og trafikklogg uten argumenter) |
| `F-131` | Maskinlesbar operasjonskatalog og MCP meta-gateway | Ferdig | `PULSE/lib/operation-catalog.ts`, `GET /api/operations`, `list_operations`/`describe_operation`/`call_operation` i `PULSE/modules/mcp-server.ts` |
| `F-132` | Handlingskatalog (`ActionCatalog`), `PendingActions` og bekreftelsesport (`/approvals`) | Ferdig | `PULSE/lib/action-catalog.ts`, `PULSE/modules/approvals.ts` (`/api/approvals`, 72t utløp, krever interaktiv nettleserøkt), `Observability/src/app/approvals/page.tsx` (`goKey: g`) |
| `F-133` | Engangsvisning av krypterte hemmeligheter etter godkjenning (`SecretReveal`) | Ferdig | `POST /api/approvals/:id/secret` i `PULSE/modules/approvals.ts` (`Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, HTTP 410 ved gjentatt forsøk), `Observability/src/components/controls/SecretReveal.tsx` |
| `F-134` | Serverhåndhevet skrivebeskyttet lesemodus | Ferdig | `PULSE/lib/read-only.ts`, `POST/GET /api/system/readonly` i `PULSE/pulse.ts`, `LIFEOS_READ_ONLY=1`, `Observability/src/components/ReadOnlyBanner.tsx` (tvinger publisert dashbord-spec og sperrer eksport/PDF/vedlegg) |

## Domene G: Drift, overvåking, sikkerhetskopi og kvalitet (`F-135` til `F-151`)

| ID | Funksjon | Status | Implementasjon i LifeOS (filstier, ruter, CLI) |
| --- | --- | --- | --- |
| `F-135` | `/jobs`-side, kjøringshistorikk (`ops.sqlite`) og `GET /api/scheduled` | Ferdig | `PULSE/modules/jobs.ts` (`/api/scheduled`, `/api/jobs`), `Observability/src/app/jobs/page.tsx` (`goKey: j`, med `MonthPicker`, `DayCalendar`, `FigureDaySchedule` og `PULSE.user.toml`-overstyring) |
| `F-136` | Helhetlig beredskapssjekk (`TOOLS/Readiness.ts`, `GET /api/readiness`, `make readiness`) | Ferdig | `PULSE/modules/readiness.ts`, `TOOLS/Readiness.ts` (11 strukturerte sjekker med PASS/WARN/FAIL) |
| `F-137` | SQLite lagrings- og WAL-inspektør (`/proc/mounts` og `PRAGMA`) | Ferdig | `PULSE/lib/sqlite-inspector.ts` (kontrollerer `integrity_check`, `wal` og lokalt filsystem) |
| `F-138` | Automatisk rute- og ytelsesprofilering (`TOOLS/RouteAudit.ts`) | Ferdig | `TOOLS/RouteAudit.ts` (statisk rutesjekk i `make ci` pluss `--live` latens- og statuskontroll) |
| `F-139` | Sentral sanert drifts- og aktivitetslogg (`ops-events.ts` og `TOOLS/OpsEvents.ts`) | Ferdig | `PULSE/lib/ops-events.ts`, `PULSE/modules/ops-events.ts` (`GET /api/ops/events`, rekursiv hemmelighetsredaksjon, 90d retensjon), `TOOLS/OpsEvents.ts` |
| `F-140` | Latensmåling og logging av trege HTTP-forespørsler (`http.slow`) | Ferdig | `PULSE/pulse.ts` (`LIFEOS_SLOW_HTTP_MS`, normalisert sti uten spørrestreng) og p50/p95-visning på `/performance` |
| `F-141` | Personvernvennlig HTTP-, API-, widget- og MCP-trafikktelemetri (`/traffic`) | Ferdig | `PULSE/modules/traffic.ts` (`/api/traffic/*`, ingen IP/cookies/spørring, roterende døgn-HMAC, 20k/døgn-tak, 90d retensjon), `Observability/src/app/traffic/page.tsx` (`goKey: r`) |
| `F-142` | `/security` v2 med sikkerhetssignaler, daglig avhengighetssjekk og valgfri TLS-sjekk | Ferdig | `PULSE/modules/security-monitor.ts` (`/api/security/signals`, `/api/security/audit`, `/api/security/status`), `Observability/src/app/security/page.tsx` (`goKey: s`) |
| `F-143` | Dynamisk `/privacy` generert fra live kjøretidskonfigurasjon | Ferdig | `PULSE/modules/privacy.ts` (`GET /api/system/transparency`), `Observability/src/app/privacy/page.tsx` (`goKey: p`) |
| `F-144` | Komplett sentral modulbryter-styring i `lib/modules.ts` og `PULSE.toml.example` | Ferdig | `PULSE/lib/modules.ts`, `PULSE/PULSE.toml.example`, `/api/config/modules` |
| `F-145` | Konsistent SQLite- og konfigurasjonsbackup med SHA-256 verifisering | Ferdig | `TOOLS/Backup.ts` (`backup` med `VACUUM INTO`, `verify`, rotasjon via `BACKUP_HISTORY_KEEP`, ekskluderer `.data-key`/`.env*`), `make backup` og nattlig `runtime-backup`-jobb |
| `F-146` | Planlagt nattlig opprydding og retensjon (`TOOLS/PruneRuntime.ts`) | Ferdig | `TOOLS/PruneRuntime.ts` (JSONL-beskjæring over 25 MB og SQLite-retensjon 14d/30d/90d) og nattlig `runtime-prune`-jobb |
| `F-147` | Deterministisk lekkasjevakt (`TOOLS/PublicRepoGuard.ts`) og `SecretScan.ts`-fallback | Ferdig | `TOOLS/PublicRepoGuard.ts` (nøkkelprefikser, valgfri lokal blokkliste, AI-attribusjon, designbrudd), `TOOLS/SecretScan.ts` (lokal regex/entropi-fallback), kjørt i `make test` og `make ci` |
| `F-148` | Selvhostet CI-kvalitetsport (`make ci` og `.forgejo/workflows/ci.yml`) | Ferdig | `Makefile`, `scripts/lifeos-ctl.sh`, `.forgejo/workflows/ci.yml` (`runs-on: ubuntu-24.04`), `make audit` og `.forgejo/workflows/audit.yml` (`bun audit` mot låsefilene) |
| `F-149` | Bruksgrense-bevissthet og 429-pause i `TOOLS/ContinuousRunner.ts` | Ferdig | `TOOLS/ContinuousRunner.ts` (sjekker `/api/usage/limits?refresh=1` og `LIFEOS_CONTINUOUS_MAX_UTIL_PCT`; vinduer forbi reset og tall eldre enn 15 min gir ingen pause, men en linje om ukjent bruk i digesten; bruksgrensemeldinger fra Claude CLI teller som 429; `--dry-run` viser om agentene ville pauset), synlig på `/harness`. `PULSE/modules/usage.ts` henter nye Claude-tall når cachen er eldre enn 10 min eller forbi reset |
| `F-150` | Kompakt mobil- og widget-aggregerings-API samt Scriptable-widget | Ferdig | `PULSE/modules/mobile-summary.ts` (`GET /api/mobile/summary` med 1,5s fail-soft budsjett), `PULSE/Widgets/PulseOverview.js`, `PULSE/Widgets/README.md` |
| `F-151` | PWA-manifest og berøringsoptimalisering | Ferdig | `Observability/public/manifest.webmanifest`, `Observability/src/app/layout.tsx`, `Observability/src/lib/theme-script.ts` (`theme-color`), berøringsmål `>= 40px` |

## Arkitekturavgrensninger

Flere mønstre som hører hjemme i store flerbrukersystemer eller rene forbrukerapper er bevisst valgt bort i LifeOS for å holde sikkerhetsflaten liten, driften lokal og koden enkel å vedlikeholde:

- **Enkeltbruker over loopback og Tailscale Serve i stedet for flerbruker-autentisering**: Pulse binder alltid til `127.0.0.1` og sikres ved fjerntilgang av Tailscale Serve sammen med `PULSE/lib/host-guard.ts` og `PULSE/lib/tailnet-guard.ts`. Flerbruker-identitetstjenere (som Entra ID), RBAC-rollematriser, Passkeys/2FA, OAuth-servere og brukerimpersonering er derfor bevisst utelatt. Behovet for sikker visning og deling dekkes i stedet av serverhåndhevet lesemodus (`F-134`), mens maskinkall til `/mcp` og `/api/worklist/v1/*` bruker valgfrie timing-safe SHA-256 Bearer-nøkler (`F-099`, `F-129`).
- **Responsiv webflate, PWA og Scriptable-widgets i stedet for separat native mobilapp**: Ved å kombinere responsivt oppsett, installerbart PWA-manifest (`F-151`), to Scriptable-widgets (`PulseOverview.js` og `AiLimits.js`), Siri Shortcuts og Tex/Relay får brukeren full mobiltilgang over Tailscale uten separat mobilkodebase, appbutikk-distribusjon eller dype app-lenker.
- **Seks kanoniske temaer og nøktern bevegelse i stedet for eksterne merkevarepaletter**: LifeOS holder én konsekvent visuell kontrakt (`docs/design-system.md`) med eksplisitt `data-motion="off"`-bryter og uten tunge dekorasjons- eller markedsføringsanimasjoner.
- **Lokal Bun-prosess og `systemd --user` / `launchd` i stedet for container-orkestrering**: Hele plattformen kjører direkte på verten med lokal SQLite (`WAL`), lokale sikkerhetskopier (`VACUUM INTO`) og uten multi-tenant container-orkestrering eller offentlige, uautentiserte token-lenker.
