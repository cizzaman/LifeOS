#!/usr/bin/env bun
// This checkout's Pulse with made up data and a HOME of its own, so nothing real is read or written.
//   bun .agents/skills/verify/prove.ts <port>        start, stop with Ctrl+C
//   bun .agents/skills/verify/prove.ts <port> seed   put the data back while it runs
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [port, mode = "start"] = process.argv.slice(2);
if (!/^\d{4,5}$/.test(port ?? "") || port === "31337") {
  console.error("Give a free port. 31337 is the installed Pulse.");
  process.exit(2);
}
const home = join(tmpdir(), `lifeos-prove-${port}`);

// Start over with a clean environment: Bun's homedir() ignores a HOME that is swapped later, and CLAUDE_CONFIG_DIR,
// LIFEOS_* and tokens from the caller would lead to real data. Without PULSE_URL the pages show the work list of the
// installed Pulse, because Pulse asks itself for it on 31337.
if (process.env.HOME !== home) {
  const env = { PATH: process.env.PATH ?? "", HOME: home, LIFEOS_PULSE_PORT: port, PULSE_URL: `http://127.0.0.1:${port}` };
  await run([process.execPath, import.meta.path, port, mode], env);
}

const pulse = join(import.meta.dir, "../../../LifeOS/install/LIFEOS/PULSE");
const root = join(home, ".claude/LIFEOS/PULSE");
const stateDir = join(root, "state");
const jobs = { healthcheck: "ok", "runtime-backup": "error" } as const;

rmSync(home, { recursive: true, force: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(
  join(root, "PULSE.toml"),
  [
    `port = ${port}`,
    `[observability]\nenabled = true\ndashboard_dir = "${pulse}/Observability/out"`,
    "[voice]\nenabled = false\n[hooks]\nenabled = false",
    ...Object.keys(jobs).map(
      (name) => `[[job]]\nname = "${name}"\nschedule = "0 3 * * *"\ntype = "script"\ncommand = "true"\noutput = "log"\nenabled = true`,
    ),
  ].join("\n"),
);

const { requestAction } = await import(join(pulse, "modules/approvals.ts"));
const { recordJobRun } = await import(join(pulse, "modules/jobs.ts"));
const by = { requestedBy: "example", requestedVia: "automation" };
requestAction({ actionId: "send_external_notification", payload: { channel: "ntfy", title: "The course moves to Thursday" }, ...by }, { stateDir });
requestAction({ actionId: "toggle_module", payload: { module: "travel", enabled: false }, ...by }, { stateDir });
for (const [jobName, status] of Object.entries(jobs)) {
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  recordJobRun({ jobName, status, startedAt, executor: "pulse", durationMs: 900, summary: "made up", notifyOnError: false }, { stateDir });
}

if (mode === "seed") process.exit();
await run([process.execPath, join(pulse, "pulse.ts")], process.env);

async function run(cmd: string[], env: Record<string, string | undefined>): Promise<never> {
  const child = Bun.spawn(cmd, { env, stdout: "inherit", stderr: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill());
  process.exit(await child.exited);
}
