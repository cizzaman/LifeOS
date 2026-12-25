# Voice Inbox: Lokal taleopptak-innboks til Claude Code og bloggutkast

Voice Inbox er en 100 % lokal-først lyd-til-kunnskap-pipeline i LifeOS. Du snakker inn et notat, et gjøremål eller en artikkelidé på iPhone eller en fysisk diktafon (som Plaud). Når lydfilen lander i `~/Opptak/inn`, tar maskinen over automatisk:

1. Filen sjekkes for stabil størrelse i 2 sekunder slik at halvferdig synkronisering aldri leses for tidlig.
2. `ffmpeg` normaliserer lyden til 16 kHz mono WAV i `~/.cache/lifeos-voice-inbox/` (aldri `/tmp`).
3. **NB-Whisper** (Nasjonalbibliotekets norske Whisper-modell, med automatisk støtte for engelsk) transkriberer opptaket lokalt på GPU eller Apple Silicon.
4. **Claude Code** (`claude -p`) strukturerer transkripsjonen til et rent Markdown-notat med gjøremål, eller kjører en to-stegs blogg-pipeline som lager komplett utkast og toppbilde-brief.
5. Ferdig Markdown skrives atomisk til `~/Opptak/ut` eller `~/Opptak/blogg`, lydfilen flyttes til `~/Opptak/arkiv`, og SHA-256-hashen registreres for full duplikatbeskyttelse.

## Mappestruktur

Standardmappene opprettes under `~/Opptak` (kan endres i `config.json`):

| Mappe | Formål |
| --- | --- |
| `~/Opptak/inn` | Innboks der lydfiler lander fra iPhone, Plaud, Syncthing eller Taildrop |
| `~/Opptak/ut` | Ferdige Markdown-notater og gjøremål (`YYYY-MM-DD-<slug>.md`) |
| `~/Opptak/blogg` | Ferdige bloggpakker (`YYYY-MM-DD-<slug>/draft.md`, `transcript.md`, `cover-brief.md`) |
| `~/Opptak/arkiv` | Behandlede lydfiler etter vellykket kjøring |
| `~/Opptak/feil` | Lydfiler som feilet etter gjentatte forsøk, sammen med `<filnavn>.error.txt` |
| `~/.cache/lifeos-voice-inbox` | Midlertidig 16 kHz WAV-konvertering (slettes automatisk etter kjøring) |
| `~/.local/state/lifeos-voice-inbox/processed.json` | SHA-256-register som hindrer dobbel behandling |

Støttede lydformater: `.m4a`, `.mp3`, `.wav`, `.ogg`, `.opus`, `.flac`, `.aac`, `.webm`, `.caf`.

## Trinn 1: Installer NB-Whisper lokalt

### På Linux med NVIDIA-GPU (for eksempel RTX 4070 Ti)

Bruk en egen Python-venv slik at system-Python forblir urørt. Voice Inbox finner automatisk `~/.local/share/lifeos-voice-inbox/.venv/bin/python3` hvis den finnes.

```bash
sudo apt-get update && sudo apt-get install -y ffmpeg
mkdir -p ~/.local/share/lifeos-voice-inbox
python3 -m venv ~/.local/share/lifeos-voice-inbox/.venv
~/.local/share/lifeos-voice-inbox/.venv/bin/pip install --upgrade pip
~/.local/share/lifeos-voice-inbox/.venv/bin/pip install faster-whisper
```

Standardmodellen er `NbAiLab/nb-whisper-medium`, som gir høy presisjon på norsk bokmål, nynorsk og dialekter og kjører svært raskt på RTX 4070 Ti med CUDA (`float16`). Du kan også bruke `NbAiLab/nb-whisper-large` eller `large-v3-turbo` i `config.json`.

Merk: Hvis du vil sikre at CUDA-biblioteker (cuDNN) alltid er tilgjengelige for `ctranslate2`, kan du installere `nvidia-cudnn-cu12` i samme venv. Hvis CUDA av en eller annen grunn ikke er tilgjengelig, faller `nb_whisper.py` automatisk og pent tilbake til CPU (`int8`).

### På MacBook Pro (macOS med Apple Silicon)

```bash
brew install ffmpeg
mkdir -p ~/.local/share/lifeos-voice-inbox
python3 -m venv ~/.local/share/lifeos-voice-inbox/.venv
~/.local/share/lifeos-voice-inbox/.venv/bin/pip install --upgrade pip
~/.local/share/lifeos-voice-inbox/.venv/bin/pip install mlx-whisper
```

