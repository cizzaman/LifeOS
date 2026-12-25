import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRepo } from "./PublicRepoGuard.ts";
import { scanDirectoryFallback, shannonEntropy } from "./SecretScan.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "lifeos-repo-guard-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("PublicRepoGuard", () => {
  test("passes cleanly on safe generic repo files", () => {
    const root = makeTmp();
    mkdirSync(join(root, "Observability", "src", "components"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# Generic LifeOS Project\n\nClean public docs.\n", "utf8");
    writeFileSync(
      join(root, "Observability", "src", "components", "Card.tsx"),
      `export function Card({ title }: { title: string }) {\n  return <div className="text-[14px] font-medium break-words min-w-0">{title}</div>;\n}\n`,
      "utf8",
    );

    const report = scanRepo(root, { privateConfigPath: null, useGit: false });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.filesScanned).toBe(2);
  });

  test("detects synthetic secret prefixes and PEM headers without exposing raw values", () => {
    const root = makeTmp();
    const synthAnthropic = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const synthOpenAi = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
    const synthGh = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const synthAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const synthSlack = ["xoxb", "1234567890", "abcdefghijkl"].join("-");
    const synthPem = ["-----", "BEGIN RSA PRIVATE KEY", "-----"].join("");

    writeFileSync(
      join(root, "leaks.txt"),
      [synthAnthropic, synthOpenAi, synthGh, synthAws, synthSlack, synthPem].join("\n"),
      "utf8",
    );

    const report = scanRepo(root, { privateConfigPath: null, useGit: false });
    expect(report.ok).toBe(false);
    const rules = report.findings.map((f) => f.rule).sort();
    expect(rules).toEqual([
      "anthropic-key",
      "aws-access-key",
      "github-pat",
      "openai-project-key",
      "pem-private-key",
      "slack-token",
    ]);
    // Findings must never echo raw secret values.
    const serialized = JSON.stringify(report.findings);
    expect(serialized).not.toContain(synthAnthropic);
    expect(serialized).not.toContain(synthAws);
  });

  test("enforces optional local private blocklist and respects allowPaths", () => {
    const root = makeTmp();
    const cfgPath = join(root, "repo-guard.json");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "allowed"), { recursive: true });

    writeFileSync(
      cfgPath,
      JSON.stringify({
        forbiddenPatterns: ["secret-internal-host", "private\\.example\\.internal"],
        allowPaths: ["allowed/", "repo-guard.json"],
      }),
      "utf8",
    );
    writeFileSync(join(root, "src", "config.ts"), 'export const HOST = "secret-internal-host";\n', "utf8");
    writeFileSync(join(root, "allowed", "notes.txt"), "secret-internal-host allowed here\n", "utf8");

    const report = scanRepo(root, { privateConfigPath: cfgPath, useGit: false });
    expect(report.ok).toBe(false);
    expect(report.privatePatternsLoaded).toBe(2);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].file).toBe("src/config.ts");
    expect(report.findings[0].category).toBe("private-pattern");
  });

  test("detects AI attribution lines", () => {
    const root = makeTmp();
    const attr1 = ["Co-Authored-By", " Claude <noreply@example.org>"].join(":");
    const attr2 = ["Generated", "with", "Claude Code"].join(" ");
    writeFileSync(join(root, "template.md"), `${attr1}\n${attr2}\n`, "utf8");

    const report = scanRepo(root, { privateConfigPath: null, useGit: false });
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.rule).sort()).toEqual([
      "co-authored-claude",
      "generated-with-claude",
    ]);
  });

  test("flags design violations in Observability/src/ while exempting globals.css, tests, and JS truncate()", () => {
    const root = makeTmp();
    const obsSrc = join(root, "Observability", "src");
    mkdirSync(join(obsSrc, "app"), { recursive: true });
    mkdirSync(join(obsSrc, "lib"), { recursive: true });
    mkdirSync(join(obsSrc, "components"), { recursive: true });

    // Exempt: globals.css overrides + @font-face ranges
    writeFileSync(
      join(obsSrc, "app", "globals.css"),
      "@font-face { font-weight: 100 900; }\n.font-bold { font-weight: 500 !important; }\n.truncate { overflow: visible; }\n",
      "utf8",
    );
    // Exempt: JS helper function named truncate()
    writeFileSync(
      join(obsSrc, "lib", "utils.ts"),
      "export function truncate(str: string, len: number) { return str.slice(0, len); }\n",
      "utf8",
    );
    // Exempt: test file
    writeFileSync(
      join(obsSrc, "components", "Card.test.tsx"),
      'const cls = "truncate font-bold";\n',
      "utf8",
    );
    // Violations in product code
    writeFileSync(
      join(obsSrc, "components", "Bad.tsx"),
      [
        'export function Bad() {',
        '  return <div className="text-sm truncate font-semibold" style={{ textOverflow: "ellipsis" }}>x</div>;',
        '}',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(obsSrc, "components", "bad.css"),
      ".title { font-weight: 700; text-overflow: ellipsis; }\n",
      "utf8",
    );

    const report = scanRepo(root, { privateConfigPath: null, useGit: false });
    expect(report.ok).toBe(false);
    const badFiles = new Set(report.findings.map((f) => f.file));
    expect(badFiles.has("Observability/src/app/globals.css")).toBe(false);
    expect(badFiles.has("Observability/src/lib/utils.ts")).toBe(false);
    expect(badFiles.has("Observability/src/components/Card.test.tsx")).toBe(false);
    expect(badFiles.has("Observability/src/components/Bad.tsx")).toBe(true);
    expect(badFiles.has("Observability/src/components/bad.css")).toBe(true);

    const rules = new Set(report.findings.map((f) => f.rule));
    expect(rules.has("no-truncate")).toBe(true);
    expect(rules.has("no-ellipsis")).toBe(true);
    expect(rules.has("no-heavy-font-weight")).toBe(true);
  });

  test("scans git-tracked files when invoked in a git repo and CLI exits 1 on findings", () => {
    const root = makeTmp();
    Bun.spawnSync(["git", "init", "-q"], { cwd: root });
    const trackedKey = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
    writeFileSync(join(root, "tracked.txt"), `token=${trackedKey}\n`, "utf8");
    writeFileSync(join(root, "untracked.txt"), `token=${trackedKey}\n`, "utf8");
    Bun.spawnSync(["git", "add", "tracked.txt"], { cwd: root });

    const report = scanRepo(root, { privateConfigPath: null });
    expect(report.mode).toBe("git");
    expect(report.filesScanned).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].file).toBe("tracked.txt");

    const cli = Bun.spawnSync(
      ["bun", join(import.meta.dir, "PublicRepoGuard.ts"), "--root", root, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(cli.exitCode).toBe(1);
    const parsed = JSON.parse(new TextDecoder().decode(cli.stdout));
    expect(parsed.ok).toBe(false);
    expect(parsed.findings).toHaveLength(1);
  });
});

