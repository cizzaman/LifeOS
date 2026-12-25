# Tex / Relay System Architecture

Tex / Relay (Variant B) is the mobile messaging interface for LifeOS. It lets the owner interact with their Digital Assistant (DA) through text, voice notes, images, and reactions while preserving full local execution, local audio privacy, and strict tool-level safety gates.

## Architecture Overview

```text
Phone (Telegram / iMessage via Linq)
        |
        |  [Telegram Bot API long-poll]  OR  [Linq -> Cloudflare Worker (HMAC + KV 24h TTL) -> Bearer /poll]
        v
RELAY/bridge/relay.ts  (RelayDaemon, strict allowedSenders check)
        |
        +-- RELAY/transcribe/transcribe.ts (100% local: mlx_whisper on macOS, NB-Whisper faster-whisper on Linux CUDA/CPU)
        +-- RELAY/bridge/formatter.ts      (ANSI strip, banner removal, chunking, thanks->❤️, stop/cancel, approval parser)
        +-- RELAY/bridge/thread-memory.ts  (compact rolling thread summary + LifeOS MEMORY pointer)
        +-- RELAY/bridge/approvals.ts      (one-time approvals, 24h expiry, latest-DA-question enforcement)
        +-- RELAY/bridge/session-runner.ts (claude -p with LIFEOS_TEXTING_SESSION=1, seen/typing, progress, steering, stop)
                |
                v
        hooks/TextingGuard.hook.ts (PreToolUse gate active ONLY when LIFEOS_TEXTING_SESSION=1)
```

## Components

### 1. Configuration (`RELAY/config.ts`)
Loads `~/.claude/LIFEOS/USER/RELAY/config.json` (or `LIFEOS_RELAY_CONFIG`) with strict validation:
* Requires at least one owner identifier in `allowedSenders` (E.164 phone numbers and/or numeric Telegram user IDs).
* Rejects inline secrets in JSON; all tokens must live in chmod `0600` files referenced by `tokenFile` / `botTokenFile`.
* Supports `transport: "telegram" | "linq" | "both"` and `guardScope: "strict" | "narrow"`.

### 2. Cloudflare Worker (`RELAY/worker/`)
Used when `transport` includes `"linq"`:
* `POST /webhook/linq`: verifies HMAC-SHA256 (`X-Linq-Signature` / `X-Webhook-Signature`) or shared secret (`X-Webhook-Secret`), filters strictly on `ALLOWED_SENDERS`, normalizes text, audio, images, and tapbacks, and queues items in Cloudflare KV with a 24 hour TTL.
* `GET /poll`: requires `Authorization: Bearer <RELAY_API_TOKEN>`, returns queued messages in chronological order, and acknowledges atomically when `?ack=true`.
* `POST /ack` and `GET /health`: explicit acknowledgement and liveness checks.

### 3. Local Transcription (`RELAY/transcribe/`)
Audio never leaves the local machine and all temporary files live in `~/.cache/lifeos-relay/audio/` (never `/tmp`):
* **macOS Apple Silicon:** auto-selects `mlx_whisper` (`mlx-community/nb-whisper-medium-mlx` or `mlx-community/whisper-medium-mlx`).
* **Linux (NVIDIA GPU such as an RTX 4070 Ti, or CPU):** auto-selects `nb_whisper_runner.py` with `faster-whisper` (CTranslate2 `NbAiLab/nb-whisper-medium-ct2` on CUDA `float16` or CPU `int8`), converting `.caf`, `.ogg`, `.m4a`, `.opus`, and `.mp3` via `ffmpeg` to 16 kHz mono WAV.
* **Language support:** auto-detection across Norwegian (`no`) and English (`en`), or pinned per config.

### 4. Interaction Semantics (`RELAY/bridge/`)
* **Seen:** sends `👀` reaction and typing indicator immediately upon receiving a real message.
* **Thanks:** short gratitude replies (`"takk"`, `"thanks"`, `"ok cool"`, `"perfekt"`) trigger a `❤️` reaction without spawning a Claude session.
* **Progress:** emits a short one-line status update after 2 minutes, then every 10 minutes, up to 3 updates.
* **Steering:** follow-up messages arriving while a task is already running are queued into the active task's steering context without spawning duplicate concurrent sessions.
* **Stop / Cancel:** `"stop"`, `"stopp"`, `"cancel"`, or `"avbryt"` terminates the active `claude -p` process immediately with `SIGTERM` (and `SIGKILL` fallback).
* **Thread Memory:** `state/threads.json` keeps the latest messages plus a rolling summary of evicted turns and injects a pointer to `~/.claude/LIFEOS/MEMORY/`.

### 5. Safety Model (`hooks/TextingGuard.hook.ts` and `RELAY/bridge/approvals.ts`)
`TextingGuard.hook.ts` is a deterministic `PreToolUse` hook that activates **only** when `LIFEOS_TEXTING_SESSION === "1"`. Normal interactive terminal sessions exit `0` immediately.

| Action Class | Default (`strict`) | `narrow` |
| --- | --- | --- |
| Read-only tools (`Read`, `Glob`, `Grep`) and read-only shell (`ls`, `cat`, `rg`, `git status/log/diff`) | Allowed | Allowed |
| Deletions (`rm`, `unlink`, `git push --force`, `git reset --hard`, `DROP TABLE`, `DELETE FROM`) | Approval required | Approval required |
| Deploy and service control (`systemctl`, `launchctl`, `docker`, `wrangler deploy`, `deploy`) | Approval required | Approval required |
| Publishing and outbound messaging (`gh pr merge`, `npm publish`, external email/messages) | Approval required | Approval required |
| Standard `git push` (non-force, non-delete) | Approval required | Allowed |
| Payments, purchases, transfers | Approval required | Approval required |
| Compound commands mixing reads with deletion or risky steps | Approval required | Approval required |
| Writes to sensitive paths (`.env`, `secrets/`, `systemd`, `LaunchAgents`, `.ssh/`) | Approval required | Allowed |

#### Approval Lifecycle
1. When `TextingGuard.hook.ts` blocks a tool call, it writes a pending approval with a 24 hour TTL and a single-line plain-language question (no raw commands or file paths).
2. The bridge forwards that question to the owner (with inline `👍 Ja` / `👎 Nei` buttons on Telegram).
3. An approval is valid **only** while it remains the most recent question sent by the DA in that thread. Any newer non-approval DA message supersedes older pending approvals so a casual `"ja"` can never accidentally confirm a stale action.
4. Replying `"ja"`, `"yes"`, or `👍` marks the approval granted; replying `"nei"`, `"no"`, or `👎` rejects and cancels it.
5. When the task resumes, `TextingGuard.hook.ts` consumes the matching approval token **once** (`consumed = true`). Any subsequent identical risky command requires fresh approval.