Når `backend` står på `auto` på Apple Silicon, velger `nb_whisper.py` automatisk `mlx_whisper` og mapper `NbAiLab/nb-whisper-medium` til `mlx-community/nb-whisper-medium-mlx`.

### Alternativ: `whisper-cli` (whisper.cpp)

Hvis du foretrekker `whisper.cpp`, sett `"backend": "whisper-cli"` og `"whisperCliModelPath"` i `config.json`.

## Trinn 2: Opprett mapper og aktiver mappevokter

Fra repoet (eller fra `~/.claude/LIFEOS/` etter installasjon):

```bash
# Forhåndsvis hva som opprettes uten å gjøre endringer
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts install --dry-run

# Opprett ~/Opptak/*, standard config.json og aktiver bakgrunnstjenesten
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts install

# Kontroller verktøy, Whisper-backend og tjenestestatus
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts check
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts status
```

Hva installeren setter opp:

- **Linux**: Oppretter `~/.config/systemd/user/com.lifeos.voice-inbox.path` og `com.lifeos.voice-inbox.service`, og aktiverer `.path`-enheten med `systemctl --user enable --now`. Når en ny fil lander i `~/Opptak/inn`, trigges `cli.ts scan` umiddelbart, og prosessen bruker 0 MB RAM/VRAM mellom opptakene.
- **macOS**: Oppretter `~/Library/LaunchAgents/com.lifeos.voice-inbox.plist` med `WatchPaths` rettet mot `~/Opptak/inn`, og laster den med `launchctl bootstrap`.

Vil du bare opprette mappene og `config.json` uten bakgrunnstjeneste, kjør `cli.ts install --init`.

## Trinn 3: Koble til opptakskilder

### iPhone Taleopptak via iCloud Drive (macOS)

1. Opprett mappen `Opptak/inn` i iCloud Drive, eller lag en symlink fra `~/Opptak/inn` til `~/Library/Mobile Documents/com~apple~CloudDocs/Opptak/inn`.
2. Lag en kort Apple Snarvei på iPhone:
   - Motta lydfiler fra Del-arket (i Taleopptak-appen: trykk på opptaket, velg Del og velg snarveien).
   - Be eventuelt om et kort prefiks (`notat-`, `todo-`, `blogg-`) eller bruk dato som filnavn.
   - Lagre filen i iCloud Drive under `Opptak/inn`.
3. Så snart iCloud synkroniserer filen ferdig til MacBook Pro (Voice Inbox ignorerer `.icloud`-plassholdere og venter til filstørrelsen er stabil), starter transkripsjonen automatisk.

### Plaud Note eller annen diktafon

- Eksporter lydfilen (`.m4a`, `.mp3` eller `.wav`) fra Plaud-appen til iCloud Drive (`Opptak/inn`) eller via Del til Syncthing / Taildrop.
- Alternativt kan du koble en USB-diktafon til maskinen og kopiere opptakene rett inn i `~/Opptak/inn`.

### Syncthing eller Tailscale Taildrop rett til GPU-maskinen

For raskest mulig GPU-transkripsjon anbefales levering direkte til Linux-maskinen med GPU-en:

- **Syncthing**: Del en mappe mellom iPhone/Mac og `~/Opptak/inn` på GPU-maskinen. Voice Inbox hopper automatisk over midlertidige `.syncthing`- og `.tmp`-filer mens filen overføres.
- **Tailscale Taildrop**: Send lydfilen fra iPhone med Taildrop til GPU-maskinen, og flytt mottatte filer til `~/Opptak/inn` (for eksempel med `tailscale file get ~/Opptak/inn`).

## Filnavnprefikser og blogg-pipelinen

Du kan styre behandlingsmåten direkte med prefiks på filnavnet, eller la `auto` velge basert på innholdet:

| Prefiks | Modus | Resultat |
| --- | --- | --- |
| `blogg-`, `blog-`, `artikkel-`, `innlegg-` | `blog` | Mappe `~/Opptak/blogg/YYYY-MM-DD-<slug>/` med `draft.md`, `transcript.md` og `cover-brief.md` |
| `todo-`, `gjoremal-`, `gjøremål-`, `oppgave-` | `todo` | `~/Opptak/ut/YYYY-MM-DD-<slug>.md` med fokus på sjekkliste (`- [ ]`), ansvarlig og frist |
| `notat-`, `note-`, `mote-`, `møte-` | `note` | `~/Opptak/ut/YYYY-MM-DD-<slug>.md` med sammendrag, gjøremål, nøkkelpunkter, beslutninger og renset transkripsjon |
| (annet filnavn) | `auto` | Claude Code klassifiserer opptaket til `note`, `todo`, `blog` eller `both` |