describe("SecretScan builtin fallback", () => {
  test("computes Shannon entropy and detects both known patterns and high-entropy assignments", () => {
    expect(shannonEntropy("aaaaaaaaaa")).toBe(0);
    expect(shannonEntropy("aB3dE6gH9jK2mN5pQ8rS1tU4vW7")).toBeGreaterThan(4.0);

    const root = makeTmp();
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, ".next"), { recursive: true });

    // Ignored directories should not be scanned
    const ignoredKey = ["sk", "ant", "api03", "zzzzzzzzzzzzzzzzzzzzzzzz"].join("-");
    writeFileSync(join(root, "node_modules", "pkg", "ignored.js"), ignoredKey, "utf8");
    writeFileSync(join(root, ".next", "ignored.js"), ignoredKey, "utf8");
    // Binary file (NUL byte) should be skipped
    writeFileSync(join(root, "blob.dat"), Buffer.from([0x00, 0x01, 0x02, ...Buffer.from(ignoredKey)]));

    // Clean source file
    writeFileSync(join(root, "clean.ts"), 'export const api_key = "placeholder_example_value";\n', "utf8");
    const cleanRes = scanDirectoryFallback(root);
    expect(cleanRes.findingsCount).toBe(0);

    // Add real-shaped synthetic secret + high-entropy assignment
    const synthSecret = ["xQ9mK2pL", "7vR4nW8zB", "3cF6hJ1yT5"].join("");
    const synthToken = ["gho", "AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");
    writeFileSync(
      join(root, "secrets.env"),
      [`OAUTH=${synthToken}`, `client_secret = "${synthSecret}"`].join("\n"),
      "utf8",
    );

    const dirtyRes = scanDirectoryFallback(root);
    expect(dirtyRes.findingsCount).toBe(2);
    expect(dirtyRes.findings.map((f) => f.detector).sort()).toEqual(["GitHubOAuth", "HighEntropySecret"]);
    expect(JSON.stringify(dirtyRes.findings)).not.toContain(synthSecret);
    expect(JSON.stringify(dirtyRes.findings)).not.toContain(synthToken);
  });

  test("CLI supports --json and exits 0 on clean dir and 1 on findings without trufflehog", () => {
    const cleanDir = makeTmp();
    writeFileSync(join(cleanDir, "ok.ts"), "export const x = 42;\n", "utf8");

    const okProc = Bun.spawnSync(
      ["bun", join(import.meta.dir, "SecretScan.ts"), cleanDir, "--json"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, LIFEOS_SECRETSCAN_FORCE_FALLBACK: "1" },
      },
    );
    expect(okProc.exitCode).toBe(0);
    const okJson = JSON.parse(new TextDecoder().decode(okProc.stdout));
    expect(okJson.scanner).toBe("builtin-fallback");
    expect(okJson.findingsCount).toBe(0);

    const leak = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz"].join("-");
    writeFileSync(join(cleanDir, "bad.ts"), `const k = "${leak}";\n`, "utf8");

    const failProc = Bun.spawnSync(
      ["bun", join(import.meta.dir, "SecretScan.ts"), cleanDir, "--json"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, LIFEOS_SECRETSCAN_FORCE_FALLBACK: "1" },
      },
    );
    expect(failProc.exitCode).toBe(1);
    const failJson = JSON.parse(new TextDecoder().decode(failProc.stdout));
    expect(failJson.findingsCount).toBe(1);
    expect(failJson.findings[0].detector).toBe("OpenAIProjectKey");
  });
});
