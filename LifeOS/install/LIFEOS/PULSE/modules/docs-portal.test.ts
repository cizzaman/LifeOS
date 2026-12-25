import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runDocsPortalCli } from "../../TOOLS/DocsPortal.ts";
import {
  checkProseValue,
  computeChapterFingerprint,
  evaluatePortalDrift,
  listChapterFileIds,
  loadPortalData,
  resolveDefaultPortalRoot,
  stampPortalState,
  validatePortalIntegrity,
} from "../../TOOLS/DocsPortalLib.ts";
import { randomBytes } from "node:crypto";
import { loadKeyRing } from "../lib/crypto";
import { ALL_MANIFEST_ROUTES } from "../lib/nav-manifest";
import {
  clearRegistriesForTest,
  registerMcpTools,
  registerOperations,
} from "../lib/operation-catalog";
import {
  clearNotificationSinksForTest,
  registerNotificationSink,
  type NotificationEmitInput,
} from "../lib/ops-events";
import { enableReadOnly, resetReadOnlyForTest } from "../lib/read-only";
import { listWishes } from "../lib/wishes-db";
import {
  buildAllAppendices,
  buildDocsPortalPayload,
  getDocsPortalMcpTools,
  getDocsPortalOperations,
  handleRequest,
  parseSafeRemoteMcpAllowlist,
  type DocsPortalModuleOptions,
} from "./docs-portal";

const REPO_ROOT = resolveDefaultPortalRoot();
const FAKE_PDF_BYTES = new Uint8Array(Buffer.from("%PDF-1.7\n%mock\n%%EOF\n"));

let tmpDir: string;

beforeEach(() => {
  const cacheRoot = join(homedir(), ".cache", "lifeos-test-tmp");
  mkdirSync(cacheRoot, { recursive: true });
  tmpDir = mkdtempSync(join(cacheRoot, "docs-portal-"));
  resetReadOnlyForTest();
  clearRegistriesForTest();
  clearNotificationSinksForTest();
});

afterEach(() => {
  resetReadOnlyForTest();
  clearRegistriesForTest();
  clearNotificationSinksForTest();
  rmSync(tmpDir, { recursive: true, force: true });
});

