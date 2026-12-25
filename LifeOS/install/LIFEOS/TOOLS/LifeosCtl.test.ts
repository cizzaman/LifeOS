import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// scripts/lifeos-ctl.sh lives at the repository root; an installed LifeOS tree has no copy of it.
const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const CTL = join(REPO_ROOT, "scripts", "lifeos-ctl.sh");
const OBS_DIR = join(REPO_ROOT, "LifeOS", "install", "LIFEOS", "PULSE", "Observability");

let home = "";
let log = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lifeos-ctl-test-"));
  log = join(home, "bun-calls.log");
  // A fake bun first in the script's lookup order: it records each call and does nothing.
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bun"), `#!/bin/sh\nprintf '%s|%s\\n' "$(pwd -P)" "$*" >> "$FAKE_BUN_LOG"\n`, "utf8");
  chmodSync(join(bin, "bun"), 0o755);
});

afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("lifeos-ctl.sh build", () => {
  test.skipIf(!existsSync(CTL) || !existsSync(join(OBS_DIR, "out", "index.html")))(
    "installs Observability from bun.lock before every build, also when node_modules exists",
    () => {
      const res = Bun.spawnSync(["bash", CTL, "build"], {
        env: { HOME: home, PATH: "/usr/bin:/bin", FAKE_BUN_LOG: log },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(res.exitCode).toBe(0);
      const obs = realpathSync(OBS_DIR);
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls).toEqual([`${obs}|install --frozen-lockfile`, `${obs}|run build`]);
    },
  );
});
