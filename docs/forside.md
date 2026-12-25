# Forsiden i Pulse: hva den skal svare på

Analyse før bygging, 24. desember 2026. Pulse har 59 ruter: 47 i menyen og 12 skjulte. Forsiden var TELOS-siden, den samme som ligger på `/telos`. Den viser retning og
mål, men ikke hva som venter eller hva som har skjedd.

## Sidene og hva de svarer på

| Område | Sider | Spørsmålet de svarer på |
| --- | --- | --- |
| Oversikt | `/telos`, `/life` | Hva er retningen, og hvordan står det til på hvert livsområde? |
| Oversikt | `/work`, `/worklist` | Hvilke oppgaver er åpne, og hvor kommer de fra? |
| Oversikt | `/dashboards` | Hva sier kortene jeg har laget selv? |
| Områder | `/health`, `/anatomy` | Hvordan er helsen, og hvor i kroppen er det? |
| Områder | `/finances`, `/business`, `/services`, `/growth` | Hva kommer inn og går ut, og hva tilbyr jeg? |
| Områder | `/content`, `/local`, `/travel`, `/gear`, `/books`, `/air` | Hva har jeg, hvor har jeg vært, og hva skjer rundt meg? |
| Kunnskap | `/memory`, `/synapse`, `/x-likes`, `/pages` | Hva husker systemet, og hvor la jeg det? |
| Kunnskap | `/atlas`, `/docs`, `/workshop` | Hva eier jeg, hvordan virker det, og kan jeg bygge en egen visning? |
| Drift, agenter | `/agents`, `/harness`, `/voice`, `/assistant`, `/algorithm`, `/skills`, `/hooks` | Hvem arbeider nå, med hva, og etter hvilke regler? |
| Drift, styring | `/approvals`, `/wishes`, `/upgrades`, `/automations`, `/bunker`, `/arbol` | Hva må jeg si ja eller nei til? |
| Drift, system | `/jobs`, `/usage`, `/performance`, `/traffic`, `/security`, `/privacy`, `/conduit`, `/ledger`, `/shortcuts` | Gikk jobbene, hvor mye kvote er igjen, og er alt trygt? |

## Det som venter på ham, og hvor det vises i dag

| Hva | Kilde | I dag | Kan svares på fra nettleseren |
| --- | --- | --- | --- |
| Godkjenninger, utløper etter 72 timer | `GET /api/approvals` | `/approvals` | Ja, `approve` og `reject` |
| Engangsnøkler som ikke er hentet | samme | `/approvals`, fanen Behandlet | Ja, på siden selv |
| Jobber der siste kjøring feilet | `GET /api/jobs/runs` | `/jobs`, fanen Historikk | Ja, `run` for Pulse-jobber |
| Åpne spørsmål i `CONTINUOUS`, med anbefalt svar | `GET /api/harness` | Nederst på `/harness` | Nei, svaret skrives med `ContinuousRunner.ts answer` |
| Grener som venter på godkjenning | samme | Ikke vist | Nei, de slås sammen i repoet |
| Ønsker som mangler et svar, eller som venter på kodeagenten | `GET /api/worklist`, `/api/wishes/queue` | `/wishes` | Ja, på siden selv |
| Automasjoner satt på pause etter feil | `GET /api/automations` | `/automations` | Ja, på siden selv |
| Forslag til forbedringer | `GET /api/worklist`, `/api/hypotheses` | `/upgrades` | Ja, `accept` og `reject` |

Åtte ting, sju sider, og ingen av dem er forsiden. Varselbjellen teller, men sier ikke hva som er anbefalt.

## Det som skjer av seg selv

- Pulse-jobbene i `PULSE.toml` og `PULSE.user.toml`, tidtakere i systemd, Arbol og Hermes. Kjøringene ligger i `job_runs`.
- `continuous-tasks-daily` arbeider videre på målene i `CONTINUOUS`.
- Automasjonene kjører hvert minutt når vilkåret slår til, og arbeidslisten synkes hvert femte minutt.
- Øktene med agenter skriver fremdriften sin i `work.json`, som `/api/algorithm` leser.

## Sider som overlapper

- `/` og `/telos` var samme side. `/life` og `/telos` viser begge mål og neste steg.
- `/work`, `/worklist` og `/harness` lister alle oppgaver. `/worklist` samler de andre.
- `/jobs`, `/arbol`, `/automations` og `/assistant` viser alle planlagte kjøringer.
- `/usage` og `/performance` viser begge kvoter. `/memory`, `/knowledge` og `/system` går til det samme arkivet.
- `/hypotheses`, `/assets`, `/knowledge` og `/projects` er bare viderekoblinger.

## De fem spørsmålene forsiden svarer på

1. Må jeg gjøre noe, eller går alt som det skal? **Setningen øverst.**
2. Hva venter på meg, og hva er anbefalt? **«Venter på deg», alt i én bunke, det som haster mest først.**
3. Hva har skjedd, hva arbeider nå, og hva feilet? **«Det som skjer».**
4. Hva er neste steg, og hvor langt har jeg kommet? **Fanene Oppgaver, Mål, Jobber og Forbruk.**
5. Hvor finner jeg det andre? **Skrivelinjen og fanen Alle sider.**

## Løsningen

- `/` får en egen, liten forside. Alle andre sider ligger urørt på dagens adresser og er dypdykket. Den gamle forsiden er den samme komponenten som `/telos`, så den beholdes uten
  en kopi.
- Den er en egen side i Next-appen og ikke en egen HTML-fil, som i training-health. Tastaturmotoren, søket, Spør-panelet, lesemodus, Observer-modus og modulbryterne er allerede satt
  sammen der. En egen fil måtte ha gjentatt alt dette.
- Adressen avgjør visningen: den nye på port 31338, den gamle, som er styrende, på alle andre. Det leses før siden tegnes og settes som `data-visning` på `<html>`. Pulse leverer ferdige filer, så tjeneren trenger bare å godta porten.
- De åtte utseendene føres inn i navnene som finnes i `globals.css`. Alle sidene følger dem uten å skrives om. De seks temaene fra før blir værende i velgeren.
- Forsiden leser bare adressene over. Den skriver bare med rutene som finnes: `approve`, `reject`, `accept` og `run`. Det som ikke kan angres, spør én gang først.
- `GET /api/usage/limits` og `GET /api/upgrades` brukes ikke av seg selv, for den første henter nye tall utenfra og den andre rydder i køen. Forsiden bruker lesingene over.
- Bak «Vis alt»: resten av bunken. Bak en rad: grunnlaget, navnet på jobben eller grenen, og lenken til siden det gjelder.

## Det som kan tas bort senere

- Viderekoblingene over, og den ene av `/usage` og `/performance`.
- Varselbjellen, når «Venter på deg» har vært i bruk en stund.
- `/life`, når neste steg og mål bare vises på forsiden og `/telos`.
