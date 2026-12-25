---
last_updated: 2026-12-23T08:00:00Z
last_updated_by: claude-code
convention: pai-freshness-v1
version: 1.3.0
---

# Autonomous Harness & Continuous Tasks

LifeOS's autonomous harness connects tools, sensory data, execution hands, and recurring continuous loops so AI agents compound progress day over day instead of stopping after a single pass.

## Architecture

Five capability planes, inventoried per principal in `LIFEOS/USER/HARNESS/CAPABILITIES.md` and probed live by `PULSE/modules/harness.ts` (`/harness`):

1. **MCP & APIs** — structured tool connections (MCP servers in Claude, Codex, Antigravity; APIs like Forgejo, GitHub, Cloudflare).
2. **Real-Time Files, Data & Logs** — local repos, SQLite stores, Pulse search/freshness, systemd journals, and telemetry.
3. **Hands (Computer-Use & Browser-Use)** — keyboard/clipboard/window control (`wtype`, `xdotool`, `wl-copy`, `hyprctl`, `grim`), headless Playwright, and real-browser automation (`Interceptor`).
4. **Comms (Email & Phone)** — notifications (`ntfy`, `discord`), messaging bridge (`RELAY/` with `TextingGuard.hook.ts`), SMS/phone (`twilio`), and email (`gws` / Gmail).
5. **Payments & Credentials** — scoped secret vaults (`pass-cli`), TPM-encrypted card storage, and billing APIs behind explicit spending and approval guardrails.

## Continuous Task Loop (Anti-Laziness Mechanism)

Every ongoing goal (cutting expenses, growing revenue, growing traffic, user happiness, support, continuous product improvement) is tracked in a dedicated Markdown file under `LIFEOS/USER/CONTINUOUS/<slug>.md`.

Each tracker records:
- **Goal & Success Metrics**
- **Process** (repeatable operating loop)
- **Active Tasks** (`- [ ]` / `- [x]`)
- **Experiments & Hypothesis Log**
- **Results & Metrics History**
- **Open Questions** (numbered with proposed best answers `a, b, c…` for fast `1a, 2c` replies)
- **Next Iteration Handoff**

## Daily Continuation Runner

`LIFEOS/TOOLS/ContinuousRunner.ts` drives the daily continuation loop from `LIFEOS/USER/CONFIG/PULSE.user.toml`:

```bash
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts status                     # overview of all continuous trackers
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts prompt [--task <slug>]     # print full continuation prompt
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run [--task <slug>]        # write daily brief + continuation handoff
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run --execute              # execute headless continuation pass via OAuth Claude
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run --execute --dry-run    # show today's plan and awaiting branches; starts nothing, writes nothing
bun ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts answer <slug> "1a, 2c"     # record quick replies into DECISIONS_MEMORY.md
```

### Daily plan

Each run decides per tracker what happens today:

| Tracker | Today |
|---|---|
| `status` other than `active` | Skipped |
| `executor: <name>` in frontmatter | Owned by another system: never an agent, only follow-up |
| `cadence: daily` (default when missing) | Agent every day |
| `cadence: weekly` | Agent when `last_run` is missing or at least 7 days old |
| `cadence: monthly` | Agent when at least one calendar month has passed since `last_run` |
| Unknown `cadence` | Warning, treated as daily |
| `last_run` in the future | Warning, treated as due |
| Name not `[A-Za-z0-9._-]`, path with pattern characters, or path inside a `.claude` directory | Skipped with a warning (the agent could not be limited to it) |

The agent updates `last_run`; the runner never edits a tracker itself. The digest also lists changes to `status`, `executor` and `privacy_tier` since the previous run, since the agent can write its own frontmatter.

### Agent sandbox

Every due tracker gets its own headless Claude Code session:

