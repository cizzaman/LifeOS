# Publisering til den offentlige GitHub-kopien

Forgejo er hovedkilden. Den offentlige kopien på GitHub får aldri historikken derfra, fordi mellomcommitene kan inneholde driftsdetaljer som senere er ryddet bort. I stedet får GitHub én renset commit per utgivelse oppå sin egen main.

## Slik virker skriptet

`scripts/publish-public.sh`:

1. henter main fra GitHub og main fra Forgejo (eller treet du gir med `--source`);
2. lager én commit med treet fra Forgejo og GitHub main som eneste forelder (`git commit-tree`), med meldingen «Publiserer utgivelsen ÅÅÅÅ-MM-DD» eller den du gir med `--message`;
3. stopper hvis forfatter- eller committeradressen ikke er den samme som på GitHub main;
4. skanner forskjellen fra GitHub main med gitleaks (verdiene sladdes) og hele det nye treet med `PublicRepoGuard.ts` mot blokklisten, også de byggede filene under `Observability/out/`. Treet hentes med en midlertidig indeks (`git read-tree` og `git checkout-index`), ikke `git archive`, så regler i `.gitattributes` ikke kan holde filer utenfor. Skriptet stopper på symlenker og på tekstfiler over 2 MB, fordi vakten hopper over dem;
5. lister filer som er nye eller endret siden GitHub main og ikke blir skannet: det git regner som binært, og det vakten hopper over som binært (endelse i vaktens egen liste eller NUL-byte i starten, også når git leser filen som tekst). Listen, størrelsesgrensen og binærtesten hentes fra vakten selv;
6. stopper uten `--push` og skriver ut hva som ville blitt pushet;
7. med `--push`: stopper hvis listen over filer som ikke er skannet, ikke er tom og `--allow-binary` mangler, sjekker at GitHub main ikke har flyttet seg siden henting, og pusher bare den nye commiten til main, aldri med force.

## Bruk

```bash
# Tørrkjøring: skanner og viser commiten
scripts/publish-public.sh --remote https://github.com/<eier>/LifeOS.git

# Publiser, bare etter at eieren har sagt ja og har sett listen over filer som ikke er skannet
scripts/publish-public.sh --remote https://github.com/<eier>/LifeOS.git --push --allow-binary
```

`LIFEOS_PUBLIC_REMOTE` kan brukes i stedet for `--remote`. Målet må være `https://github.com/...` eller `git@github.com:...`; alt annet, også Forgejo, stopper skriptet.

## Blokklisten

Blokklisten er en JSON-fil i samme format som `PublicRepoGuard.ts` leser:

```json
{
  "forbiddenPatterns": ["maskinnavn-[0-9]+", "tailnettnavn", "brukernavn", "fullt navn"],
  "allowPaths": []
}
```

Mønstrene er regulære uttrykk uten skille på store og små bokstaver. Skriptet leser `--blocklist <sti>`, ellers `LIFEOS_REPO_GUARD_CONFIG`, ellers `~/.config/LIFEOS/USER/CONFIG/repo-guard.json`, og stopper hvis filen mangler eller ikke har mønstre. Den samme filen brukes av `make test`, så treet skal være rent mot den hele tiden.

## Hva som hører hjemme hvor

Maskinnavn, tailnettadresser, hjemmestier, navn på private repoer og personnavn står i USER-oppsettet, ikke i dette repoet. Testdata bruker `/home/user`, `/Users/user` og oppdiktede navn. Kjente gitleaks-treff i filer fra upstream står i `.gitleaksignore`; nye testverdier som ligner nøkler, merkes med `gitleaks:allow` på linjen.

Byggede filer under `Observability/out/` speiler kildekoden fra siste `make build`. Bygg på nytt før publisering hvis kilden er ryddet etter forrige bygg.
