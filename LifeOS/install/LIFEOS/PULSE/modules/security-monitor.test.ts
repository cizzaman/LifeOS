import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import {
  checkBackupAge,
  checkTlsExpiry,
  getSecurityOverview,
  handleRequest,
  isProbePath,
  pruneSecuritySignals,
  recordSecuritySignal,
  runDependencyAudit,
} from "./security-monitor";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = join(homedir(), ".cache");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.LIFEOS_TLS_CHECK_HOST;
  delete process.env.LIFEOS_BACKUP_DIR;
  resetReadOnlyForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("security-monitor module", () => {
  test("detects common scanner probe paths and ignores normal routes", () => {
    expect(isProbePath("/.env")).toBe(true);
    expect(isProbePath("/.git/config")).toBe(true);
    expect(isProbePath("/wp-login.php")).toBe(true);
    expect(isProbePath("/phpmyadmin/index.php")).toBe(true);
    expect(isProbePath("/backup.sql")).toBe(true);
    expect(isProbePath("/api/security/signals")).toBe(false);
    expect(isProbePath("/wishes")).toBe(false);
  });

  test("aggregates hourly security signals and prunes entries older than 90 days", async () => {
    const stateDir = makeTempDir("lifeos-test-sec-");
    const now = new Date("2026-12-16T14:25:00Z");
    const sameHour = new Date("2026-12-16T14:55:00Z");
    const oldDate = new Date("2026-08-01T10:00:00Z");

    recordSecuritySignal("denied_host", { now, stateDir });
    recordSecuritySignal("denied_host", { now: sameHour, stateDir, count: 2 });
    recordSecuritySignal("denied_tailnet", { now, stateDir });
    recordSecuritySignal("rate_limited", { now, stateDir });
    recordSecuritySignal("server_error", { now, stateDir });
    recordSecuritySignal("probe_path", { now, stateDir, count: 4 });
    recordSecuritySignal("large_response", { now, stateDir });
    recordSecuritySignal("probe_path", { now: oldDate, stateDir, count: 10 });

    const overview = await getSecurityOverview(7, {
      stateDir,
      backupDir: join(stateDir, "missing-backups"),
      tlsHost: null,
      now,
    });

    expect(overview.signals.status).toBe("ok");
    expect(overview.signals.totals.denied_host).toBe(3);
    expect(overview.signals.totals.denied_tailnet).toBe(1);
    expect(overview.signals.totals.rate_limited).toBe(1);
    expect(overview.signals.totals.server_error).toBe(1);
    expect(overview.signals.totals.probe_path).toBe(4);
    expect(overview.signals.totals.large_response).toBe(1);
    expect(overview.signals.totalCount).toBe(11);

    const pruned = pruneSecuritySignals(90, stateDir, now);
    expect(pruned).toBe(1);
  });

  test("evaluates backup age with 3-state model (not-configured, ok, warning > 48h, unreachable)", () => {
    const now = new Date("2026-12-16T12:00:00Z");
    const missingDir = join(makeTempDir("lifeos-test-bak-empty-"), "does-not-exist");
    expect(checkBackupAge({ backupDir: missingDir, now }).status).toBe("not-configured");

    // Fresh backup (< 48h) -> ok, warning=false
    const freshRoot = makeTempDir("lifeos-test-bak-fresh-");
    const freshRun = join(freshRoot, "2026-12-16");
    mkdirSync(freshRun, { recursive: true });
    writeFileSync(
      join(freshRun, "manifest.json"),
      JSON.stringify({ createdAt: "2026-12-16T03:30:00Z", files: ["ops.sqlite", "PULSE.toml"] }),
      "utf-8",
    );
    const freshRes = checkBackupAge({ backupDir: freshRoot, now });
    expect(freshRes.status).toBe("ok");
    expect(freshRes.warning).toBe(false);
    expect(freshRes.filesCount).toBe(2);

    // Stale backup (> 48h) -> ok, warning=true
    const staleRoot = makeTempDir("lifeos-test-bak-stale-");
    const staleRun = join(staleRoot, "2026-12-10");
    mkdirSync(staleRun, { recursive: true });
    writeFileSync(
      join(staleRun, "manifest.json"),
      JSON.stringify({ createdAt: "2026-12-10T03:30:00Z", files: ["ops.sqlite"] }),
      "utf-8",
    );
    const staleRes = checkBackupAge({ backupDir: staleRoot, now });
    expect(staleRes.status).toBe("ok");
    expect(staleRes.warning).toBe(true);

    // Corrupt manifest -> unreachable
    const corruptRoot = makeTempDir("lifeos-test-bak-corrupt-");
    writeFileSync(join(corruptRoot, "manifest.json"), "{not-valid-json", "utf-8");
    const corruptRes = checkBackupAge({ backupDir: corruptRoot, now });
    expect(corruptRes.status).toBe("unreachable");
  });

  test("evaluates optional TLS expiry with 3-state model and 21-day warning threshold (zero network calls)", async () => {
    const now = new Date("2026-12-16T12:00:00Z");

    // Unconfigured
    const unconf = await checkTlsExpiry({ tlsHost: null, now });
    expect(unconf.status).toBe("not-configured");
    expect(unconf.warning).toBe(false);

    // Unreachable host
    const unreach = await checkTlsExpiry({
      tlsHost: "pulse.example.org",
      now,
      probeTls: async () => ({ ok: false, reason: "connect_failed" }),
    });
    expect(unreach.status).toBe("unreachable");
    expect(unreach.host).toBe("pulse.example.org");

    // Healthy cert (60 days remaining)
    const okCert = await checkTlsExpiry({
      tlsHost: "https://pulse.example.org:31337",
      now,
      probeTls: async () => ({
        ok: true,
        validTo: new Date(now.getTime() + 60 * 86_400_000),
        issuer: "Example CA",
      }),
    });
    expect(okCert.status).toBe("ok");
    expect(okCert.warning).toBe(false);
    expect(okCert.expired).toBe(false);
    expect(okCert.daysRemaining).toBe(60);

    // Expiring soon (10 days < 21d threshold) -> warning=true
    const soonCert = await checkTlsExpiry({
      tlsHost: "pulse.example.org",
      now,
      probeTls: async () => ({
        ok: true,
        validTo: new Date(now.getTime() + 10 * 86_400_000),
        issuer: "Example CA",
      }),
    });
    expect(soonCert.status).toBe("ok");
    expect(soonCert.warning).toBe(true);
    expect(soonCert.expired).toBe(false);
    expect(soonCert.daysRemaining).toBe(10);
  });

  test("caches dependency audit via POST /api/security/audit and blocks audit refresh in read-only mode", async () => {
    const stateDir = makeTempDir("lifeos-test-sec-audit-");
    const lockDir = makeTempDir("lifeos-test-lock-");
    writeFileSync(join(lockDir, "package.json"), JSON.stringify({ name: "demo" }), "utf-8");

    const opts = {
      stateDir,
      lockfileDir: lockDir,
      backupDir: join(stateDir, "no-backups"),
      tlsHost: null,
      runAudit: async () => ({
        status: "ok" as const,
        advisories: [
          { package: "demo-pkg", severity: "moderate", title: "Sample advisory" },
        ],
      }),
    };

    // Before first audit -> not-configured
    const before = await getSecurityOverview(7, opts);
    expect(before.dependencies.status).toBe("not-configured");

    // POST /api/security/audit runs injected audit & caches result
    const auditRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/security/audit", { method: "POST" }),
      "/api/security/audit",
      opts,
    );
    expect(auditRes!.status).toBe(200);
    const auditBody = (await auditRes!.json()) as {
      status: string;
      warning: boolean;
      advisoriesCount: number;
    };
    expect(auditBody.status).toBe("ok");
    expect(auditBody.warning).toBe(true);
    expect(auditBody.advisoriesCount).toBe(1);

    // GET /api/security/signals now reads cached dependency audit
    const sigRes = await handleRequest(
      new Request("http://127.0.0.1:31337/api/security/signals?days=7"),
      "/api/security/signals",
      opts,
    );
    expect(sigRes!.status).toBe(200);
    const sigBody = (await sigRes!.json()) as {
      dependencies: { status: string; advisoriesCount: number };
      tls: { status: string };
    };
    expect(sigBody.dependencies.status).toBe("ok");
    expect(sigBody.dependencies.advisoriesCount).toBe(1);
    expect(sigBody.tls.status).toBe("not-configured");

    // Direct call also works
    const directAudit = await runDependencyAudit({
      ...opts,
      runAudit: async () => ({ status: "ok", advisories: [] }),
    });
    expect(directAudit.warning).toBe(false);

    // Read-only mode blocks POST /api/security/audit
    enableReadOnly(10, "tester");
    const blocked = await handleRequest(
      new Request("http://127.0.0.1:31337/api/security/audit", { method: "POST" }),
      "/api/security/audit",
      opts,
    );
    expect(blocked!.status).toBe(403);
  });
});