- **Limits:** at most `LIFEOS_CONTINUOUS_CONCURRENCY` (default 3) at a time, least recently attempted first (from `runs.jsonl`). Each agent gets at most `LIFEOS_CONTINUOUS_BUDGET_MS / ceil(agents / concurrency)` and the whole run stays within `LIFEOS_CONTINUOUS_BUDGET_MS` (default 540000, below the 600 s Pulse job timeout). On timeout the agent's whole process group gets SIGTERM, then SIGKILL.
- **Permissions:** `--restricted` (user, project and local settings files, their hooks and their allow rules are ignored; file tools stay inside the working directories) and `--permission-mode dontAsk` (anything not pre-approved is denied). The agent reads with `Read`, `Grep`, `Glob`, `WebSearch` and `WebFetch`. The only write rule is `Edit(//<real path of its tracker>)`, which covers `Edit` and `Write`. Built-in Bash rules are read-only status commands; read-only `git log`, `ls` and similar run through Claude Code's own read-only check.
- **Deny rules:** they block common forms of git changes (`git <verb>`, `git -C <dir> <verb>`), file-writing commands, `curl` uploads, and Google Workspace CLI sending (`messages send`, `drafts send`, `spaces messages create`, `quickAdd`, `+send`, `+reply`, `+forward`), `+watch`, uploads, file output, `settings`, `permissions` and write methods (delete, trash, untrash, emptyTrash, insert, import, modify, patch, update, copy, clear and their batch forms). They match command text only, so they do not stop other programs or other forms of the same command (for example `git -c k=v commit`, or a script started through a broad allow rule).
- **Search words:** the gws word rules match anywhere in the command, so a search query that contains one of those words (`"q":"account delete request"`) is denied too. This is accepted; agents with gws rules are told in their prompt to rephrase such searches.
- **Secret files:** `Read(//**/.env)`, `Read(//**/.env.*)`, `Read(//**/*.pem)`, `Read(//**/*.key)` and `Read(//**/id_*)` bind Claude Code's file tools only (Read, and best effort Grep and Glob), not shell commands. On top of that, Bash commands whose text contains `.env`, `id_rsa`, `id_ed25519`, `.pem` or `.key` are denied as a best effort; a command that reaches a secret without naming it is not stopped, so keep read directories to the repositories the agents need.
- **Hooks:** `--settings` re-adds three LifeOS hooks: `PreToolGuard` before Bash, Write and Edit, `Safety` after WebFetch, WebSearch and MCP calls (marks fetched content as data), and `EventLogger` after every call. None of them can approve a call; the PermissionRequest hook is not used.
- **MCP:** always `--strict-mcp-config`. Servers named in `mcp__<server>__<tool>` rules are copied from the user's Claude Code config into a temporary private `--mcp-config`.

Extra rules are the weak spot, so keep them exact:

- `LIFEOS_CONTINUOUS_ALLOWED_TOOLS` adds rules to every agent.
- `LIFEOS_CONTINUOUS_TRACKER_TOOLS` adds rules to one tracker: a JSON object from tracker slug (the file name) to a list of rules, for example `{"support": ["Bash(mail-cli list*)"]}`. It is never read from the tracker itself, because the agent can write it; invalid JSON grants nothing and shows a warning.
- The plan and `--dry-run` warn about rules that start with `*`, have `*` instead of the first argument or before the end, end with `*` on a program that can run code or read any file (bash, sh, python, node, perl, make, base64, find, xargs, env, cat and similar), use an MCP wildcard or name a whole MCP server, or grant the Google Workspace CLI more than one read method. Grant `gws` only as exact read methods per tracker (for example `Bash(gws gmail users messages list*)`), plus `Bash(gws gmail users drafts create*)` where drafts are decided.

The job exits 1, with a line in the summary and a `## Problems` section in the digest, when an agent failed without changing its tracker, an agent finished without changing its tracker (same mtime and `last_run`), or the local run failed. An agent interrupted (timeout, max turns, non-zero exit) after it changed its tracker is `cut-off`: a warning, not a problem. A local failure is recorded and does not stop the cloud agents.

The agents run in their own process groups. If the runner gets SIGINT or SIGTERM (for example Ctrl+C on a manual run), it stops every agent group, removes its temporary MCP configs and exits; under Pulse and systemd the whole cgroup is stopped anyway.

### Follow-up mode

Every run also reads the `## Awaiting approval` table of each active tracker (columns Week/Uke, App, Branch/Gren, Finding/Viktigste funn, Status; branch in backticks, optionally followed by a short SHA in parentheses). For each app it finds the repo through `LIFEOS_CONTINUOUS_PROJECTS_FILE` (JSON: `{"projects": [{"id", "repo", "default_branch"}]}`, a list of such entries, or `{"<id>": "<path>"}`) or else `<root>/<app>` under the directories in `LIFEOS_CONTINUOUS_PROJECT_ROOTS`. It runs `git fetch --prune origin` and lists branches that exist on origin and are not merged into `origin/<base>`, with age in days (tip commit) and status, in the digest `MEMORY/CONTINUOUS/daily-<date>.md` and on stdout. A missing repo or network gives a note, never a crash, and the tracker is never changed. The same repos and roots are the extra read-only directories of the agents.

### Pulse job

Pulse runs `continuous-tasks-daily` from `PULSE.user.toml`. At startup Pulse disables a script job whose script is missing on the install; only paths the command actually runs count, so environment values and tool patterns such as `Bash(*scripts/x.sh status*)` inside `LIFEOS_CONTINUOUS_ALLOWED_TOOLS` no longer disable the job (`PULSE/lib/cron-scripts.ts`).

## Research & Decision Memory Protocol

- Back every non-trivial decision with deep research into how successful operators and products solve the problem.
- When in doubt, ask numbered questions with proposed best answers (`a, b, c…`, recommended first) so the principal can reply `1a, 2c`.
- Persist every answered decision in `LIFEOS/USER/PRINCIPAL/DECISIONS_MEMORY.md` and read it before asking any question so the same question is never asked twice.
