import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { MemoryMailTransport } from "../lib/mail-transport.ts"
import { queryOpsEvents } from "../lib/ops-events.ts"
import { createBackup, executeBackupCli, verifyBackup } from "../../TOOLS/Backup.ts"
import { buildDoctorReadinessSummary, renderTable } from "../../TOOLS/Doctor.ts"
import { executePruneCli, runPruneRuntime } from "../../TOOLS/PruneRuntime.ts"
import { executeReadinessCli } from "../../TOOLS/Readiness.ts"
import {
  discoverAppRoutes,
  executeRouteAuditCli,
  runLiveRouteAudit,
  runStaticRouteAudit,
} from "../../TOOLS/RouteAudit.ts"
import {
  formatReadinessSummaryLine,
  formatReadinessTable,
  handleRequest,
  health,
  runReadinessChecks,
  start,
  stop,
  type ReadinessOptions,
} from "./readiness.ts"

const CACHE_BASE = join(homedir(), ".cache", "lifeos-test")
let testRoot = ""

function writeFile(filePath: string, content: string, mtime?: Date) {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf-8")
  if (mtime) utimesSync(filePath, mtime, mtime)
}

function makeHealthyReadinessFixture(name: string): {
  dir: string
  opts: ReadinessOptions
} {
  const dir = mkdtempSync(join(CACHE_BASE, `readiness-${name}-`))
  const now = new Date("2026-12-16T12:00:00Z")
  const outDir = join(dir, "out")
  const srcDir = join(dir, "src")
  const userDir = join(dir, "USER")
  const memoryDir = join(dir, "MEMORY")
  const stateDir = join(dir, "state")
  const backupDir = join(dir, "backups")
  const pulseTomlPath = join(dir, "PULSE.toml")

  writeFile(join(srcDir, "page.tsx"), "export default function Page() { return null }", new Date("2026-12-15T10:00:00Z"))
  writeFile(join(outDir, "index.html"), "<!doctype html><html><body>Pulse OK</body></html>", now)
  mkdirSync(userDir, { recursive: true })
  mkdirSync(memoryDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFile(pulseTomlPath, "[modules]\ntelos = true\nwork = true\nexport_pdf = false\n")

  // Create healthy WAL SQLite database
  const opsDb = new Database(join(stateDir, "ops.sqlite"))
  opsDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY);")
  opsDb.close()

  // Create valid 0600 .data-key
  const keyPath = join(stateDir, ".data-key")
  writeFileSync(keyPath, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n", { // gitleaks:allow (fast testnøkkel)
    mode: 0o600,
  })
  chmodSync(keyPath, 0o600)

  // Fresh backup manifest (2 hours old)
  writeFile(
    join(backupDir, "2026-12-16T10-00-00-000Z", "manifest.json"),
    JSON.stringify({ version: 1, createdAt: "2026-12-16T10:00:00Z", files: [] }),
  )

  const opts: ReadinessOptions = {
    bunVersion: "1.4.2",
    outDir,
    srcDir,
    userDir,
    memoryDir,
    stateDir,
    pulseTomlPath,
    pulseUserTomlPath: join(userDir, "CONFIG", "PULSE.user.toml"),
    backupDir,
    env: {
      LIFEOS_PULSE_BIND_ALL: "0",
      LIFEOS_PULSE_ALLOWED_LOGINS: "principal@example.org",
    },
    mountsContent: `/dev/nvme0n1p1 / ext4 rw,relatime 0 0\n`,
    now,
    getFreeDiskBytes: () => 50 * 1024 ** 3, // 50 GB
    probeNtp: async () => "yes",
    findChromium: () => "/usr/bin/chromium",
    mailTransport: new MemoryMailTransport({ configured: true }),
  }

  return { dir, opts }
}

beforeAll(() => {
  mkdirSync(CACHE_BASE, { recursive: true })
  testRoot = mkdtempSync(join(CACHE_BASE, "o012-suite-"))
})