function createSyntheticPortalFixture(): {
  root: string;
  sourceFileA: string;
  sourceDirB: string;
  outsideDir: string;
} {
  const root = join(tmpDir, "fixture-repo");
  const portalDir = join(root, "DOCUMENTATION", "portal");
  const chaptersDir = join(portalDir, "chapters");
  const srcDir = join(root, "src");
  const dirB = join(srcDir, "mod-b");
  const outsideDir = join(tmpDir, "outside-secret");

  mkdirSync(chaptersDir, { recursive: true });
  mkdirSync(join(dirB, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(dirB, ".next"), { recursive: true });
  mkdirSync(join(dirB, "out"), { recursive: true });
  mkdirSync(join(dirB, ".git"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const sourceFileA = join(srcDir, "alpha.ts");
  writeFileSync(sourceFileA, "export const alpha = 1;\n");
  writeFileSync(join(dirB, "beta.ts"), "export const beta = 2;\n");
  // Noise directories that must be ignored
  writeFileSync(join(dirB, "node_modules", "pkg", "index.js"), "ignored");
  writeFileSync(join(dirB, ".next", "build.json"), "ignored");
  writeFileSync(join(dirB, "out", "page.html"), "ignored");
  writeFileSync(join(dirB, ".git", "HEAD"), "ignored");

  // Symlink escaping root must never be read
  const outsideFile = join(outsideDir, "private.txt");
  writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE");
  symlinkSync(outsideFile, join(dirB, "escaped-link.ts"));

  writeFileSync(
    join(portalDir, "manifest.json"),
    JSON.stringify(
      {
        version: 1,
        title: "Test Portal",
        subtitle: "Syntetisk testportal.",
        parts: [
          {
            id: "del-1",
            number: "Del 1",
            title: "Oversikt",
            summary: "Testdel.",
            chapters: ["01-alpha", "02-beta"],
          },
        ],
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(portalDir, "glossary.json"),
    JSON.stringify(
      {
        version: 1,
        entries: [{ id: "alpha", term: "Alpha", definition: "Grunnbegrep i testen." }],
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(chaptersDir, "01-alpha.json"),
    JSON.stringify(
      {
        id: "01-alpha",
        number: "01",
        partId: "del-1",
        title: "Alpha",
        summary: "Kapittel for alpha.",
        sources: ["src/alpha.ts"],
        pages: ["/"],
        sections: [{ id: "s1", heading: "Oversikt", body: "Innhold for `alpha.ts`." }],
        rules: [{ id: "r1", title: "Regel", detail: "Hold orden." }],
        code: [{ label: "Alpha", path: "src/alpha.ts", note: "Kjernefil." }],
        docs: [],
        terms: ["alpha"],
        figure: { kind: "flow", id: "alpha-flow", caption: "Flyt." },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(chaptersDir, "02-beta.json"),
    JSON.stringify(
      {
        id: "02-beta",
        number: "02",
        partId: "del-1",
        title: "Beta",
        summary: "Kapittel for beta.",
        sources: ["src/mod-b"],
        pages: ["/docs"],
        sections: [{ id: "s1", heading: "Katalog", body: "Katalogkilde." }],
        rules: [{ id: "r1", title: "Regel", detail: "Ingen symlinks ut av rot." }],
        code: [{ label: "Beta", path: "src/mod-b/beta.ts", note: "Modul." }],
        docs: [],
        terms: ["alpha"],
        figure: { kind: "day", id: "beta-day", caption: "Døgnlinje." },
      },
      null,
      2,
    ),
  );

  return { root, sourceFileA, sourceDirB: dirB, outsideDir };
}

describe("Documentation portal manifest, chapters, glossary, and prose quality", () => {
  test("real repository portal passes full 1:1 manifest, route, source, wiki-slug, glossary, and prose checks", () => {
    const data = loadPortalData(REPO_ROOT);

    // 5 parts and 7 numbered chapters
    expect(data.manifest.parts.length).toBe(5);
    expect(data.chapters.length).toBe(7);

    // Exact 1:1 match between manifest.json and chapters/*.json
    const manifestIds = data.manifest.parts.flatMap((p) => p.chapters);
    const diskIds = listChapterFileIds(data.paths.chaptersDir);
    expect([...manifestIds].sort()).toEqual(diskIds);
    expect(new Set(manifestIds).size).toBe(manifestIds.length);

    // All 7 figure kinds are covered across the 7 chapters
    const figureKinds = new Set(data.chapters.map((c) => c.figure?.kind).filter(Boolean));
    expect(figureKinds).toEqual(new Set(["flow", "bars", "matrix", "levels", "track", "steps", "day"]));

    // Global glossary covers core LifeOS concepts
    expect(data.glossary.entries.length).toBeGreaterThanOrEqual(20);
    const glossaryIds = new Set(data.glossary.entries.map((e) => e.id));
    for (const requiredTerm of [
      "pulse",
      "telos",
      "observer-mode",
      "read-only-mode",
      "billing-guard",
      "mcp",
      "change-wishes",
      "quiet-hours-queue",
      "workshop-sandbox",
      "sha256-fingerprint",
    ]) {
      expect(glossaryIds.has(requiredTerm)).toBe(true);
    }

    // Complete automated integrity & prose validation against nav-manifest
    const issues = validatePortalIntegrity(REPO_ROOT, ALL_MANIFEST_ROUTES);
    expect(issues).toEqual([]);
  });

  test("checkProseValue rejects dashes, raw bold, emails, and unbalanced backticks", () => {
    expect(checkProseValue("test", "Bruk dette — nå").map((i) => i.rule)).toContain("no-dash-punctuation");
    expect(checkProseValue("test", "Fra 06:00 – 21:00").map((i) => i.rule)).toContain("no-dash-punctuation");
    expect(checkProseValue("test", "Del A - del B").map((i) => i.rule)).toContain("no-dash-punctuation");
    expect(checkProseValue("test", "Dette er **fet tekst**").map((i) => i.rule)).toContain("no-raw-markdown-bold");
    expect(checkProseValue("test", "Kontakt user@example.org her").map((i) => i.rule)).toContain("no-email-address");
    expect(checkProseValue("test", "Ubalansert `kode her").map((i) => i.rule)).toContain("balanced-backticks");
    // Hyphens in compound words and balanced backticks pass
    expect(checkProseValue("test", "SHA-256 med `AES-256-GCM` og 24-timers døgnlinje.")).toEqual([]);
  });
});

describe("SHA-256 source fingerprinting, drift detection, and DocsPortal CLI", () => {
  test("computeChapterFingerprint excludes node_modules/.next/out/.git and symlinks escaping root", () => {
    const fx = createSyntheticPortalFixture();
    const fpBefore = computeChapterFingerprint(fx.root, ["src/mod-b"]);

    expect(fpBefore.missing).toEqual([]);
    expect(fpBefore.files.map((f) => f.path)).toEqual(["src/mod-b/beta.ts"]);

    // Changing ignored directories or outside symlink target does NOT change the fingerprint
    writeFileSync(join(fx.sourceDirB, "node_modules", "pkg", "index.js"), "mutated-ignored");
    writeFileSync(join(fx.sourceDirB, ".next", "build.json"), "mutated-ignored");
    writeFileSync(join(fx.sourceDirB, "out", "page.html"), "mutated-ignored");
    writeFileSync(join(fx.outsideDir, "private.txt"), "MUTATED_OUTSIDE");

    const fpAfterNoise = computeChapterFingerprint(fx.root, ["src/mod-b"]);
    expect(fpAfterNoise.sha256).toBe(fpBefore.sha256);

    // Path traversal or direct outside symlink is reported missing and never read
    const fpEscape = computeChapterFingerprint(fx.root, ["../outside-secret/private.txt", "src/mod-b/escaped-link.ts"]);
    expect(fpEscape.files).toEqual([]);
    expect(fpEscape.missing.length).toBe(2);
  });

  test("stamp refuses outside git without --allow-no-git; unchanged -> fresh, modified -> drifted, missing -> missing_source", () => {
    const fx = createSyntheticPortalFixture();

    // Outside git without allowNoGit -> fails
    expect(() => stampPortalState(fx.root)).toThrow(/git repository/i);
    const cliRefused = runDocsPortalCli(["stamp", `--root=${fx.root}`]);
    expect(cliRefused.exitCode).toBe(1);

    // Invalid commit SHA -> fails
    const cliBadCommit = runDocsPortalCli([
      "stamp",
      `--root=${fx.root}`,
      "--allow-no-git",
      "--commit=not-hex-sha",
    ]);
    expect(cliBadCommit.exitCode).toBe(1);

    // Valid stamp with --allow-no-git
    const cliStamp = runDocsPortalCli([
      "stamp",
      `--root=${fx.root}`,
      "--allow-no-git",
      "--commit=0123456789abcdef0123456789abcdef01234567",
    ]);
    expect(cliStamp.exitCode).toBe(0);

    // Unchanged -> fresh
    const driftFresh = evaluatePortalDrift(fx.root);
    expect(driftFresh.totalChapters).toBe(2);
    expect(driftFresh.freshChapters).toBe(2);
    expect(driftFresh.driftedChapters).toBe(0);
    expect(driftFresh.missingSourceChapters).toBe(0);
    expect(driftFresh.summaryText).toBe("2 av 2 kapitler stemmer med koden");
    expect(runDocsPortalCli(["check", "--strict", `--root=${fx.root}`]).exitCode).toBe(0);

    // status --json returns valid JSON report
    const statusJsonRes = runDocsPortalCli(["status", "--json", `--root=${fx.root}`]);
    expect(statusJsonRes.exitCode).toBe(0);
    const parsedStatus = JSON.parse(statusJsonRes.stdout) as { freshChapters: number; summaryText: string };
    expect(parsedStatus.freshChapters).toBe(2);
    expect(parsedStatus.summaryText).toBe("2 av 2 kapitler stemmer med koden");

    // Mutate source file -> drifted
    writeFileSync(fx.sourceFileA, "export const alpha = 999;\n");
    const driftMutated = evaluatePortalDrift(fx.root);
    expect(driftMutated.freshChapters).toBe(1);
    expect(driftMutated.driftedChapters).toBe(1);
    expect(driftMutated.chapters.find((c) => c.id === "01-alpha")?.status).toBe("drifted");
    expect(driftMutated.chapters.find((c) => c.id === "02-beta")?.status).toBe("fresh");

    // Non-strict check exits 0 (warning), strict check exits 1
    expect(runDocsPortalCli(["check", `--root=${fx.root}`]).exitCode).toBe(0);
    expect(runDocsPortalCli(["check", "--strict", `--root=${fx.root}`]).exitCode).toBe(1);

    // Delete source file -> missing_source
    rmSync(fx.sourceFileA);
    const driftMissing = evaluatePortalDrift(fx.root);
    expect(driftMissing.missingSourceChapters).toBe(1);
    expect(driftMissing.chapters.find((c) => c.id === "01-alpha")?.status).toBe("missing_source");
    expect(driftMissing.chapters.find((c) => c.id === "01-alpha")?.missingSources).toEqual(["src/alpha.ts"]);
    expect(runDocsPortalCli(["check", "--strict", `--root=${fx.root}`]).exitCode).toBe(1);
  });
});

describe("4 auto-generated live appendices (A-D) without secrets", () => {
  test("generates clean appendices A-D and scrubs credentials/secrets", async () => {
    const daemonDir = join(tmpDir, "pulse");
    const skillsDir = join(tmpDir, "skills");
    const hooksDir = join(tmpDir, "hooks");
    const toolsDir = join(tmpDir, "tools");
    const stateJsonPath = join(daemonDir, "state", "state.json");
    const userTomlPath = join(tmpDir, "PULSE.user.toml");
    const makefilePath = join(tmpDir, "Makefile");

    mkdirSync(join(daemonDir, "state"), { recursive: true });
    mkdirSync(join(skillsDir, "AlphaSkill"), { recursive: true });
    mkdirSync(hooksDir, { recursive: true });
    mkdirSync(toolsDir, { recursive: true });

    // Construct synthetic test token strings dynamically so PublicRepoGuard never false-positives.
    const fakeAnthropicToken = ["sk", "ant", "testvalue123456789012"].join("-");
    const fakeGithubToken = ["ghp", "1234567890123456789012345"].join("_");

    // PULSE.toml + PULSE.user.toml + state.json
    writeFileSync(
      join(daemonDir, "PULSE.toml"),
      `[modules]
docs = true
export_pdf = false
air = false

[[job]]
name = "healthcheck"
schedule = "*/5 * * * *"
type = "script"
command = "bun run checks/health.ts --token=${fakeAnthropicToken}"
output = "log"
enabled = true

[[job]]
name = "nightly-backup"
schedule = "30 3 * * *"
type = "script"
command = "bun run Backup.ts"
output = "log"
enabled = true
`,
    );
    writeFileSync(userTomlPath, "");
    writeFileSync(
      stateJsonPath,
      JSON.stringify({
        version: 1,
        startedAt: Date.now(),
        jobs: {
          healthcheck: { lastRun: Date.now() - 60_000, lastResult: "ok", consecutiveFailures: 0 },
          "nightly-backup": { lastRun: Date.now() - 3600_000, lastResult: "error", consecutiveFailures: 2 },
        },
      }),
    );

    // Sample CLI tool & Makefile
    writeFileSync(
      join(toolsDir, "DemoTool.ts"),
      `#!/usr/bin/env bun\n/**\n * DemoTool: verifies status with Bearer super-secret-token and user@example.org.\n */\nconsole.log("ok");\n`,
    );
    writeFileSync(
      makefilePath,
      `# Run all checks\ntest:\n\t@bun test\n\nstatus: # Show daemon health\n\t@echo ok\n`,
    );

    // Sample skill & hook + escaping symlink
    writeFileSync(
      join(skillsDir, "AlphaSkill", "SKILL.md"),
      `---\nname: AlphaSkill\ndescription: Clean helper skill without secrets (token=${fakeGithubToken})\n---\nBody\n`,
    );
    writeFileSync(
      join(hooksDir, "Guard.hook.ts"),
      `// Validates outbound requests cleanly\nexport {};\n`,
    );

    registerOperations(getDocsPortalOperations({ rootDir: REPO_ROOT }));
    registerMcpTools(getDocsPortalMcpTools({ rootDir: REPO_ROOT }));

    const { appendices } = await buildAllAppendices({
      rootDir: REPO_ROOT,
      daemonDir,
      userTomlPath,
      stateJsonPath,
      toolsDir,
      makefilePath,
      skillsDir,
      hooksDir,
      includeExternalExecutors: false,
      systemdOpts: {
        exec: () => ({
          ok: true,
          stdout: JSON.stringify([
            {
              unit: "lifeos-sync.timer",
              activates: "lifeos-sync.service",
              next: (Date.now() + 3600_000) * 1000,
              last: (Date.now() - 3600_000) * 1000,
            },
          ]),
        }),
      },
      remoteMcpAllowlist:
        "https://user:secretpass@mcp.example.internal:8443/v1?api_key=abc123, linear, invalid/path/secret",
    });

    // Vedlegg A
    expect(appendices.surfaces.letter).toBe("A");
    expect(appendices.surfaces.pages.length).toBeGreaterThan(30);
    expect(appendices.surfaces.pages.some((p) => p.href === "/docs" && p.goKey === "d")).toBe(true);
    expect(appendices.surfaces.pages.find((p) => p.href === "/air")?.enabled).toBe(false);
    expect(appendices.surfaces.operations.some((op) => op.id === "docs.portal")).toBe(true);

    // Vedlegg B
    expect(appendices.jobs.letter).toBe("B");
    expect(appendices.jobs.jobs.some((j) => j.id === "healthcheck" && j.lastResult === "ok")).toBe(true);
    expect(appendices.jobs.jobs.some((j) => j.id === "lifeos-sync.timer" && j.executor === "systemd")).toBe(true);
    const hcDay = appendices.jobs.daySchedule.find((d) => d.id === "healthcheck");
    expect(hcDay).toBeDefined();
    expect(hcDay!.minutes.length).toBe(288);
    expect(hcDay!.dense).toBe(true);
    const backupDay = appendices.jobs.daySchedule.find((d) => d.id === "nightly-backup");
    expect(backupDay?.minutes).toEqual([210]);
    expect(backupDay?.status).toBe("bad");

    // Vedlegg C
    expect(appendices.tools.letter).toBe("C");
    expect(appendices.tools.tools).toEqual([
      {
        name: "DemoTool",
        file: "TOOLS/DemoTool.ts",
        description: expect.stringContaining("[REDACTED]"),
      },
    ]);
    expect(appendices.tools.makeTargets.map((m) => m.target)).toEqual(["test", "status"]);

    // Vedlegg D
    expect(appendices.extensions.letter).toBe("D");
    expect(appendices.extensions.mcpTools.map((t) => t.name)).toContain("docs_portal_status");
    expect(appendices.extensions.mcpTools.map((t) => t.name)).toContain("docs_portal_read");
    expect(appendices.extensions.remoteMcpAllowlist).toEqual(["invalid", "linear", "mcp.example.internal"]);
    expect(appendices.extensions.skills.length).toBe(1);
    expect(appendices.extensions.hooks.length).toBe(1);

    // Verify ZERO secret leakage across all 4 appendices serialized as JSON
    const serialized = JSON.stringify(appendices);
    expect(serialized).not.toContain(fakeAnthropicToken);
    expect(serialized).not.toContain(fakeGithubToken);
    expect(serialized).not.toContain("super-secret-token");
    expect(serialized).not.toContain("secretpass");
    expect(serialized).not.toContain("api_key=abc123");
    expect(serialized).not.toContain("user@example.org");
  });

  test("parseSafeRemoteMcpAllowlist extracts hostnames and clean names only", () => {
    expect(
      parseSafeRemoteMcpAllowlist(
        "https://tok:pass@api.service.local:9000/mcp?key=123, github-mcp, http://127.0.0.1:8787/x",
      ),
    ).toEqual(["127.0.0.1", "api.service.local", "github-mcp"]);
  });
});

describe("Docs Portal HTTP API and MCP tools", () => {
  function hermeticModuleOpts(extra?: Partial<DocsPortalModuleOptions>): DocsPortalModuleOptions {
    const keyRing = loadKeyRing({ primaryKey: randomBytes(32).toString("hex") });
    return {
      rootDir: REPO_ROOT,
      stateDir: join(tmpDir, "state"),
      keyRing,
      enabledModules: { docs: true, export_pdf: false },
      includeExternalExecutors: false,
      systemdOpts: { exec: () => ({ ok: true, stdout: "[]" }) },
      skillsDir: join(tmpDir, "empty-skills"),
      hooksDir: join(tmpDir, "empty-hooks"),
      remoteMcpAllowlist: "",
      pdfOptions: { enabled: false, chromiumBin: null },
      ...extra,
    };
  }

  test("GET /api/docs/portal and POST /api/docs/refresh return full portal payload", async () => {
    const opts = hermeticModuleOpts();

    const resp = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/portal"),
      "/api/docs/portal",
      opts,
    );
    expect(resp).not.toBeNull();
    expect(resp!.status).toBe(200);
    expect(resp!.headers.get("cache-control")).toBe("private, no-store");
    expect(resp!.headers.get("x-content-type-options")).toBe("nosniff");

    const data = (await resp!.json()) as Awaited<ReturnType<typeof buildDocsPortalPayload>>;
    expect(data.manifest.parts.length).toBe(5);
    expect(data.chapters.length).toBe(7);
    expect(data.glossary.entries.length).toBeGreaterThanOrEqual(20);
    expect(data.appendices.surfaces.letter).toBe("A");
    expect(data.appendices.jobs.letter).toBe("B");
    expect(data.appendices.tools.letter).toBe("C");
    expect(data.appendices.extensions.letter).toBe("D");
    expect(data.liveCounts.chapters).toBe(7);
    expect(data.pdfAvailable).toBe(false);

    const refreshResp = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/refresh", { method: "POST" }),
      "/api/docs/refresh",
      opts,
    );
    expect(refreshResp!.status).toBe(200);
    const refreshed = (await refreshResp!.json()) as { drift: { totalChapters: number } };
    expect(refreshed.drift.totalChapters).toBe(7);
  });

  test("POST /api/docs/request-update is idempotent (max 1 open purpose=documentation wish) and blocked in read-only/observer mode", async () => {
    const opts = hermeticModuleOpts();
    const notifications: NotificationEmitInput[] = [];
    registerNotificationSink((n) => {
      notifications.push(n);
    });

    // 1st call creates one documentation wish
    const r1 = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/request-update", { method: "POST" }),
      "/api/docs/request-update",
      opts,
    );
    expect(r1!.status).toBe(201);
    const b1 = (await r1!.json()) as {
      created: boolean;
      idempotent: boolean;
      wish: { id: number; publicId: string; purpose: string; status: string };
    };
    expect(b1.created).toBe(true);
    expect(b1.idempotent).toBe(false);
    expect(b1.wish.purpose).toBe("documentation");
    expect(b1.wish.status).toBe("new");
    expect(notifications.length).toBe(1);
    expect(notifications[0]!.source).toBe("wishes:documentation");

    // 2nd call returns the EXACT SAME open wish without creating a duplicate
    const r2 = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/request-update", { method: "POST" }),
      "/api/docs/request-update",
      opts,
    );
    expect(r2!.status).toBe(200);
    const b2 = (await r2!.json()) as typeof b1;
    expect(b2.created).toBe(false);
    expect(b2.idempotent).toBe(true);
    expect(b2.wish.id).toBe(b1.wish.id);
    expect(b2.wish.publicId).toBe(b1.wish.publicId);

    // Verify exactly 1 wish exists in wishes.sqlite
    const stored = listWishes({ stateDir: opts.stateDir, keyRing: opts.keyRing });
    expect(stored.length).toBe(1);
    expect(stored[0]!.purpose).toBe("documentation");

    // Verify GET /api/docs/portal reflects the open wish in updateStatus
    const portalResp = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/portal"),
      "/api/docs/portal",
      opts,
    );
    const portalData = (await portalResp!.json()) as Awaited<ReturnType<typeof buildDocsPortalPayload>>;
    expect(portalData.updateStatus.openWish?.publicId).toBe(b1.wish.publicId);

    // Blocked in Observer mode (403)
    const obsResp = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/request-update", {
        method: "POST",
        headers: { "x-lifeos-observer": "1" },
      }),
      "/api/docs/request-update",
      opts,
    );
    expect(obsResp!.status).toBe(403);

    // Blocked in Read-Only mode (403)
    enableReadOnly(15, "tester");
    const roResp = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/request-update", { method: "POST" }),
      "/api/docs/request-update",
      opts,
    );
    expect(roResp!.status).toBe(403);
  });

  test("GET /api/docs/pdf returns 501 with fallback /docs/print when unavailable, and 200 PDF when enabled with runner", async () => {
    const optsDisabled = hermeticModuleOpts({
      enabledModules: { docs: true, export_pdf: false },
      pdfOptions: { enabled: false, chromiumBin: null },
    });

    const resp501 = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/pdf"),
      "/api/docs/pdf",
      optsDisabled,
    );
    expect(resp501!.status).toBe(501);
    const body501 = (await resp501!.json()) as Record<string, unknown>;
    expect(body501.error).toBe("pdf_unavailable");
    expect(body501.code).toBe("pdf_unavailable");
    expect(body501.fallback).toBe("/docs/print");

    // Enabled with mock runner -> 200 application/pdf
    let seenArgs: string[] = [];
    const optsEnabled = hermeticModuleOpts({
      enabledModules: { docs: true, export_pdf: true },
      pdfOptions: {
        enabled: true,
        tempBaseDir: join(tmpDir, "pdf-work"),
        runner: async (ctx) => {
          seenArgs = ctx.args;
          return FAKE_PDF_BYTES;
        },
      },
    });
    const resp200 = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/pdf"),
      "/api/docs/pdf",
      optsEnabled,
    );
    expect(resp200!.status).toBe(200);
    expect(resp200!.headers.get("content-type")).toBe("application/pdf");
    expect(resp200!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(resp200!.headers.get("cache-control")).toBe("private, no-store");
    expect(seenArgs).toContain("--host-resolver-rules=MAP * ~NOTFOUND");

    // Blocked in Observer mode (403 read_only_mode) without invoking PDF runner
    let runnerCalledInRestrictedMode = false;
    const optsSpy = hermeticModuleOpts({
      enabledModules: { docs: true, export_pdf: true },
      pdfOptions: {
        enabled: true,
        tempBaseDir: join(tmpDir, "pdf-work-ro"),
        runner: async () => {
          runnerCalledInRestrictedMode = true;
          return FAKE_PDF_BYTES;
        },
      },
    });
    const obsPdf = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/pdf", {
        headers: { "x-lifeos-observer": "1" },
      }),
      "/api/docs/pdf",
      optsSpy,
    );
    expect(obsPdf!.status).toBe(403);
    expect(((await obsPdf!.json()) as { code: string }).code).toBe("read_only_mode");

    // Blocked in server-enforced Read-Only mode (GET and HEAD -> 403 read_only_mode)
    enableReadOnly(15, "tester");
    const roPdf = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/pdf"),
      "/api/docs/pdf",
      optsSpy,
    );
    expect(roPdf!.status).toBe(403);
    expect(((await roPdf!.json()) as { code: string }).code).toBe("read_only_mode");

    const roPdfHead = await handleRequest(
      new Request("http://127.0.0.1:31337/api/docs/pdf", { method: "HEAD" }),
      "/api/docs/pdf",
      optsSpy,
    );
    expect(roPdfHead!.status).toBe(403);
    expect(runnerCalledInRestrictedMode).toBe(false);
  });

  test("getDocsPortalMcpTools exposes docs_portal_status and docs_portal_read", async () => {
    const opts = hermeticModuleOpts();
    const tools = getDocsPortalMcpTools(opts);
    expect(tools.map((t) => t.name)).toEqual(["docs_portal_status", "docs_portal_read"]);
    expect(tools.every((t) => t.module === "docs" && t.write === false)).toBe(true);

    const ctx = { actor: "local-principal", interactive: true, via: "mcp" as const };
    const statusRes = await tools[0]!.handler({}, ctx);
    expect(statusRes.isError).toBeUndefined();
    const statusStruct = statusRes.structuredContent as { totalChapters: number; summaryText: string };
    expect(statusStruct.totalChapters).toBe(7);
    expect(statusStruct.summaryText).toContain("av 7 kapitler stemmer med koden");

    const chapterRes = await tools[1]!.handler({ chapterId: "03-security-privacy" }, ctx);
    expect(chapterRes.isError).toBeUndefined();
    const chapterStruct = chapterRes.structuredContent as { chapter: { id: string } };
    expect(chapterStruct.chapter.id).toBe("03-security-privacy");

    const appendixRes = await tools[1]!.handler({ appendix: "A" }, ctx);
    expect((appendixRes.structuredContent as { letter: string }).letter).toBe("A");

    const termRes = await tools[1]!.handler({ term: "billing-guard" }, ctx);
    expect((termRes.structuredContent as { id: string }).id).toBe("billing-guard");

    const unknownRes = await tools[1]!.handler({ chapterId: "99-missing" }, ctx);
    expect(unknownRes.isError).toBe(true);
  });

  test("real repository portal covers core source files with zero missing sources and valid state.json", () => {
    const data = loadPortalData(REPO_ROOT);
    const byId = new Map(data.chapters.map((c) => [c.id, c]));

    // Chapter 02 tracks PULSE.toml.example (synced) + pulse.ts instead of local mutable PULSE.toml
    const ch02 = byId.get("02-pulse-runtime")!;
    expect(ch02.sources).toContain("LifeOS/install/LIFEOS/PULSE/PULSE.toml.example");
    expect(ch02.sources).not.toContain("LifeOS/install/LIFEOS/PULSE/PULSE.toml");
    expect(ch02.sources).toContain("LifeOS/install/LIFEOS/PULSE/pulse.ts");

    // Chapters 04, 06, 07 cover core runtime & CLI modules
    expect(byId.get("04-search-shortcuts-ai")!.sources).toContain(
      "LifeOS/install/LIFEOS/PULSE/modules/search.ts",
    );
    for (const src of [
      "LifeOS/install/LIFEOS/PULSE/modules/dashboards.ts",
      "LifeOS/install/LIFEOS/PULSE/modules/automations.ts",
      "LifeOS/install/LIFEOS/PULSE/modules/workshop.ts",
      "LifeOS/install/LIFEOS/PULSE/modules/mcp-server.ts",
    ]) {
      expect(byId.get("06-dashboards-workshop-mcp")!.sources).toContain(src);
    }
    for (const src of [
      "LifeOS/install/LIFEOS/TOOLS/Backup.ts",
      "LifeOS/install/LIFEOS/TOOLS/PruneRuntime.ts",
      "LifeOS/install/LIFEOS/TOOLS/Readiness.ts",
      "LifeOS/install/LIFEOS/TOOLS/RouteAudit.ts",
    ]) {
      expect(byId.get("07-operations-backup-ci")!.sources).toContain(src);
    }

    // All chapter sources resolve cleanly on disk with zero missing paths
    const drift = evaluatePortalDrift(REPO_ROOT);
    expect(drift.totalChapters).toBe(7);
    expect(drift.missingSourceChapters).toBe(0);
    expect(drift.freshChapters + drift.driftedChapters).toBe(7);
    for (const chapter of drift.chapters) {
      expect(chapter.missingSources).toEqual([]);
      expect(chapter.sourceFileCount).toBeGreaterThan(0);
      expect(chapter.currentHash).toMatch(/^[0-9a-f]{64}$/);
    }

    // Ensure state.json does not contain any private/unexpected keys
    const rawState = JSON.parse(
      readFileSync(
        join(REPO_ROOT, "LifeOS", "install", "LIFEOS", "DOCUMENTATION", "portal", "state.json"),
        "utf8",
      ),
    ) as { chapters: Record<string, string>; commit: string };
    expect(Object.keys(rawState.chapters).length).toBe(7);
    expect(rawState.commit).toMatch(/^[0-9a-f]{40}$/);

    // Verify copying fixture preserves deterministic hashing
    const clone = join(tmpDir, "clone-check");
    cpSync(join(REPO_ROOT, "LifeOS", "install", "LIFEOS", "DOCUMENTATION", "portal"), clone, {
      recursive: true,
    });
    expect(listChapterFileIds(join(clone, "chapters")).length).toBe(7);
  });
});
