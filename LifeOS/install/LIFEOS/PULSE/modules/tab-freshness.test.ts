import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  computeTabFreshness,
  getRegisteredTabs,
  handleRequest,
  health,
  invalidate,
  start,
  stop,
  type FreshnessPayload,
  type TabFreshnessRoots,
} from "./tab-freshness.ts"

const CACHE_BASE = join(homedir(), ".cache", "lifeos-test")
let emptyFixture = ""
let populatedFixture = ""
let emptyRoots: TabFreshnessRoots
let populatedRoots: TabFreshnessRoots

const REQUIRED_TABS = [
  "services",
  "x-likes",
  "travel",
  "anatomy",
  "voice",
  "harness",
  "pages",
  "wishes",
  "worklist",
  "dashboards",
  "automations",
  "workshop",
  "jobs",
  "traffic",
  "approvals",
  "privacy",
  "shortcuts",
  "books",
  "gear",
  "atlas",
  "conduit",
  "bunker",
  "upgrades",
  "usage",
  "content",
  "memory",
] as const

function writeDatedFile(filePath: string, content: string, mtime: Date) {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf-8")
  utimesSync(filePath, mtime, mtime)
}

function makeRoots(base: string): TabFreshnessRoots {
  const claudeDir = join(base, ".claude")
  const lifeosDir = join(claudeDir, "LIFEOS")
  const userDir = join(lifeosDir, "USER")
  const memoryDir = join(lifeosDir, "MEMORY")
  const pulseDir = join(lifeosDir, "PULSE")
  const pulseStateDir = join(pulseDir, "state")
  return {
    homeDir: base,
    claudeDir,
    lifeosDir,
    userDir,
    memoryDir,
    pulseDir,
    pulseStateDir,
    servicesDir: join(userDir, "SERVICES"),
    travelPath: join(userDir, "TRAVEL", "travel.json"),
    xLikesDbPath: join(memoryDir, "DATA", "x-likes.sqlite"),
    anatomyDistDir: join(userDir, "DATA", "anatomy-atlas"),
  }
}

beforeAll(() => {
  mkdirSync(CACHE_BASE, { recursive: true })
  emptyFixture = mkdtempSync(join(CACHE_BASE, "tab-fresh-empty-"))
  populatedFixture = mkdtempSync(join(CACHE_BASE, "tab-fresh-pop-"))
  emptyRoots = makeRoots(emptyFixture)
  populatedRoots = makeRoots(populatedFixture)
})

afterAll(async () => {
  await stop()
  if (emptyFixture) rmSync(emptyFixture, { recursive: true, force: true })
  if (populatedFixture) rmSync(populatedFixture, { recursive: true, force: true })
})

test("lifecycle: start(), health(), invalidate(), stop()", async () => {
  await stop()
  expect(health().status).toBe("stopped")

  await start()
  const h = health()
  expect(h.status).toBe("healthy")
  expect(typeof h.details?.tabs_registered).toBe("number")
  expect(Number(h.details?.tabs_registered)).toBeGreaterThanOrEqual(REQUIRED_TABS.length)

  invalidate()
  expect(health().details?.cache_entries).toBe(0)

  await stop()
  expect(health().status).toBe("stopped")
})

test("all required tabs are registered in REGISTRY", () => {
  const registered = new Set(getRegisteredTabs())
  for (const tab of REQUIRED_TABS) {
    expect(registered.has(tab)).toBe(true)
  }
})

test("every registered tab returns HTTP 200 and valid payload shape even when source files are missing", async () => {
  const allTabs = getRegisteredTabs()
  expect(allTabs.length).toBeGreaterThanOrEqual(45)

  for (const tabId of allTabs) {
    const req = new Request(
      `http://127.0.0.1:31337/api/tab-freshness?tab=${encodeURIComponent(tabId)}`,
      { method: "GET" },
    )
    const res = await handleRequest(req, "/api/tab-freshness", emptyRoots)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(200)
    expect(res!.headers.get("cache-control")).toBe("private, no-store")

    const body = (await res!.json()) as FreshnessPayload
    expect(body.tabId).toBe(tabId)
    expect(body.dataDate).toBeNull()
    expect(body.daysOld).toBeNull()
    expect(body.tier).toBe("unknown")
    expect(typeof body.label).toBe("string")
    expect(Array.isArray(body.perFile)).toBe(true)
    expect(body.perFile.length).toBeGreaterThan(0)
    for (const f of body.perFile) {
      expect(typeof f.name).toBe("string")
      expect(f.date).toBeNull()
      expect(f.source).toBe("unknown")
    }
  }
})

