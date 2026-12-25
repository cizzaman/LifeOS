# Desktop Dictation Setup (macOS and Linux / Omarchy)

LifeOS Desktop Dictation gives you one consistent voice workflow across both macOS (MacBook Pro / MacBook Air) and Linux / Omarchy (local GPU workstation). Both platforms share the same state machine, two-mode trigger semantics, instant audio preroll buffer, and CLI entrypoint.

## How the Two-Mode Trigger Works

Every trigger (foot pedal or `Right Ctrl+J`) goes through `LIFEOS/DICTATION/state-machine.ts` with a configurable `tapThresholdMs` (default `400` ms):

1. **Short tap (`< 400ms`) for long monologues (no Enter):**
   - From `idle`: starts dictation immediately and latches into `monologue` mode when released.
   - From `monologue`: stops dictation, waits for transcription and paste to complete, and does **not** press Enter so you can review or edit before sending.
2. **Hold (`>= 400ms`) for quick prompts (automatic Enter):**
   - From `idle`: records while you hold the pedal or key.
   - On release: stops dictation, waits until the pasted text has settled (via history DB polling on macOS or completed local transcription on Linux), and presses **Enter** automatically.
3. **New session with Preroll (`new-session`):**
   - Starts `DictationPreroll` immediately (~30 ms wake or 0 ms from the live ring buffer) so you can start talking before the new Claude Code / Herdr session finishes opening.
   - Opens a new terminal/Herdr session in parallel.
   - When you finish with the primary dictation trigger, the transcribed text is pasted into the new session (tap = paste only, hold = paste + Enter).
4. **Cancel (`cancel`):**
   - Discards the active recording and preroll buffer cleanly without pasting or sending Enter.

## Quick Start (Both Platforms)

Run a non-destructive dry run first, then set up and verify:

```bash
bun LIFEOS/DICTATION/Dictation.ts setup --dry-run
bun LIFEOS/DICTATION/install.ts
```

User-editable configuration lives under `~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/`. Upgrading LifeOS never overwrites those files. All temporary audio clips and UNIX sockets are stored under `~/.cache/lifeos-dictation/` (never `/tmp`).

## Platform 1: macOS (Wispr Flow + Stream Deck Pedal + Hammerspoon)

### Prerequisites

Install Wispr Flow, Hammerspoon, and optional BlackHole virtual loopback audio for preroll routing:

```bash
brew install --cask wispr-flow hammerspoon blackhole-2ch
brew install sox
```

Grant the following macOS permissions in **System Settings > Privacy & Security**:

- **Accessibility:** Hammerspoon, Elgato Stream Deck, and your terminal (Ghostty / iTerm2 / Terminal).
- **Input Monitoring:** Hammerspoon and Wispr Flow.
- **Microphone:** Wispr Flow and Terminal / Python (for DictationPreroll).

### Step 1: Generate User Profile and Stream Deck Plugin

```bash
bun LIFEOS/DICTATION/Dictation.ts setup
bun LIFEOS/DICTATION/Dictation.ts check
```

This creates `~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/App.ts` from `macos/App.template.ts` using the typed Wispr Flow profile (`label: "Wispr Flow"`, `cask: "wispr-flow"`, `engine: "wispr"`, SQLite history DB polling, and `micSetting`).

If Elgato Stream Deck is installed, `setup` also installs the plugin bundle to:

`~/Library/Application Support/com.elgato.StreamDeck/Plugins/com.lifeos.dictation.sdPlugin`

You can also install or dry-run the plugin directly:

```bash
bun LIFEOS/DICTATION/macos/streamdeck/install-plugin.ts --dry-run
bun LIFEOS/DICTATION/macos/streamdeck/install-plugin.ts
```

Restart the Stream Deck app and assign your three foot pedals:

| Pedal | Stream Deck Action | Behavior |
| --- | --- | --- |
| Center | `Dictate (tap or hold)` | Short tap toggles monologue (no Enter); hold pastes and sends Enter |
| Left | `New Claude Session (with preroll)` | Captures speech immediately while opening a new session |
| Right | `Cancel Dictation` | Aborts active dictation cleanly without pasting |

### Step 2: Enable Hammerspoon (`Right Ctrl+J`)

Add the following to `~/.hammerspoon/init.lua` and reload Hammerspoon:

```lua
local dictation = dofile(os.getenv("HOME") .. "/.claude/LIFEOS/DICTATION/macos/hammerspoon/dictation_keys.lua")
dictation.setup({
  bunPath = "/opt/homebrew/bin/bun", -- or os.getenv("HOME") .. "/.local/bin/bun"
  tapThresholdSec = 0.4,
})
dictation.start()
```

Keyboard shortcuts provided by `dictation_keys.lua`:

- `Right Ctrl+J`: primary dictate trigger (tap `< 0.4s` vs hold `>= 0.4s`).
- `Right Ctrl+Shift+J`: new session with instant preroll.
- `Right Ctrl+Escape`: cancel active dictation.

### Step 3: Optional BlackHole Preroll Daemon

To keep a continuous 2-second rolling audio buffer warm in memory (zero cut-off on the first syllable):

```bash
python3 LIFEOS/DICTATION/preroll_audio.py serve --ring-seconds 2
```

In `App.ts`, set `micSetting.prerollEnabled = true` and `micSetting.loopbackDevice = "BlackHole 2ch"` when routing preroll audio into a GUI dictation app.

