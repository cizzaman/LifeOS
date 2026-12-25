# Oppsett av Tex / Relay (Text your DA)

Tex / Relay lar deg sende tekst, talemeldinger og bilder direkte til din Digital Assistant (DA) fra mobilen, med 100% lokal lydtranskripsjon og deterministisk sikkerhetsvakt (`TextingGuard.hook.ts`).

To transportløsninger støttes ut av boksen, enten hver for seg eller samtidig (`"transport": "both"`):

1. **Telegram på Linux (anbefalt for norske numre):** 0 kr, krever ingen betalt SMS/Linq-plan, alltid på med `systemd --user`, lokal GPU-akselerert norsk/engelsk NB-Whisper på en NVIDIA-GPU (for eksempel RTX 4070 Ti), og innebygde Ja/Nei-godkjenningsknapper.
2. **Linq (iMessage) + Cloudflare Worker på macOS eller Linux:** Gir native iMessage med tapbacks (`👀`, `👍`, `👎`, `❤️`), sikker webhook-kø i Cloudflare KV med 24 timers utløp, og lokal `mlx_whisper` på Apple Silicon.

## 1. Initialiser brukerkonfigurasjon

Kjør init-kommandoen for å opprette `~/.claude/LIFEOS/USER/RELAY/config.json`, `secrets/` (chmod `0700`) og cache-kataloger under `~/.cache/lifeos-relay/`:

```bash
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts init
```

Alle hemmeligheter lagres som egne filer med `chmod 600` under `~/.claude/LIFEOS/USER/RELAY/secrets/`. Legg aldri tokens rett inn i `config.json` eller i git. Konfigurasjonsvalideringen avviser inline-tokens automatisk.

## 2. Alternativ A: Telegram på Linux (anbefalt)

### Steg 1: Opprett bot og finn egen bruker-ID
1. Åpne `@BotFather` i Telegram og kjør `/newbot`.
2. Lagre tokenet lokalt:
   ```bash
   umask 077
   printf '%s\n' 'DIN_BOT_TOKEN' > ~/.claude/LIFEOS/USER/RELAY/secrets/telegram-bot-token
   ```
3. Send én melding til den nye boten, og finn din egen numeriske Telegram user ID / chat ID (for eksempel via `@userinfobot` eller `getUpdates`).

### Steg 2: Konfigurer `~/.claude/LIFEOS/USER/RELAY/config.json`

```json
{
  "transport": "telegram",
  "allowedSenders": ["123456789"],
  "guardScope": "strict",
  "whisper": {
    "backend": "auto",
    "model": "NbAiLab/nb-whisper-medium",
    "language": "auto",
    "device": "auto"
  },
  "claude": {
    "binary": "claude",
    "timeoutMs": 1800000,
    "maxTurns": 40,
    "progressFirstMs": 120000,
    "progressIntervalMs": 600000,
    "maxProgressUpdates": 3
  },
  "telegram": {
    "botTokenFile": "~/.claude/LIFEOS/USER/RELAY/secrets/telegram-bot-token",
    "allowedChatIds": ["123456789"],
    "pollTimeoutSeconds": 25
  },
  "voiceReply": {
    "enabled": false,
    "maxSentences": 2
  }
}
```

### Steg 3: Lokal NB-Whisper på GPU (for eksempel RTX 4070 Ti)

Broen bruker automatisk `RELAY/transcribe/nb_whisper_runner.py`. Den konverterer `.ogg`, `.opus`, `.m4a`, `.caf` og `.mp3` til 16 kHz mono WAV via `ffmpeg` inne i `~/.cache/lifeos-relay/audio/` (aldri i `/tmp`), og velger `cuda` (`float16`) automatisk når NVIDIA GPU finnes.

For raskest oppstart kan du forhåndsinstallere en lokal venv én gang:

```bash
uv venv ~/.cache/lifeos-relay/venv
uv pip install --python ~/.cache/lifeos-relay/venv/bin/python faster-whisper
```

Uten egen venv kjører transkripsjonen automatisk via `uv run --with faster-whisper`.

Test lokalt på en lydfil:

```bash
bun ~/.claude/LIFEOS/RELAY/transcribe/transcribe.ts ~/Downloads/test.ogg
```

### Steg 4: Installer som `systemd --user`-tjeneste

```bash
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts check
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts install
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts status
```

Tjenesten installeres som `~/.config/systemd/user/com.lifeos.relay.service` med automatisk omstart (`Restart=on-failure`). For å la brukertjenesten kjøre etter utlogging på Linux:

```bash
loginctl enable-linger "$USER"
```

Se logger med:

```bash
journalctl --user -u com.lifeos.relay.service -f
```

## 3. Alternativ B: Linq (iMessage) + Cloudflare Worker på macOS

### Steg 1: Rull ut Cloudflare Worker
1. Installer og logg inn i `wrangler`:
   ```bash
   bun add -g wrangler
   wrangler login
   ```
2. Kjør førstegangsoppsett (oppretter KV-namespace, genererer sterke 32-byte tokens med `chmod 600`, setter Cloudflare secrets og ruller ut):
   ```bash
   bun ~/.claude/LIFEOS/RELAY/worker/deploy.ts first --sender +4790000000
   ```
3. Legg inn Linq API-nøkkelen:
   ```bash
   umask 077
   printf '%s\n' 'DIN_LINQ_API_KEY' > ~/.claude/LIFEOS/USER/RELAY/secrets/linq-api-key
   ```
4. Registrer webhooken hos Linq:
   ```bash
   bun ~/.claude/LIFEOS/RELAY/worker/LinqSetup.ts --register --worker-url https://lifeos-relay-worker.<subdomene>.workers.dev
   ```

### Steg 2: Lokal `mlx_whisper` på Apple Silicon (macOS)

```bash
pipx install mlx-whisper
brew install ffmpeg
```

Sett `"transport": "linq"` (eller `"both"`) i `~/.claude/LIFEOS/USER/RELAY/config.json` med `worker.url`, `worker.tokenFile` og `worker.linqApiKeyFile`.

### Steg 3: Installer `launchd`-agent på macOS

```bash
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts check
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts install
```

Dette installerer `~/Library/LaunchAgents/com.lifeos.relay.plist` med `RunAtLoad` og `KeepAlive`, og logger til `~/.cache/lifeos-relay/logs/`.

## 4. Aktiver `TextingGuard.hook.ts`

Sørg for at `TextingGuard.hook.ts` er registrert som `PreToolUse`-hook i Claude Code-oppsettet (`~/.claude/settings.json` / `hooks.json`). Hooken aktiveres kun når `LIFEOS_TEXTING_SESSION=1` er satt av Relay-broen, så vanlige terminaløkter påvirkes aldri.

## 5. Feilsøking og drift

* Sjekk konfigurasjon, hemmeligheter, whisper-backend og hooks:
  `bun ~/.claude/LIFEOS/RELAY/bridge/relay.ts --check`
* Kjør én enkel poll-runde uten bakgrunnsløkke:
  `bun ~/.claude/LIFEOS/RELAY/bridge/relay.ts --once`
* Vis tråder og ventende godkjenninger:
  `bun ~/.claude/LIFEOS/RELAY/bridge/relay.ts --status`
* Avinstaller tjenesten:
  `bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts uninstall`
