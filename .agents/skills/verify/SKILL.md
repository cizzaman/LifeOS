---
name: verify
description: How to try a change in LifeOS. Read it before you change code, and run part 2 before every commit.
---
# Try LifeOS
1. **Make the checkout ready:** `for d in PULSE PULSE/Observability TOOLS; do (cd LifeOS/install/LIFEOS/$d && bun install --frozen-lockfile); done`
2. **Before every commit, under a minute:** `make test`. It covers types, design rules and the public repo guard. Never part 3 here.
3. **Once, before you deliver:**
   - Start with made up data on a free port: `bun .agents/skills/verify/prove.ts 8934`, after `make build` when you changed the dashboard. Port `31338` shows the new view, every other port the old one. `prove.ts <port> seed` puts the data back while it runs. Stop with Ctrl+C.
   - Look at what you changed in a real browser at 1440 and 390 px, light and dark.
   - Try to break it: empty, error, twice, without access and without network.
   - Full gate: `make ci`. It rebuilds the tracked `Observability/out/`. Commit that on its own when you changed the dashboard, otherwise put it back with `git restore` and `git clean -fd` on that folder.

**Never:** port 31337, `~/.claude`, the `USER` tree, `make sync`, `make deploy` and `scripts/publish-public.sh --push`.

If something here is wrong, fix it in the same commit. No numbers, dates or history. If a script does it, point to the script.