## Platform 2: Linux / Omarchy (Local GPU NB-Whisper + PipeWire + Wayland/X11)

On a Linux workstation with an NVIDIA GPU (such as an RTX 4070 Ti), dictation runs 100% locally using PipeWire, `faster-whisper` (`NbAiLab/nb-whisper-medium`), and native Wayland (`wl-copy` + `wtype`) or X11 (`xclip` + `xdotool`).

### Prerequisites (Arch / Omarchy)

```bash
sudo pacman -S --needed pipewire-utils wl-clipboard wtype uv python
```

If you run X11 instead of Wayland:

```bash
sudo pacman -S --needed xclip xdotool
```

Warm up the local Whisper model cache once (stored under `~/.cache/huggingface/`):

```bash
uv run --with faster-whisper python3 -c "from faster_whisper import WhisperModel; WhisperModel('NbAiLab/nb-whisper-medium', device='auto', compute_type='auto')"
```

### Step 1: Run Setup and Check

```bash
bun LIFEOS/DICTATION/Dictation.ts setup
bun LIFEOS/DICTATION/Dictation.ts check
```

Setup creates:

- `~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/config.json` (thresholds, model, language, pedal keys, new-session command).
- `~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/hyprland-dictation.conf` (ready-to-source Hyprland keybindings with `bind` on key-down and `bindr` on key-up).
- `~/.config/systemd/user/com.lifeos.dictation-preroll.service` (optional rolling ring-buffer service).

### Step 2: Include Hyprland / Omarchy Keybindings

Add one line to `~/.config/hypr/bindings.conf` (or `~/.config/hypr/hyprland.conf`):

```ini
source = ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/DICTATION/hyprland-dictation.conf
```

Reload Hyprland:

```bash
hyprctl reload
```

The generated snippet binds both keyboard and HID foot pedal keys:

- `Right Ctrl+J` (`bind` + `bindr`): primary dictate trigger (tap `< 400ms` vs hold `>= 400ms`).
- `Right Ctrl+Shift+J`: new Claude Code / Herdr session with instant preroll.
- `Right Ctrl+Escape`: cancel active dictation.
- `F13` / `F14` / `F15`: foot pedal HID keys for Dictate (`bind` + `bindr`), New Session, and Cancel.

To print the snippet at any time without writing files:

```bash
bun LIFEOS/DICTATION/Dictation.ts hyprland-snippet
```

### Step 3: Enable the Preroll Background Service

```bash
systemctl --user daemon-reload
systemctl --user enable --now com.lifeos.dictation-preroll.service
systemctl --user status com.lifeos.dictation-preroll.service
```

The daemon keeps 2 seconds of 16 kHz mono 16-bit PCM (~64 KB RAM) rolling continuously via `pw-record`. When a trigger arrives over `~/.cache/lifeos-dictation/preroll.sock`, the last `prerollMs` (default 350 ms) are prepended to the recording so your first word is never clipped. If the daemon is stopped, `Dictation.ts` automatically falls back to direct `pw-record` / `ffmpeg` capture.

## CLI Reference

| Command | Purpose |
| --- | --- |
| `bun LIFEOS/DICTATION/Dictation.ts check [--json]` | Checks every component and prints one `ok` / `info` / `warn` / `fail` line per item (exit 0 when no failures, exit 1 on failure) |
| `bun LIFEOS/DICTATION/Dictation.ts setup [--dry-run]` | Creates user config and platform integration files safely without overwriting existing files |
| `bun LIFEOS/DICTATION/Dictation.ts trigger <down\|up\|tap\|new-session\|cancel>` | Entrypoint called by Stream Deck, Hammerspoon, and Hyprland |
| `bun LIFEOS/DICTATION/Dictation.ts status` | Prints current state machine snapshot, preroll buffer status, and log file path |
| `bun LIFEOS/DICTATION/Dictation.ts hyprland-snippet` | Prints the Hyprland / Omarchy `bind` + `bindr` config snippet to stdout |
| `bun LIFEOS/DICTATION/install.ts [--dry-run]` | Runs `setup` followed by `check` |

## Logs and Troubleshooting

- **Linux log:** `~/.local/state/lifeos-dictation/dictation.log`
- **macOS log:** `~/Library/Logs/DictationPedal.log`
- **State file:** `~/.local/state/lifeos-dictation/state.json` (Linux) or `~/Library/Application Support/LifeOS/dictation-state.json` (macOS)
- **Cache and socket:** `~/.cache/lifeos-dictation/`

Common issues:

1. **First word gets clipped:** Start `com.lifeos.dictation-preroll.service` (Linux) or `preroll_audio.py serve` (macOS), and verify `preroll-daemon` reports `ok` in `Dictation.ts check`. Increase `prerollMs` to `450` in `config.json` if needed.
2. **Hold mode pastes text but does not press Enter on macOS:** Check that Wispr Flow's SQLite history DB exists at `history.dbPath` in `App.ts`, and verify Accessibility permissions for Hammerspoon and your terminal.
3. **Wayland paste does nothing:** Confirm `WAYLAND_DISPLAY` is set in the Hyprland environment and that both `wl-copy` and `wtype` are installed.
4. **State seems stuck after a crash:** Run `bun LIFEOS/DICTATION/Dictation.ts trigger cancel` to reset cleanly to `idle`.