test("tiers (fresh / aging / stale) and frontmatter date precedence compute accurately", () => {
  const now = new Date("2026-12-16T12:00:00Z")
  const twoDaysAgo = new Date("2026-12-14T10:00:00Z")
  const fifteenDaysAgo = new Date("2026-12-01T10:00:00Z")
  const fiftyDaysAgo = new Date("2026-10-27T10:00:00Z")

  // Fresh: wishes.sqlite updated 2 days ago
  writeDatedFile(join(populatedRoots.pulseStateDir, "wishes.sqlite"), "placeholder", twoDaysAgo)
  const wishesFresh = computeTabFreshness("wishes", populatedRoots, now.getTime())
  expect(wishesFresh.tier).toBe("fresh")
  expect(wishesFresh.daysOld).toBe(2)
  expect(wishesFresh.dataDate).toBe("2026-12-14")
  expect(wishesFresh.perFile[0]?.source).toBe("mtime")

  // Aging: travel.json updated 15 days ago
  writeDatedFile(populatedRoots.travelPath!, "{}", fifteenDaysAgo)
  const travelAging = computeTabFreshness("travel", populatedRoots, now.getTime())
  expect(travelAging.tier).toBe("aging")
  expect(travelAging.daysOld).toBe(15)
  expect(travelAging.dataDate).toBe("2026-12-01")

  // Stale: pages.yaml updated 50 days ago
  writeDatedFile(join(populatedRoots.userDir, "CONFIG", "pages.yaml"), "pages: []\n", fiftyDaysAgo)
  const pagesStale = computeTabFreshness("pages", populatedRoots, now.getTime())
  expect(pagesStale.tier).toBe("stale")
  expect(pagesStale.daysOld).toBe(50)
  expect(pagesStale.dataDate).toBe("2026-10-27")

  // Frontmatter `last_reviewed` takes precedence over file mtime
  writeDatedFile(
    join(populatedRoots.userDir, "BOOKS.md"),
    "---\nlast_reviewed: 2026-12-15\n---\n# Books\n",
    fiftyDaysAgo,
  )
  const booksFm = computeTabFreshness("books", populatedRoots, now.getTime())
  expect(booksFm.tier).toBe("fresh")
  expect(booksFm.dataDate).toBe("2026-12-15")
  expect(booksFm.perFile.find((f) => f.name === "BOOKS.md")?.source).toBe("content")

  // Additional v2 tabs with real files on disk
  writeDatedFile(join(populatedRoots.pulseStateDir, "ai-studio.sqlite"), "db", twoDaysAgo)
  writeDatedFile(join(populatedRoots.pulseStateDir, "ops.sqlite"), "db", twoDaysAgo)
  writeDatedFile(populatedRoots.xLikesDbPath!, "db", twoDaysAgo)
  writeDatedFile(join(populatedRoots.anatomyDistDir!, "index.html"), "<html></html>", twoDaysAgo)
  writeDatedFile(join(populatedRoots.userDir, "SERVICES", "plugins", "demo.json"), "{}", twoDaysAgo)
  writeDatedFile(join(populatedRoots.userDir, "CONTINUOUS", "task.md"), "# Task", twoDaysAgo)
  writeDatedFile(join(populatedRoots.userDir, "VOICE_INBOX", "config.json"), "{}", twoDaysAgo)
  writeDatedFile(join(populatedRoots.pulseDir, "PULSE.toml"), "[modules]\n", twoDaysAgo)
  writeDatedFile(join(populatedRoots.pulseDir, "lib", "nav-manifest.ts"), "export {}\n", twoDaysAgo)
  writeDatedFile(join(populatedRoots.memoryDir, "OBSERVABILITY", "usage.jsonl"), "{}\n", twoDaysAgo)

  for (const tab of [
    "dashboards",
    "automations",
    "workshop",
    "approvals",
    "jobs",
    "traffic",
    "x-likes",
    "anatomy",
    "services",
    "harness",
    "voice",
    "privacy",
    "shortcuts",
    "usage",
    "worklist",
  ]) {
    const res = computeTabFreshness(tab, populatedRoots, now.getTime())
    expect(res.tier).toBe("fresh")
    expect(res.dataDate).toBe("2026-12-14")
  }
})

test("missing ?tab=, unknown tab, unrelated path, and non-GET method are handled cleanly", async () => {
  const noTabRes = await handleRequest(
    new Request("http://127.0.0.1:31337/api/tab-freshness"),
    "/api/tab-freshness",
    emptyRoots,
  )
  expect(noTabRes?.status).toBe(200)
  expect((await noTabRes!.json()).tier).toBe("unknown")

  const unknownTabRes = await handleRequest(
    new Request("http://127.0.0.1:31337/api/tab-freshness?tab=nonexistent-tab"),
    "/api/tab-freshness",
    emptyRoots,
  )
  expect(unknownTabRes?.status).toBe(200)
  expect((await unknownTabRes!.json()).tier).toBe("unknown")

  const postRes = await handleRequest(
    new Request("http://127.0.0.1:31337/api/tab-freshness?tab=telos", { method: "POST" }),
    "/api/tab-freshness",
    emptyRoots,
  )
  expect(postRes?.status).toBe(405)

  const otherPath = await handleRequest(
    new Request("http://127.0.0.1:31337/api/other"),
    "/api/other",
    emptyRoots,
  )
  expect(otherPath).toBeNull()
})
