import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// The public install ships this module without the Bunker implementation. A missing
// bin/bunker.ts must not spawn a failing `bun` every poll or log on every run.

const CACHE_BASE = join(homedir(), ".cache", "lifeos-test")
let bunkerDir = ""
let bunker: typeof import("./bunker.ts")

beforeAll(async () => {
  mkdirSync(CACHE_BASE, { recursive: true })
  bunkerDir = mkdtempSync(join(CACHE_BASE, "bunker-"))
  // BUNKER_DIR is read when the module loads, so set it before the import.
  process.env.BUNKER_DIR = bunkerDir
  bunker = await import("./bunker.ts")
})

afterAll(async () => {
  await bunker?.stop()
  delete process.env.BUNKER_DIR
  if (bunkerDir) rmSync(bunkerDir, { recursive: true, force: true })
})

function refreshRequest() {
  return bunker.handleRequest(new Request("http://127.0.0.1/api/bunker/refresh", { method: "POST" }), "/api/bunker/refresh")
}

test("a missing Bunker logs one line at start and spawns nothing", async () => {
  const spawn = spyOn(Bun, "spawn")
  const log = spyOn(console, "log").mockImplementation(() => {})
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await bunker.start()
    const res = await refreshRequest()
    expect(await res!.json()).toMatchObject({ ok: false, reason: "bunker not installed" })

    expect(spawn).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0][0])).toContain("Not installed")
    expect(bunker.health().status).toBe("unavailable")
  } finally {
    spawn.mockRestore()
    log.mockRestore()
    warn.mockRestore()
  }
})

test("a Bunker added after start is scanned without a restart", async () => {
  mkdirSync(join(bunkerDir, "bin"), { recursive: true })
  writeFileSync(
    join(bunkerDir, "bin", "bunker.ts"),
    'console.log(JSON.stringify({ apps: [], summary: { apps: 0 } }))\n',
  )
  const res = await refreshRequest()
  expect(await res!.json()).toMatchObject({ ok: true, reason: null })
  expect(bunker.health().status).toBe("healthy")
})
