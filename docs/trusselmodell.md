# Threat model

Read against the code on 24 December 2026. How the guards work is described under "Security model" in `AGENTS.md`. `SECURITY.md` comes from upstream and describes their release process, not this fork.

Only part 4 is accepted. Paths are under `LifeOS/install/LIFEOS/` unless they start at the root.

## 1. What runs

| Part | Where | Who | Data |
|---|---|---|---|
| This repository | public | anyone can read it | code and documents, never anything personal |
| Pulse | one machine at home, on loopback, published to a private network | the owner | goals, work, wishes, conversations and usage |
| Hooks (`LifeOS/install/hooks/`) | inside every agent session on that machine | every agent there | what the session sees |
| Scheduled jobs | the same machine | start agents without anyone watching | the trackers they are given |
| Relay, optional | the same machine and a small cloud worker | the owner, by text message | messages and transcripts |
| The user tree | a separate private repository, linked in | the owner and the agents | everything personal, and the memory |

## 2. What hurts the most

1. Private data, a key or an identity is published here. It cannot be taken back.
2. Someone else gets an agent to act with the owner's rights, through Pulse, through a message or through text the agent reads.
3. A machine approves something only a person may approve.
4. The data key is lost, and everything encrypted with it.
5. A merge from upstream quietly weakens a guard or a default.

## 3. Inside and outside

| Who | What they get | What holds it |
|---|---|---|
| The open internet | Outside. Reads this repository and reaches nothing else. Pulse listens on loopback only | `PULSE/pulse.ts` (`Bun.serve`), `PULSE/lib/host-guard.ts` |
| Readers of this repository | Never a key, an identity, a machine name, an address or a private path | `TOOLS/PublicRepoGuard.ts` in `make test`, which `.forgejo/workflows/ci.yml` runs on every push to main and `orch/` branches. The private blocklist exists only locally |
| A device on the private network | Inside only with a login on the owner's list and an address that is not denied. A device without a login is refused | `PULSE/lib/tailnet-guard.ts` |
| Hooks, agents and tools on the machine | Inside, without a login on loopback. They run as the owner | nothing here |
| Machine callers: MCP, automations and agents | Through `/mcp` they read, and only with `[mcp] allow_writes` on do they write or ask for a yes. They cannot give the yes there. Automations ask in the same queue. A plain local call straight to the routes is not held, see below the table. Only a yes, a one-time secret and read-only mode take the headers a browser adds on Pulse's own page | `PULSE/modules/mcp-server.ts`, `PULSE/modules/approvals.ts`, `PULSE/lib/actor.ts` (`isInteractiveBrowser`) |
| Anyone while read-only mode is on | Reads. Nothing is changed, started or exported, except on the few routes on its list | `PULSE/lib/read-only.ts` |
| A web page from somewhere else, open in the owner's browser | Outside. It can link to a page, also to one of the owner's own (`/api/pages/<slug>`, sandboxed). Every write is refused, and so is every other call to `/api` and `/mcp` except the workshop's scripts. Not held: where the browser sends no `Sec-Fetch-Site` (from before 2023, or on an `http://` name from `LIFEOS_PULSE_EXTRA_HOSTS`), an image tag can still reach the few GET routes that start work | `PULSE/lib/origin-guard.ts`, in one place for all routes (`PULSE/pulse.ts`) |
| Other apps on the same machine | Outside. They must not act as the owner | `PULSE/lib/origin-guard.ts` for their pages, `PULSE/lib/host-guard.ts` for requests with another host name |
| Messages through the relay | Only from senders on the allowlist. A risky action waits for a yes | `RELAY/config.ts` (`allowedSenders`), `RELAY/worker/src/index.ts`, `LifeOS/install/hooks/TextingGuard.hook.ts` |
| Text an agent reads: pages, mail, other repositories | Data, never instructions | a rule for the agents, not a lock |
| Upstream | Outside until it is merged | `make test`, and a person who reads the merge |

**Not held, and not accepted: an agent that sets out to get its own yes.** Agents run as the owner, so asking for a browser only stops mistakes. The shortest way around needs no trick: a plain local call to the routes behind an action (run a job, change its schedule, publish a dashboard, set the status of a wish) passes without a yes, because hooks and tools without a browser use the same routes. With `[mcp] allow_writes` on, `set_change_wish_status` and `dashboards_apply_ops` need no yes either, and neither does `dashboards.apply_ops` through `call_operation`, so denying the first two is not enough. `TOOLS/WishesMcp.ts --local` changes wishes without asking `[mcp]` at all. Such an agent can also send a browser's headers itself, drive a real browser, write to the database, claim the owner's login on loopback, or first turn off the rule that wishes need a yes (`TOOLS/Wishes.ts agent --mode direct`). A passkey on the owner's phone would stop the headers, the browser and the login, but not the rest. Proposals in `/upgrades` ask for no browser, because an agent may accept one on the owner's word in a session. A refused yes is in the log as `security.denied`, a tool call that reaches `/mcp` as `mcp.called` (read-only mode refuses all of them before that, without a line, and the rate limit logs `security.rate_limited`), and a change of that rule as `wish.settings_changed`.

## 4. Accepted

| Date | What | Why | Does not cover |
|---|---|---|---|
| 2026-10-21 | Loopback asks for no login | Every hook in every session calls it | listening on anything but loopback, and machine callers that approve |
| 2026-10-24 | Hooks never limit which agent, model or tools the owner uses | The owner decides | the guards for text message sessions and for what is published here |
| 2026-12-16 | Scheduled agents use cloud models, with secrets removed from the prompt | The local hardware is too small | trackers marked `local-only`, and secrets an agent reads after it has started |
| 2026-12-24 | Dependencies are audited here only when a push to main changes a lockfile, `scripts/lifeos-ctl.sh` or the audit workflow | A scheduled scan outside this repository covers the time between | a red audit |

## 5. Not reached

- The running installation: its list of logins, denied addresses, tokens and module switches, and whether the relay is on.
- Whether older branches and earlier published versions hold something the guard would stop today.
- Whether the encrypted state and its key have been restored from a backup.

Only the owner accepts a new risk. If the app gets a new address, a new way in or a new kind of data, this file changes in the same branch.