afterAll(async () => {
  await stop()
  if (testRoot) rmSync(testRoot, { recursive: true, force: true })
})

// ── 1. Readiness module & CLI tests ──

test("readiness: all 11 checks pass on a healthy installation and HTTP /api/readiness returns 200", async () => {
  const { dir, opts } = makeHealthyReadinessFixture("pass")
  try {
    const report = await runReadinessChecks(opts)
    expect(report.status).toBe("pass")
    expect(report.checks.length).toBe(11)
    for (const c of report.checks) {
      expect(c.status).toBe("pass")
    }

    const expectedIds = [
      "bun_runtime",
      "observability_build",
      "user_memory_dirs",
      "disk_space",
      "sqlite_storage",
      "pulse_config",
      "security_guards",
      "encryption_key",
      "mail_and_pdf",
      "backup_age",
      "clock_sync",
    ]
    expect(report.checks.map((c) => c.id)).toEqual(expectedIds)

    // Lifecycle & HTTP endpoint
    await start()
    expect(health().status).toBe("healthy")

    const res = await handleRequest(
      new Request("http://127.0.0.1:31337/api/readiness", { method: "GET" }),
      "/api/readiness",
      opts,
    )
    expect(res?.status).toBe(200)
    expect(res?.headers.get("cache-control")).toBe("private, no-store")
    const json = await res!.json()
    expect(json.status).toBe("pass")
    expect(json.checks.length).toBe(11)

    const postRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/readiness", { method: "POST" }),
      "/api/readiness",
      opts,
    )
    expect(postRes?.status).toBe(405)

    // Table & summary formatting
    const table = formatReadinessTable(report)
    expect(table).toContain("LifeOS Readiness — PASS")
    expect(formatReadinessSummaryLine(report)).toBe("Readiness: PASS (11 pass, 0 warn, 0 fail)")

    // CLI exit 0 on pass
    const cli = await executeReadinessCli(["--json"], opts)
    expect(cli.exitCode).toBe(0)
    expect(JSON.parse(cli.output).status).toBe("pass")

    await stop()
    expect(health().status).toBe("stopped")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readiness: non-fatal warnings (disk < 10GB, stale backup > 48h, NTP unavailable, optional mail/PDF) yield status='warn' and CLI exit 0", async () => {
  const { dir, opts } = makeHealthyReadinessFixture("warn")
  try {
    // Make backup 72h old
    writeFile(
      join(opts.backupDir!, "2026-12-16T10-00-00-000Z", "manifest.json"),
      JSON.stringify({ version: 1, createdAt: "2026-12-13T10:00:00Z", files: [] }),
    )

    const warnOpts: ReadinessOptions = {
      ...opts,
      getFreeDiskBytes: () => 5 * 1024 ** 3, // 5 GB (< 10 GB -> warn)
      probeNtp: async () => null, // unavailable -> warn
      findChromium: () => null,
      mailTransport: new MemoryMailTransport({ configured: false }),
    }

    const report = await runReadinessChecks(warnOpts)
    expect(report.status).toBe("warn")
    const byId = new Map(report.checks.map((c) => [c.id, c]))
    expect(byId.get("disk_space")?.status).toBe("warn")
    expect(byId.get("backup_age")?.status).toBe("warn")
    expect(byId.get("clock_sync")?.status).toBe("warn")
    expect(byId.get("mail_and_pdf")?.status).toBe("warn")

    // Exit 0 on warn (never fails on non-fatal warnings)
    const cli = await executeReadinessCli([], warnOpts)
    expect(cli.exitCode).toBe(0)
    expect(cli.output).toContain("[WARN]")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readiness: fatal errors (disk < 2GB, BIND_ALL=1, NFS SQLite, broken TOML, __next_error__) yield status='fail' and CLI exit 1", async () => {
  const { dir, opts } = makeHealthyReadinessFixture("fail")
  try {
    writeFile(join(opts.outDir!, "index.html"), "<html>__next_error__</html>")
    writeFile(opts.pulseTomlPath!, "this is = [not valid toml")

    const failOpts: ReadinessOptions = {
      ...opts,
      userDir: join(dir, "NONEXISTENT_USER"),
      getFreeDiskBytes: () => 1 * 1024 ** 3, // 1 GB (< 2 GB -> fail)
      mountsContent: `nas:/export ${opts.stateDir} nfs4 rw 0 0\n`,
      env: {
        LIFEOS_PULSE_BIND_ALL: "1",
      },
    }

    const report = await runReadinessChecks(failOpts)
    expect(report.status).toBe("fail")
    const byId = new Map(report.checks.map((c) => [c.id, c]))
    expect(byId.get("observability_build")?.status).toBe("fail")
    expect(byId.get("user_memory_dirs")?.status).toBe("fail")
    expect(byId.get("disk_space")?.status).toBe("fail")
    expect(byId.get("sqlite_storage")?.status).toBe("fail")
    expect(byId.get("pulse_config")?.status).toBe("fail")
    expect(byId.get("security_guards")?.status).toBe("fail")

    const cli = await executeReadinessCli(["--json"], failOpts)
    expect(cli.exitCode).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 2. Doctor.ts readiness summary integration ──

test("Doctor.ts includes readiness summary line in table output without breaking existing format", async () => {
  const { dir, opts } = makeHealthyReadinessFixture("doctor")
  try {
    const summaryLine = await buildDoctorReadinessSummary(opts)
    expect(summaryLine).toBe("Readiness: PASS (11 pass, 0 warn, 0 fail)")

    const rendered = renderTable(
      {
        version: 1,
        updatedAt: "2026-12-16T12:00:00Z",
        note: "test",
        capabilities: {
          ripgrep: {
            state: "live",
            checkedAt: "2026-12-16T12:00:00Z",
            ttlHours: 168,
            detail: "rg on PATH",
            fixCmd: null,
            probeClass: "offline",
          },
        },
        ackedBroken: [],
      },
      summaryLine,
    )

    expect(rendered).toContain("LifeOS Doctor — capability check")
    expect(rendered).toContain("Fast filesystem search (ripgrep) — live")
    expect(rendered).toContain("Readiness: PASS (11 pass, 0 warn, 0 fail)")
    expect(rendered).toContain("Re-run any time:")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 3. RouteAudit.ts static and live tests ──

test("RouteAudit: static mode passes on repo and catches missing manifest entry, missing HTML, and __next_error__", async () => {
  // Real repository static audit
  const repoAudit = runStaticRouteAudit()
  expect(repoAudit.ok).toBe(true)
  expect(repoAudit.routesChecked).toBeGreaterThanOrEqual(47)
  expect(repoAudit.manifestMissing).toEqual([])
  expect(repoAudit.nextErrorRoutes).toEqual([])

  // Synthetic broken fixture
  const fixture = mkdtempSync(join(CACHE_BASE, "route-audit-"))
  try {
    const appDir = join(fixture, "app")
    const outDir = join(fixture, "out")
    writeFile(join(appDir, "page.tsx"), "export default function Home() {}")
    writeFile(join(appDir, "work", "page.tsx"), "export default function Work() {}")
    writeFile(join(appDir, "unlisted-secret-route", "page.tsx"), "export default function Bad() {}")

    writeFile(join(outDir, "index.html"), "<html><body>Home OK</body></html>")
    writeFile(join(outDir, "work.html"), "<html><body>__next_error__</body></html>")
    // unlisted-secret-route.html intentionally missing

    expect(discoverAppRoutes(appDir)).toEqual(["/", "/unlisted-secret-route", "/work"])

    const broken = runStaticRouteAudit({ appDir, outDir, requireOutDir: true })
    expect(broken.ok).toBe(false)
    expect(broken.manifestMissing).toEqual(["/unlisted-secret-route"])
    expect(broken.missingHtml).toEqual(["/unlisted-secret-route"])
    expect(broken.nextErrorRoutes).toEqual(["/work"])

    const cliFail = await executeRouteAuditCli(["--app", appDir, "--out", outDir, "--json"])
    expect(cliFail.exitCode).toBe(1)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test("RouteAudit: live mode respects disabled modules, fails on 5xx, and fails on slow calls exceeding threshold", async () => {
  const probedPaths: string[] = []
  const okFetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    probedPaths.push(url.pathname + url.search)
    if (url.pathname === "/api/config/modules") {
      return Response.json({ modules: { da: false, air: false, telos: true, work: true } })
    }
    return new Response("ok", { status: 200 })
  }) as unknown as typeof fetch

  const passLive = await runLiveRouteAudit({
    baseUrl: "http://127.0.0.1:31337",
    thresholdMs: 500,
    routes: ["/", "/work", "/assistant", "/air"],
    fetchFn: okFetch,
  })
  expect(passLive.ok).toBe(true)
  expect(probedPaths).toContain("/healthz")
  expect(probedPaths).toContain("/robots.txt")
  expect(probedPaths).toContain("/work")
  expect(probedPaths).not.toContain("/assistant")
  expect(probedPaths).not.toContain("/air")

  // 500 failure
  const errFetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    if (url.pathname === "/work") return new Response("boom", { status: 500 })
    if (url.pathname === "/api/config/modules") return Response.json({ modules: { work: true } })
    return new Response("ok", { status: 200 })
  }) as unknown as typeof fetch

  const fail500 = await runLiveRouteAudit({
    baseUrl: "http://127.0.0.1:31337",
    thresholdMs: 500,
    routes: ["/", "/work"],
    fetchFn: errFetch,
  })
  expect(fail500.ok).toBe(false)
  expect(fail500.failedProbes.some((p) => p.path === "/work" && p.status === 500)).toBe(true)

  // Slow response exceeds threshold
  const slowFetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    if (url.pathname === "/work") {
      await new Promise((r) => setTimeout(r, 35))
    }
    if (url.pathname === "/api/config/modules") return Response.json({ modules: { work: true } })
    return new Response("ok", { status: 200 })
  }) as unknown as typeof fetch

  const failSlow = await runLiveRouteAudit({
    baseUrl: "http://127.0.0.1:31337",
    thresholdMs: 15,
    routes: ["/work"],
    fetchFn: slowFetch,
  })
  expect(failSlow.ok).toBe(false)
  expect(failSlow.slowProbes.some((p) => p.path === "/work")).toBe(true)
})

// ── 4. Backup.ts tests (strictly inside ~/.cache/lifeos-test-*) ──

test("Backup: VACUUM INTO hot backup, excludes .data-key/.env, enforces 0700, verifies integrity, rejects tampering/traversal, rotates old backups, logs ops event", () => {
  const fixture = mkdtempSync(join(CACHE_BASE, "backup-test-"))
  try {
    const stateDir = join(fixture, "state")
    const backupRoot = join(fixture, "backups")
    const pulseToml = join(fixture, "PULSE.toml")
    mkdirSync(stateDir, { recursive: true })

    // Create WAL databases
    const wishesDb = new Database(join(stateDir, "wishes.sqlite"))
    wishesDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'ok');")
    wishesDb.close()

    const opsDb = new Database(join(stateDir, "ops.sqlite"))
    opsDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY);")
    opsDb.close()

    // Create state JSON + PULSE.toml + excluded secrets
    writeFile(join(stateDir, "state.json"), JSON.stringify({ version: 1, jobs: {} }))
    writeFile(join(stateDir, ".data-key"), "SUPER_SECRET_KEY_MUST_NOT_BE_COPIED\n")
    writeFile(join(stateDir, ".env"), "SECRET_TOKEN=MUST_NOT_BE_COPIED\n")
    writeFile(pulseToml, "[modules]\ntelos = true\n")

    const b1 = createBackup({
      destDir: backupRoot,
      stateDir,
      pulseTomlPath: pulseToml,
      keep: 2,
      now: new Date("2026-12-14T03:30:00Z"),
    })
    expect(b1.ok).toBe(true)
    expect(b1.sqliteCount).toBe(2)
    expect(b1.filesCount).toBe(4) // 2 sqlite + state.json + PULSE.toml

    // Verify 0700 directory permissions
    expect(statSync(b1.backupDir).mode & 0o777).toBe(0o700)

    // Verify .data-key and .env are NEVER included
    const backedPaths = b1.manifest.files.map((f) => f.path)
    expect(backedPaths).toContain("sqlite/wishes.sqlite")
    expect(backedPaths).toContain("sqlite/ops.sqlite")
    expect(backedPaths).toContain("state/state.json")
    expect(backedPaths).toContain("config/PULSE.toml")
    expect(backedPaths.some((p) => p.includes(".data-key") || p.includes(".env"))).toBe(false)

    // Verify ops-events logged backup.completed
    const events = queryOpsEvents({ eventType: "backup.completed", stateDir })
    expect(events.length).toBeGreaterThanOrEqual(1)

    // Verify succeeds with PRAGMA integrity_check
    const v1 = verifyBackup(b1.backupDir)
    expect(v1.ok).toBe(true)
    expect(v1.filesChecked).toBe(4)
    expect(v1.sqliteChecked).toBe(2)
    expect(v1.errors).toEqual([])

    // Verify CLI verify succeeds
    const cliVerify = executeBackupCli(["verify", b1.backupDir, "--json"])
    expect(cliVerify.exitCode).toBe(0)

    // Rotation: create 2 more backups with keep=2 -> oldest (b1) gets pruned
    const b2 = createBackup({
      destDir: backupRoot,
      stateDir,
      pulseTomlPath: pulseToml,
      keep: 2,
      now: new Date("2026-12-15T03:30:00Z"),
    })
    const b3 = createBackup({
      destDir: backupRoot,
      stateDir,
      pulseTomlPath: pulseToml,
      keep: 2,
      now: new Date("2026-12-16T03:30:00Z"),
    })
    expect(b3.prunedDirs.length).toBe(1)
    expect(existsSync(b1.backupDir)).toBe(false)
    expect(existsSync(b2.backupDir)).toBe(true)
    expect(existsSync(b3.backupDir)).toBe(true)
    expect(readdirSync(backupRoot).length).toBe(2)

    // Tamper detection on b3
    writeFileSync(join(b3.backupDir, "state", "state.json"), '{"tampered":true}')
    const tampered = verifyBackup(b3.backupDir)
    expect(tampered.ok).toBe(false)
    expect(tampered.errors.some((e) => e.includes("SHA-256 mismatch"))).toBe(true)

    // Path traversal rejection in manifest.json
    writeFileSync(
      join(b2.backupDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        createdAt: "2026-12-15T03:30:00Z",
        files: [{ path: "../outside.txt", kind: "config", sizeBytes: 1, sha256: "0".repeat(64) }],
      }),
    )
    const traversal = verifyBackup(b2.backupDir)
    expect(traversal.ok).toBe(false)
    expect(traversal.errors.some((e) => e.includes("traversal"))).toBe(true)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

// ── 5. PruneRuntime.ts tests ──

test("PruneRuntime: truncates oversized JSONL on line boundaries and enforces all 12 SQLite retention policies + WAL checkpoint", () => {
  const fixture = mkdtempSync(join(CACHE_BASE, "prune-test-"))
  try {
    const stateDir = join(fixture, "state")
    const memoryDir = join(fixture, "MEMORY")
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(memoryDir, "OBSERVABILITY"), { recursive: true })
    mkdirSync(join(memoryDir, "STATE"), { recursive: true })

    const now = new Date("2026-12-16T04:15:00Z")
    const recentIso = "2026-12-10T00:00:00.000Z" // 6d ago (kept by all rules including 14d)
    const old20dIso = "2026-11-20T00:00:00.000Z" // 26d ago (pruned by 14d, kept by 30d/90d)
    const old45dIso = "2026-10-30T00:00:00.000Z" // 47d ago (pruned by 30d, kept by 90d)
    const old120dIso = "2026-08-01T00:00:00.000Z" // 137d ago (pruned by 90d)

    // 1. Oversized JSONL (over 2048 test threshold -> keep last 600 bytes on line boundary)
    const bigJsonlPath = join(memoryDir, "OBSERVABILITY", "events.jsonl")
    const smallJsonlPath = join(memoryDir, "STATE", "small.jsonl")
    const lines = Array.from({ length: 80 }, (_, idx) =>
      JSON.stringify({ seq: idx, msg: "event-line-payload-for-truncation-test" }),
    )
    writeFileSync(bigJsonlPath, `${lines.join("\n")}\n`, "utf-8")
    writeFileSync(smallJsonlPath, `${JSON.stringify({ keep: true })}\n`, "utf-8")
    const origSize = statSync(bigJsonlPath).size

    // 2. ops.sqlite tables (job_runs 30d, ops_events/traffic_events/security_signals/notifications/mail_deliveries 90d)
    const opsDb = new Database(join(stateDir, "ops.sqlite"))
    opsDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE job_runs (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL);
      CREATE TABLE ops_events (id INTEGER PRIMARY KEY, ts TEXT NOT NULL);
      CREATE TABLE traffic_events (id INTEGER PRIMARY KEY, ts TEXT NOT NULL);
      CREATE TABLE security_signals (hour_bucket TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE notifications (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE mail_deliveries (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
    `)
    opsDb.query("INSERT INTO job_runs (started_at) VALUES (?), (?)").run(old45dIso, recentIso)
    opsDb.query("INSERT INTO ops_events (ts) VALUES (?), (?)").run(old120dIso, old45dIso)
    opsDb.query("INSERT INTO traffic_events (ts) VALUES (?), (?)").run(old120dIso, recentIso)
    opsDb
      .query("INSERT INTO security_signals (hour_bucket, kind, count) VALUES (?, 'probe_path', 1), (?, 'probe_path', 1)")
      .run("2026-08-01T00:00:00Z", "2026-12-10T00:00:00Z")
    opsDb.query("INSERT INTO notifications (created_at) VALUES (?), (?)").run(old120dIso, recentIso)
    opsDb.query("INSERT INTO mail_deliveries (created_at) VALUES (?), (?)").run(old120dIso, recentIso)
    opsDb.close()

    // 3. wishes.sqlite (worklist_notices 30d)
    const wishesDb = new Database(join(stateDir, "wishes.sqlite"))
    wishesDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE worklist_notices (notice_key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    `)
    wishesDb
      .query("INSERT INTO worklist_notices (notice_key, created_at) VALUES ('old', ?), ('new', ?)")
      .run(old45dIso, recentIso)
    wishesDb.close()

    // 4. ai-studio.sqlite (ai_refs 90d, automation_runs 90d, dashboard_reports 14d, workshop_reports 14d, pending_actions >30d expired)
    const aiDb = new Database(join(stateDir, "ai-studio.sqlite"))
    aiDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE ai_refs (run_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE automation_runs (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL);
      CREATE TABLE dashboard_reports (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE workshop_reports (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE pending_actions (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
    `)
    aiDb.query("INSERT INTO ai_refs (run_id, created_at) VALUES ('r1', ?), ('r2', ?)").run(old120dIso, recentIso)
    aiDb.query("INSERT INTO automation_runs (started_at) VALUES (?), (?)").run(old120dIso, recentIso)
    aiDb.query("INSERT INTO dashboard_reports (created_at) VALUES (?), (?)").run(old20dIso, recentIso)
    aiDb.query("INSERT INTO workshop_reports (created_at) VALUES (?), (?)").run(old20dIso, recentIso)
    aiDb.query("INSERT INTO pending_actions (id, expires_at) VALUES ('p1', ?), ('p2', ?)").run(old45dIso, recentIso)
    aiDb.close()

    // Dry run must NOT modify JSONL or delete any rows
    const dryReport = runPruneRuntime({
      dryRun: true,
      stateDir,
      memoryDir,
      maxJsonlBytes: 2048,
      keepJsonlBytes: 600,
      now,
    })
    expect(dryReport.ok).toBe(true)
    expect(dryReport.dryRun).toBe(true)
    expect(dryReport.jsonlPruned.length).toBe(1)
    expect(dryReport.jsonlPruned[0].action).toBe("would-truncate")
    expect(dryReport.totalRowsPruned).toBe(12)
    expect(statSync(bigJsonlPath).size).toBe(origSize)

    // Real run applies truncation + deletions + WAL checkpoint
    const applied = runPruneRuntime({
      dryRun: false,
      stateDir,
      memoryDir,
      maxJsonlBytes: 2048,
      keepJsonlBytes: 600,
      now,
    })
    expect(applied.ok).toBe(true)
    expect(applied.jsonlPruned.length).toBe(1)
    expect(applied.jsonlPruned[0].action).toBe("truncated")
    expect(applied.totalRowsPruned).toBe(12)
    expect(applied.databases.every((d) => d.checkpointed)).toBe(true)

    // Verify truncated JSONL is smaller and every remaining line parses as valid JSON (line boundary preserved!)
    const afterText = readFileSync(bigJsonlPath, "utf-8")
    expect(Buffer.byteLength(afterText, "utf-8")).toBeLessThanOrEqual(600)
    const remainingLines = afterText.split("\n").filter(Boolean)
    expect(remainingLines.length).toBeGreaterThan(0)
    for (const line of remainingLines) {
      const parsed = JSON.parse(line) as { seq: number }
      expect(typeof parsed.seq).toBe("number")
    }
    // Last line must be seq 79 (newest preserved)
    expect((JSON.parse(remainingLines[remainingLines.length - 1]!) as { seq: number }).seq).toBe(79)
    // Small JSONL untouched
    expect(readFileSync(smallJsonlPath, "utf-8")).toContain('"keep":true')

    // Verify exactly 1 recent row remains in every table
    const checkCount = (dbFile: string, table: string): number => {
      const db = new Database(join(stateDir, dbFile), { readonly: true })
      try {
        return Number((db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
      } finally {
        db.close()
      }
    }
    expect(checkCount("ops.sqlite", "job_runs")).toBe(1)
    expect(checkCount("ops.sqlite", "ops_events")).toBe(1)
    expect(checkCount("ops.sqlite", "traffic_events")).toBe(1)
    expect(checkCount("ops.sqlite", "security_signals")).toBe(1)
    expect(checkCount("ops.sqlite", "notifications")).toBe(1)
    expect(checkCount("ops.sqlite", "mail_deliveries")).toBe(1)
    expect(checkCount("wishes.sqlite", "worklist_notices")).toBe(1)
    expect(checkCount("ai-studio.sqlite", "ai_refs")).toBe(1)
    expect(checkCount("ai-studio.sqlite", "automation_runs")).toBe(1)
    expect(checkCount("ai-studio.sqlite", "dashboard_reports")).toBe(1)
    expect(checkCount("ai-studio.sqlite", "workshop_reports")).toBe(1)
    expect(checkCount("ai-studio.sqlite", "pending_actions")).toBe(1)

    // CLI dry-run smoke check, on the fixture clock: with the real clock the 6-day-old rows pass the 14-day
    // rule from 2026-12-24 on and the check turns red by date alone.
    const cliDry = executePruneCli(
      ["--dry-run", "--json", "--state-dir", stateDir, "--memory-dir", memoryDir],
      { now },
    )
    expect(cliDry.exitCode).toBe(0)
    expect(JSON.parse(cliDry.output).totalRowsPruned).toBe(0)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