### Hva blogg-pipelinen produserer

Når et opptak behandles i `blog`-modus, kjører Voice Inbox to tydelige steg mot `claude -p`:

1. **Plan og vinkling (`prompts/blog-plan.md`)**: Velger kjerneidé, vinkling og skarpe seksjonsoverskrifter strengt forankret i det som faktisk ble sagt i opptaket.
2. **Utkast og toppbilde-brief (`prompts/blog.md`)**: Skriver hele artikkelutkastet i ren Markdown (uten AI-klisjeer eller tankestrek som tegnsetting) og lager en komplett bilde-brief klar for Nano Banana eller Art-skillen.

Resultatet lagres samlet i `~/Opptak/blogg/YYYY-MM-DD-<slug>/`:

- `draft.md`: Ferdig artikkelutkast med YAML frontmatter (kompatibel med LifeOS/Pulse Wiki og Obsidian), inkludert `cover_prompt` og lenker til de to andre filene.
- `transcript.md`: Renset transkripsjon pluss rå tidsstemplede segmenter fra NB-Whisper.
- `cover-brief.md`: Visuelt konsept, stil, komposisjon, fargepalett, format (`16:9`), ferdig bildeprompt, negativ prompt og alt-tekst.

## Konfigurasjon

Konfigurasjonen leses fra `~/.claude/LIFEOS/USER/VOICE_INBOX/config.json` (eller stien i miljøvariabelen `LIFEOS_VOICE_INBOX_CONFIG`). Se malen i `LifeOS/install/LIFEOS/VOICE_INBOX/config.example.json`.

Viktige valgmuligheter:

- `whisper.model`: Standard `NbAiLab/nb-whisper-medium`. Kan settes til `NbAiLab/nb-whisper-large` eller `large-v3-turbo`.
- `whisper.language`: Standard `auto` (støtter både norsk og engelsk sømløst). Kan låses til `no` eller `en`.
- `hooks.exportTodoIcs`: Sett til `true` for å skrive en lokal `.ics`-kalenderfil i `~/Opptak/ut/kalender/` når et opptak inneholder gjøremål med konkret dato (`YYYY-MM-DD`).
- `notify`: Av som standard. Støtter ntfy, Telegram og lokal e-postkommando. Tokens leses alltid fra miljøvariabler (`ntfyTokenEnv`, `telegramBotTokenEnv`) og skrives aldri til logg eller feilrapporter.

## CLI-kommandoer

```bash
# Behandle en enkelt fil manuelt (nyttig ved testing)
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts process ~/Opptak/inn/blogg-ide.m4a --mode blog --dry-run

# Skann innboksen en gang og behandle alle nye filer
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts scan

# Kjor kontinuerlig mappevokter i forgrunnen (fs.watch + fallback hvert 15. sekund)
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts watch --interval 15

# Vis status, antall behandlede opptak og aktiv Whisper-backend
bun LifeOS/install/LIFEOS/VOICE_INBOX/cli.ts status
```

## Feilsøking

- **En lydfil havnet i `~/Opptak/feil`**: Åpne tilhørende `.error.txt`-fil i samme mappe. Den viser tidsstempel, SHA-256, hvilken fase som feilet (`transcribe`, `note`, `blog`, `write`) og nøyaktig feilmelding.
- **Samme lydfil må kjøres på nytt**: Voice Inbox hopper over filer hvis SHA-256 allerede finnes i `processed.json`. Bruk `--force` med `cli.ts process <fil> --force` for å tvinge ny kjøring.
- **Lydfilen plukkes ikke opp i innboksen**: Kontroller med `cli.ts status` at mappen eksisterer, at filendelsen støttes, og at filen ikke har en midlertidig endelse som `.part` eller `.icloud`.
- **Logg for bakgrunnstjenesten**:
  - Linux: `journalctl --user -u com.lifeos.voice-inbox.service -n 50`
  - macOS: `tail -n 50 ~/.local/state/lifeos-voice-inbox/launchd.log`
