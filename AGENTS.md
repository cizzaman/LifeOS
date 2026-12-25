# LifeOS (fork)

Fork of `danielmiessler/LifeOS` (`upstream`). `origin` is the private Forgejo copy and the source of truth; the public GitHub copy only gets one cleaned commit per release (see [Public GitHub copy](#public-github-copy)). The running installation is built from this checkout, not from the upstream release. The home machine, the checkout path and the real addresses are in the principal's USER setup (`~/.config/LIFEOS/USER/PROJECTS.md` and `~/.config/LIFEOS/USER/SETUP/`), never in this repo.

Reference documentation:
- Design contract: [`docs/design-system.md`](docs/design-system.md)
- Complete delivered platform overview: [`docs/funksjonsoversikt.md`](docs/funksjonsoversikt.md)
- Publishing to the public GitHub copy: [`docs/publisering.md`](docs/publisering.md)
- Optional environment variables: [`.env.example`](.env.example)
- Daemon configuration template: [`LifeOS/install/LIFEOS/PULSE/PULSE.toml.example`](LifeOS/install/LIFEOS/PULSE/PULSE.toml.example)

## Design

- Six canonical themes with `light-green` (Lys grønn, `#f0f5ec`) as the `:root` default:
  - `light-green` (Lys grønn, `#f0f5ec`)
  - `dark` (Mørk, `#111111`)
  - `light` (Lys gul, `#fff7ed`)
  - `light-pink` (Lys rosa, `#fcf2f5`)
  - `paper` (Papir, `#191919`)
  - `paper-light` (Lys papir, `#ffffff`)
- Single flat surface with hairline `1px` borders, `10px` radius, and zero box shadows on panels, menus, dialogs, and tooltips.
- Typography: only font weights `400` and `500` (never `600` or `700`), minimum `12px` product text on screen. `Outfit 500` for page titles and large figures, `Albert Sans 400/500` for body text and panel titles, `Fira Code 400` for labels, menus, table headers, badges, and tabs. Wrap text instead of truncating (`truncate` and `text-overflow: ellipsis` are forbidden on product text).
- Colour restraint and visualization tokens: polarity-locked `--viz-1` through `--viz-8`, `--viz-seq-1` through `--viz-seq-7`, `--viz-neg-1` through `--viz-neg-3`, `--viz-pos-1` through `--viz-pos-3`, `--viz-mid`, and `--chart-*` geometry tokens. Colour belongs on status/category keys (`7px x 7px`), thin left category rules, progress fills, and chart marks. Text, headings, icons, and panel chrome stay neutral. Keep the shared `10s` `--cycle` clock for live indicators.
- Motion and transitions: explicit Motion toggle (`shell-motion` / `data-motion="off"` using `0.01ms` animation duration so `animationend` listeners still settle, never auto-disabled from `prefers-reduced-motion`). Theme switches in `setTheme()` use `document.startViewTransition` (`180ms` crossfade when motion is on and tab is visible), storing selection in `shell-theme` (migrating legacy `pulse-theme`) and `shell-light-theme`.
- Shell, controls, figures, and print: `240px` collapsible left sidebar (`shell-sidebar-collapsed`) with active-section lock, `SideGroup`, `SideSubnav`, `FreshnessCorner`, `TabFreshnessPill`, `NotificationBell`, `ReadOnlyBanner`, `PrintThemeGuard`, and mobile drawer. Shared UI building blocks live in `Observability/src/components/figures/` (7 figure types plus `DayCalendar`, `RunBoard`, `WishFlowChart`), `Observability/src/components/viz/` (`VizTooltipProvider`, `StatTile`, `ChartGlyph`, `VizSparkline`, `VizRanking`, `VizHeatmap`, `VizMultiples`, `VizScatter`, `VizWaterfall`, `VizCombo`, `VizRing`), and `Observability/src/components/controls/` (`DataTable`, `TreeTable`, `DatePicker`, `MonthPicker`, `PeriodStep`, `SearchableSelect`, `Breadcrumbs`, `DocumentLink`, `AiMark`, `ReportIssueLink`, `SecretReveal`). Print rules live in `Observability/src/styles/print.css` and are mirrored in `TOOLS/ISARender/template.css` and `TOOLS/PreviewMarkdown.ts`. Safe export helpers live in `Observability/src/lib/export.ts`, `PULSE/lib/export.ts`, `PULSE/lib/xlsx-writer.ts` (inline strings only), and `PULSE/lib/pdf-renderer.ts` (opt-in network-isolated headless Chromium).
- Source of truth: `LifeOS/install/LIFEOS/PULSE/Observability/src/app/globals.css`, `src/lib/theme.ts`, `src/lib/theme-script.ts`, and `docs/design-system.md`. Canvas and graph code resolves CSS variables with `cssVar()` and redraws on `useTheme()`.
- After merging upstream, re-apply palette, font-weight, and `12px` screen floor cleanup (covers CSS, JSX `fontSize`, and SVG `fontSize`):
  `python3 LifeOS/install/LIFEOS/PULSE/Observability/scripts/remap-palette.py LifeOS/install/LIFEOS/PULSE/Observability/src LifeOS/install/LIFEOS/TOOLS/ISARender/template.css`
  (add `--check` to audit without editing).

## Ny og gammel visning

- **Den gamle visningen er styrende og i produksjon på Pulse-porten `31337`** til eieren har godkjent en overgang. Den nye har sin egen port, `31338`, på samme vertsnavn: samme tjener og samme data bak en Tailscale Serve-port til. Porten avgjør (`NY_PORT` i `Observability/src/lib/theme-script.ts`, godtatt i `lib/host-guard.ts`). En ny funksjon skal virke i den gamle først.
- Den nye forsiden på `/` ligger i `Observability/src/components/forside/`, skallet i `Observability/src/components/StudioSkall.tsx` og `src/styles/studio-skall.css`, og broen mellom settet og Pulse sine farger nederst i `globals.css`. Hva forsiden svarer på, står i [`docs/forside.md`](docs/forside.md).
- Den gamle visningen er TELOS-siden (`src/app/telos/_v7/app.tsx`, også på `/telos`), sidemenyen i `AppHeader.tsx` og de seks temaene. Sidemenyen har knappen «Ny visning», og den nye åpner den gamle fra «Visning» i Innstillinger (tasten `,`), begge på samme side. Alle andre sider er felles.
- Settet hentes på nytt med `python3 ~/.cache/styrhus/design/bygg.py LifeOS/install/LIFEOS/PULSE/Observability/public/studio`, og så `make build`. Endre aldri filene i den mappen.

## Navigation manifest and module toggles

- Single source of truth: `LifeOS/install/LIFEOS/PULSE/lib/nav-manifest.ts` (pure TypeScript with zero React, Node, or Bun dependencies) defines `NAV_SECTIONS`, `NAV_ENTRIES` (`href`, `label`, `iconName`, `section`, optional `subgroup`, `module`, `goKey`, `searchArea`, `observerScope`, and Norwegian/English `keywords`), and `HIDDEN_ROUTES` across all 59 `page.tsx` routes. Re-exported with icons in `Observability/src/lib/nav-manifest.ts`.
- Module switches: `LifeOS/install/LIFEOS/PULSE/lib/modules.ts` (`MODULE_DEFAULTS` and `resolveModules()`) layers defaults, system `PULSE.toml`, and user `LIFEOS/USER/CONFIG/PULSE.user.toml` (honouring legacy `[section].enabled` flags before `[modules]`). Disabling a module prevents loading, returns HTTP 404 on its API routes, hides it from sidebar navigation, `g + key` shortcuts, global search, and `/privacy`. Opt-in modules (`imessage`, `syslog`, `da`, `air`, `export_pdf`) default to `false`.

## Platform modules and routes

In addition to existing LifeOS surfaces, Pulse ships the following platform routes and modules:

- `/shortcuts` (`goKey: x`): OS modifier switch (Mac `⌘` vs Windows/Linux `Ctrl`), live synonym filter, dynamic clickable `g + key` table, and interactive 8-point practice arena (`Observability/src/app/shortcuts/page.tsx`).
- `/wishes` (`goKey: e`) and `/wishes/access`: AES-256-GCM encrypted Change Wishes (`PULSE/modules/wishes.ts`, `lib/wishes-db.ts`, `lib/wish-places.ts`, `lib/wish-filter.ts`, `lib/wish-flow.ts`, `lib/wish-agent.ts`, `lib/wish-agent-brief.ts`, `lib/attachment-validator.ts`), smart `?fra=` prefill, screen capture (`useScreenCapture.ts`), clipboard paste/drag-drop attachments, 12-week flow chart, terminal CLI (`TOOLS/Wishes.ts`), and stdio MCP proxy/local server (`TOOLS/WishesMcp.ts`).
- `/worklist` (`goKey: q`): federated task queue (`PULSE/modules/worklist.ts`) combining local tasks (`wishes`, `work`, `upgrades`, `harness`) with optional HTTPS/Tailscale peers (`/api/worklist/v1/tasks`, `/api/worklist/v1/notices`) and 5-minute two-way done-sync.
- `/docs` (`goKey: d`) and `/docs/print`: living Documentation Portal (`PULSE/modules/docs-portal.ts`, `DOCUMENTATION/portal/manifest.json`, 7 chapters in `chapters/*.json`, `glossary.json`, `state.json`, `TOOLS/DocsPortal.ts`, `TOOLS/DocsPortalLib.ts`) with 4 live autogenerated appendices (A to D), data-driven figures, SHA-256 source drift checks, inline search, raw Wiki coexistence (`/docs?doc=<slug>`), printable layout, and optional `GET /api/docs/pdf`.
- `/dashboards` (`goKey: b`): declarative query-driven dashboards (`PULSE/modules/dashboards.ts`, `lib/dashboard-editor.ts`) stored in `ai-studio.sqlite` with atomic operations, version history and restore, draft/published split, verified badge, duplicate, per-card history, source dry-run test, starter templates, cross-filtering, and render telemetry.
- `/automations` (`goKey: u`): time and condition-triggered automations (`PULSE/modules/automations.ts`, max 10 active, single-flight lock, missed-run detection, auto-pause after 3 failures, `local_only`/`auto_notify`/`approval_required` delivery, and pinned dashboard drafts).
- `/workshop` (`goKey: k`): interactive layout workbench (`PULSE/modules/workshop.ts`, `PULSE/workshop/`, `lib/workshop-compiler.ts`, `lib/workshop-commands.ts`) running each block in an opaque-origin `<iframe sandbox="allow-scripts">` with HMAC-signed scripts, `Bun.Transpiler` + static escape scanner, transactional `CommandRunner` (`409 Conflict`), undo/redo, emergency exit (`ctrl+alt+shift+r`), `good_version` promotion on clean render reports, and `?safe=1` recovery.
- `/jobs` (`goKey: j`): unified scheduled jobs view (`PULSE/modules/jobs.ts`, `GET /api/scheduled`, `GET /api/jobs`) covering Pulse cron, `systemd --user` timers, `launchd`, `arbol`, `hermes`, and automations, backed by `job_runs` in `ops.sqlite` (30d retention) with safe `PULSE.user.toml` schedule overrides.
- `/traffic` (`goKey: r`): privacy-preserving HTTP, API, widget, and MCP traffic telemetry (`PULSE/modules/traffic.ts`, no IP/cookies/query strings, daily rotating HMAC, 20k/day cap, 90d retention).
- `/approvals` (`goKey: g`): human confirmation queue (`PULSE/modules/approvals.ts`, `lib/action-catalog.ts`) with 72h expiry, atomic `BEGIN IMMEDIATE` re-validation, and one-time encrypted secret reveal (`POST /api/approvals/:id/secret`).
- `/privacy` (`goKey: p`): dynamic transparency inventory (`PULSE/modules/privacy.ts`, `GET /api/system/transparency`) generated from live runtime configuration; never lists disabled modules or unconfigured channels.
- `/security` (`goKey: s`): upgraded with `PULSE/modules/security-monitor.ts` (hourly signal counters for 403/429/5xx/scan paths/large responses, daily dependency audit, backup age, optional TLS expiry via `LIFEOS_TLS_CHECK_HOST`) and sanitized operations log (`PULSE/modules/ops-events.ts`, `GET /api/ops/events`, `TOOLS/OpsEvents.ts`).
- Notifications and mail (`PULSE/modules/notifications.ts`, `lib/quiet-hours.ts`, `lib/mailer.ts`, `lib/mail-transport.ts`, `lib/mail-templates.ts`): in-app `<NotificationBell>` with fixed non-sensitive templates, configurable quiet hours (default `21:00` to `06:00`), encrypted `held_mails` queue, and at-most-once mail delivery with `MailOutcomeUnknown`.

## Keyboard engine and AI Ask panel

- Central keyboard engine (`Observability/src/lib/shortcuts/kit.ts` wired via `KeyboardProvider.tsx`): pure DOM-free resolver distinguishing the 12 writable `<input>` types, AltGr, IME composition, and open dialogs.
  - Global chords: `Ctrl/⌘+K` (CommandPalette), `Ctrl/⌘+J` (Ask panel), `Ctrl/⌘+Shift+J` (Ask with current page/row context), `Ctrl/⌘+B` and `[` (sidebar toggle), `?` and `Ctrl/⌘+/` (dynamic 3-column shortcuts modal).
  - In-page navigation: `/` (focuses page search input first, falls back to CommandPalette), `g` + key (`2000ms` HUD built dynamically from `nav-manifest.ts` filtered by active modules), `1` to `9` and `h`/`l` (tablist switching), `j`/`k` with `Enter`/`o`/`Ctrl+Enter`/`x`/`a` (table/list row navigation and bottom HUD), `s`/`n`/`Alt+ArrowLeft`/`Alt+ArrowRight` (context switcher, new button, period stepping), and a 4-step `Escape` chain (close dialog, cancel `g` chord, blur page search, clear selected row).
  - Mutual dialog exclusion and seamless Search/Ask text transfer run through `Observability/src/lib/palette/events.ts`.
- AI Ask panel (`Observability/src/components/ask/AskPanel.tsx`, `PULSE/modules/ask.ts`, `lib/ai-runtime.ts`, `lib/ai-conversations.ts`, `lib/number-check.ts`):
  - Two-layer rule-first flow: `POST /api/ask/rules` (`Uten AI`) answers deterministically with zero LLM calls via `AskActionRegistry`, `verified_queries`, and local search.
  - Explicit AI escalation via `POST /api/ask/stream` (`Bruker AI`, SSE with 5s ping, single-flight 409 lock, `POST /api/ask/stop`, per-turn budgets `45s` fast / `120s` deep) is gated by `[modules].ask` and `[modules].ai` and blocked in Observer/read-only mode.
  - **Billing Guard**: `pulse.ts` and `lib/ai-runtime.ts` strip `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, and `CLAUDECODE` from Claude subprocesses and never pass `--bare`, ensuring subscription billing rather than metered API keys.
  - Includes SQLite branching conversation history (`ai-studio.sqlite`), saved prompt templates (`/api/ai/prompts`), `[[L1]]` verified links, `[n]` source evidence modal (`/api/ai/runs/:runId/refs/:n`), deterministic figure verification (`lib/number-check.ts`), feedback signals, and Confirm/Reject cards (`POST /api/ask/confirm`).

## Global search and freshness API

- Module: `LifeOS/install/LIFEOS/PULSE/modules/search.ts` (wired into `pulse.ts` behind `host-guard`, `tailnet-guard`, and rate limiter).
- `POST /api/search`: primary endpoint taking JSON `{ q, area?, scope?, limit? }` with `Cache-Control: private, no-store` so search queries never appear in URLs or logs. All result links pass `safeLocalUrl()`. `GET /api/search` remains available for diagnostics.
- Searches read-only across `telos`, `projects`, `work`, `wiki`, `memory`, `system`, and manifest pages (plus `services`, `travel`, `pages`, `x-likes`, and the living `/docs` portal chapters and glossary). Filtered server-side on enabled modules and Observer scope, with isolated `try/catch` per source.
- Multi-word matching folds non-Norwegian diacritics while keeping `æ`, `ø`, and `å` distinct (`Observability/src/lib/palette/search-kit.ts`). Relevance tiers: `100` exact title/ID, `80` starts with query, `60` title word starts with query, `30` contains all terms, plus `+25` area bonus for the active section. Bounded by a `350ms` budget, `30s` in-memory index cache, visible truncation metadata (`truncated`, `cutReason`, group totals), scope chips, 60-entry client LRU cache, and contextual source toggle (`Ctrl/⌘+S` / `Alt+S`).
- Strictly excludes `.env*`, `*.token`, `*.key`, `*.pem`, `CACHE/`, `CREDENTIALS/`, and any symlink resolving outside its allowed root.
- `GET /api/freshness/summary`: lightweight payload (`pulseOk`, `updatedAt`, `sources`, `track7d`) derived strictly from real file mtimes in `~/.claude/LIFEOS/USER`, `MEMORY/`, and `PULSE/state/state.json`.

## Security model

- Who can attack, and what is accepted: `docs/trusselmodell.md`.
- Global HTTP security headers (`PULSE/lib/security-headers.ts`): every Pulse response sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` (preserving explicit `no-referrer`), `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`, `Cache-Control: private, no-store` on `/api/*`, `HEAD` support on GET routes, and `/robots.txt` (`Disallow: /`, no cookies/session).
- Content Security Policy: non-HTML `/api/*` and `/mcp` responses receive strict `buildApiCsp()` (`default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, zero `'unsafe-inline'`). Pulse 503 and 403 HTML error pages use cryptographic SHA-256 `scriptHashes` with zero `'unsafe-inline'`. Workshop scripts and `user-pages.ts` enforce opaque-origin sandbox CSP (`sandbox allow-scripts; connect-src 'none'`).
- Other web pages (`PULSE/lib/origin-guard.ts`): one check in `pulse.ts`, ahead of every route, refuses writes and `/api` and `/mcp` calls that another page made the browser send (HTTP 403 `foreign_page`). It reads `Sec-Fetch-Site`, and `Origin` against Pulse's own addresses where that is missing. Hooks, jobs, CLIs, and widgets send neither and pass. Another page may only link to one of the owner's own pages (`GET /api/pages/<slug>`) and load the scripts of the workshop's sandboxed blocks. New routes are covered from the start; never add CORS headers or another exception.
- Rate limiting and error envelope (`PULSE/lib/rate-limit.ts`): per-group sliding windows (`search`, `ai-regenerate`, `mutations`, `mcp`, `workshop`, `refresh`) returning HTTP 429 with `Retry-After` and recording security signals; standardized `{ error, code, message }` JSON errors without stack traces; request body caps (256 KB default, 10 MB attachments, HTTP 413).
- Server-enforced read-only mode (`PULSE/lib/read-only.ts`, `POST /api/system/readonly` for timed sessions or `LIFEOS_READ_ONLY=1` permanent): rejects `POST`/`PUT`/`PATCH`/`DELETE` with HTTP 403 except explicit read-only allowlist (`/api/search`, `/api/ask/rules`, `/api/system/readonly`, `/api/workshop/:id/data`, and `/api/dashboards/:id/query` forced to published spec), and blocks attachments, exports, `/api/docs/pdf`, and `/api/dashboards/:id/export`.
- Encryption at rest (`PULSE/lib/crypto.ts`): AES-256-GCM (`v1:<iv>:<tag>:<ciphertext>` and binary `LENC\x01`) keyed from `LIFEOS_DATA_KEY` or auto-generated `~/.claude/LIFEOS/PULSE/state/.data-key` (`chmod 0600`), with transparent decryption rotation via `LIFEOS_DATA_PREVIOUS_KEYS`.
- Streamable HTTP MCP and Approvals (`PULSE/modules/mcp-server.ts`, `lib/operation-catalog.ts`, `modules/approvals.ts`): `POST /mcp` (JSON-RPC 2.0) and `GET /api/operations` behind `host-guard`, `tailnet-guard`, optional timing-safe SHA-256 Bearer (`LIFEOS_MCP_TOKENS`), and `[mcp]` policy (`allow_writes`, `allowed_tools`, `denied_tools`, `max_output_bytes`). Machine callers are stamped `via: "mcp"` and `interactive: false`, cannot execute `confirm: true` actions, and must queue via `request_action` into `/approvals`. Only an interactive browser session outside read-only mode can approve, reject, or read a one-time encrypted secret (`POST /api/approvals/:id/secret`, HTTP 410 on subsequent attempts). That is a request the browser itself marks as sent from Pulse's own page (`isInteractiveBrowser` in `PULSE/lib/actor.ts`); agents never send those headers themselves, they queue the action and leave the yes to the owner.
- Public repository guard (`TOOLS/PublicRepoGuard.ts` and `TOOLS/SecretScan.ts`): deterministic scanner for secret prefixes, AI attribution markers, optional private blocklist (`~/.config/LIFEOS/USER/CONFIG/repo-guard.json`), and Observability design regressions (`truncate`, `ellipsis`, font-weight `>= 600`). Enforced locally in `make test` and `make ci`. In CI, `.forgejo/workflows/ci.yml` (Forgejo runner, label `ubuntu-24.04`) runs it as part of the full gate on every push to main and `orch/` branches and every pull request, including Markdown-only pushes. `make audit` and `.forgejo/workflows/audit.yml` (push to main that changes a lockfile, `scripts/lifeos-ctl.sh` or the workflow, no schedule) run `bun audit` against the Pulse, Observability, and TOOLS lockfiles; advisories published after that are caught by a scheduled dependency scan outside this repo.

## Commands

Try changes the way `.agents/skills/verify/SKILL.md` says. All routine operations run through `Makefile` and `scripts/lifeos-ctl.sh` (bun resolves `~/.local/bin/bun` first):

```bash
make status       # Service state, /healthz, build timestamps, and git status
make test         # Bash/Python syntax, Pulse/TOOLS/Observability bun tests, tsc, Typecheck, remap-palette --check, PublicRepoGuard
make ci           # Full quality gate: make test, make build, RouteAudit, and DocsPortal check
make audit        # bun audit against bun.lock for Pulse, Observability, and TOOLS; fails on any advisory or a missing lockfile
make build        # bun install --frozen-lockfile in Observability, then bun run build (static export to out/)
make sync         # Sync Pulse runtime, modules/, lib/, checks/, workshop/, Widgets/, TOOLS/, DOCUMENTATION/, Observability/out/, ISARender CSS, and skill (preserves state/, Performance/, PULSE.toml, USER/MEMORY)
make deploy       # build + sync + user-index refresh + restart com.lifeos.pulse.service + wait up to 15s for /healthz HTTP 200
make doctor       # Run bun ~/.claude/LIFEOS/TOOLS/Doctor.ts
make readiness    # Run operational readiness check (TOOLS/Readiness.ts)
make backup       # Consistent local SQLite VACUUM INTO + state/config backup with SHA-256 manifest (TOOLS/Backup.ts)
make docs-status  # Show SHA-256 source drift for the documentation portal (TOOLS/DocsPortal.ts status)
make docs-stamp   # Stamp updated SHA-256 fingerprints in portal/state.json (TOOLS/DocsPortal.ts stamp)
make dev          # Start Observability dev server against local Pulse (127.0.0.1:31337)
make help         # List all targets
```

## User data

- Personal LifeOS data lives outside this public fork in a separate private repo, checked out at `~/.config/LIFEOS/USER` and symlinked to `~/.claude/LIFEOS/USER`. `~/.claude/LIFEOS/MEMORY` is a symlink to `USER/MEMORY`; its `.gitignore` keeps runtime logs, caches, and credentials local.
- Never commit anything from the `USER` tree to this fork. Commit and push `USER` changes in `~/.config/LIFEOS/USER`.

## Public GitHub copy

- GitHub never gets the Forgejo history: a fast forward would publish every intermediate commit. `scripts/publish-public.sh` fetches GitHub main, makes one commit with the tree of Forgejo main and GitHub main as its only parent (`git commit-tree`), and scans the difference with gitleaks and `PublicRepoGuard.ts` against a blocklist.
- `scripts/publish-public.sh --remote <github-url>` (or `LIFEOS_PUBLIC_REMOTE`) stops after the scan and prints what would be pushed. `--push` pushes only that commit to GitHub main, never with force, and stops if the target is not `github.com`, GitHub main has moved, or the author address differs from the one on GitHub main. The dry run lists files new or changed since GitHub main that are not scanned (binary for git, or skipped as binary by the guard by extension or NUL byte); `--push` then also needs `--allow-binary`, given only after the owner has seen that list. Push only after the owner has said yes.
- Blocklist: `--blocklist <path>`, else `LIFEOS_REPO_GUARD_CONFIG`, else `~/.config/LIFEOS/USER/CONFIG/repo-guard.json`. The script stops when the file is missing or has no patterns, and on symlinks or non-binary files over 2 MB, which the guard would skip.
- Machine names, tailnet addresses, home paths, private repo names and personal names never go into this tree; they belong in USER. Test data uses `/home/user` and invented names.

## Pulse address

- Loopback port: `31337` (permanent, locally and via Tailscale).
- Local URL: `http://127.0.0.1:31337/`
- Tailscale URL: `https://<host>.<tailnet>.ts.net:31337/` (Tailscale Serve on the machine's MagicDNS name; no tag identity, so no `svc:lifeos`). The real address is in `~/.config/LIFEOS/USER/PROJECTS.md`.
- Runtime: `com.lifeos.pulse.service` (systemd user unit, linger on). Runs `~/.local/bin/bun` and sets `LIFEOS_PULSE_EXTRA_HOSTS=<host>.<tailnet>.ts.net` for the host guard, plus `LIFEOS_PULSE_ALLOWED_LOGINS` and `LIFEOS_PULSE_DENIED_IPS` for the tailnet guard.
- Publish: `tailscale serve --bg --https=31337 http://127.0.0.1:31337`
- Auth: requests via Tailscale Serve require a `Tailscale-User-Login` in `LIFEOS_PULSE_ALLOWED_LOGINS` and a source IP outside `LIFEOS_PULSE_DENIED_IPS`, else HTTP 403 (`PULSE/lib/tailnet-guard.ts`). Direct loopback requests (hooks) pass. Pulse stays bound to `127.0.0.1`; never set `LIFEOS_PULSE_BIND_ALL=1`.

## Voice, Relay, and Dictation modules

- **Tex / Relay** (`LifeOS/install/LIFEOS/RELAY/` + `LifeOS/install/hooks/TextingGuard.hook.ts`): text and voice messaging bridge to your DA over Telegram or Linq iMessage + Cloudflare Worker, with local transcription (`nb_whisper` on CUDA/CPU or `mlx_whisper` on macOS) and deterministic approval guard (`Setup/Relay.md`, `Tex/TexSystem.md`).
- **Desktop Dictation** (`LifeOS/install/LIFEOS/DICTATION/`): two-mode tap/hold dictation (tap < 400ms monologue without Enter, hold >= 400ms paste + Enter), `DictationPreroll` audio ring buffer, macOS Wispr Flow + Stream Deck + Hammerspoon (`Right Ctrl+J`), and Linux/Omarchy PipeWire + local GPU NB-Whisper (`Setup/Dictation.md`).
- **Voice Inbox & Blog Pipeline** (`LifeOS/install/LIFEOS/VOICE_INBOX/`): watched folder (`~/Opptak/inn`) for iPhone Voice Memos or Plaud recordings, local NB-Whisper transcription, Claude note/todo extraction, and recording-to-blog draft + cover brief pipeline (`Setup/VoiceInbox.md`).

## iPhone widgets and PWA

- `LifeOS/install/LIFEOS/PULSE/Widgets/AiLimits.js` (Scriptable) shows Claude and Codex limits on the iPhone via `https://your-tailnet-host.ts.net:31337/api/usage/limits` (your own Pulse address) over Tailscale.
- `LifeOS/install/LIFEOS/PULSE/Widgets/PulseOverview.js` (Scriptable) shows compact Pulse status, active modules, open wishes, pending approvals, unread notifications, failing jobs, AI limits, and data freshness via `GET /api/mobile/summary`. Setup in `Widgets/README.md`.
- `LifeOS/install/LIFEOS/PULSE/Observability/public/manifest.webmanifest` provides installable PWA metadata with dynamic theme-color sync.
- Deploy updates to `modules/usage.ts`, `modules/mobile-summary.ts`, or other Pulse modules via `make deploy`.
