import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_BASH_READ_RULES,
  AGENT_DENY_RULES,
  AGENT_HOOKS,
  auditToolRule,
  buildAgentInvocation,
  cleanupActiveRuns,
  buildAgentPermissions,
  checkUsageLimits,
  collectFollowUp,
  evaluateCadence,
  formatFollowUp,
  isRateLimitError,
  loadContinuousTasks,
  loadProjectRegistry,
  loadRunnerState,
  parseAwaitingApproval,
  planContinuousTasks,
  resolveAppRepo,
  resolvePaths,
  resolveTrackerTools,
  runDailyContinuation,
  spawnCollect,
} from "./ContinuousRunner.ts";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "continuous-runner-test-"));
  mkdirSync(join(root, "USER", "CONTINUOUS"), { recursive: true });
  mkdirSync(join(root, "USER", "PRINCIPAL"), { recursive: true });
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function writeTracker(slug: string, meta: Record<string, string>, body = ""): string {
  const fm = Object.entries({ id: slug, title: slug, ...meta })
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  const file = join(root, "USER", "CONTINUOUS", `${slug}.md`);
  writeFileSync(file, `---\n${fm}\n---\n\n# ${slug}\n${body}`, "utf8");
  return file;
}

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(res.stderr)}`);
  return new TextDecoder().decode(res.stdout).trim();
}

/** Stand-in for an agent that does its job: bumps last_run in its own tracker. */
function touchTracker(filePath: string, day = "2026-12-23"): void {
  const text = readFileSync(filePath, "utf8");
  writeFileSync(filePath, /^last_run:/m.test(text) ? text.replace(/^last_run:.*$/m, `last_run: ${day}`) : text.replace(/^---\n/, `---\nlast_run: ${day}\n`));
}

/** Pulse stand-in for dry runs that do not test usage: answers with no figures. */
const quietPulse = (async () =>
  new Response(JSON.stringify({ providers: [] }), { status: 200, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;

const AWAITING_TABLE = [
  "## Awaiting approval",
  "",
  "| Uke | App | Gren | Viktigste funn | Status |",
  "|---|---|---|---|---|",
  "| 2026-W51 | app-alpha | `feature/pending` (`abc1234`) | Fixes CI (`runs-on: x`) \\| keeps tests | Waiting |",
  "| 2026-W51 | app-alpha | `feature/merged` | Already merged | Waiting |",
  "| 2026-W52 | app-alpha | `feature/deleted` (`def5678`) | Branch removed on origin | Waiting |",
  "| 2026-W52 | app-missing | `feature/x` | No repo for this app | Waiting |",
  "| 2026-W52 | app-alpha | `feature/squashed` | Squash-merged, branch kept | Waiting |",
  "",
  "## Next Iteration Handoff",
  "",
  "- Nothing",
].join("\n");

describe("cadence", () => {
  test("daily runs every day, also when the field is missing", () => {
    expect(evaluateCadence("daily", "2026-12-23", "2026-12-23").due).toBe(true);
    expect(evaluateCadence("", null, "2026-12-23")).toMatchObject({ cadence: "daily", due: true, warning: null });
  });

  test("weekly runs when last_run is missing or at least 7 days old", () => {
    expect(evaluateCadence("weekly", null, "2026-12-23").due).toBe(true);
    expect(evaluateCadence("weekly", "2026-12-17", "2026-12-23")).toMatchObject({ due: false, nextDue: "2026-12-24" });
    expect(evaluateCadence("weekly", "2026-12-16", "2026-12-23").due).toBe(true);
    expect(evaluateCadence("weekly", "not-a-date", "2026-12-23").due).toBe(true);
  });

  test("monthly runs after one calendar month, clamping to the month end", () => {
    expect(evaluateCadence("monthly", "2026-11-24", "2026-12-23").due).toBe(false);
    expect(evaluateCadence("monthly", "2026-11-23", "2026-12-23").due).toBe(true);
    expect(evaluateCadence("monthly", "2027-01-31", "2027-02-27")).toMatchObject({ due: false, nextDue: "2027-02-28" });
    expect(evaluateCadence("monthly", "2027-01-31", "2027-02-28").due).toBe(true);
    expect(evaluateCadence("monthly", null, "2026-12-23").due).toBe(true);
  });

  test("unknown cadence warns and behaves as daily", () => {
    const d = evaluateCadence("fortnightly", "2026-12-22", "2026-12-23");
    expect(d.due).toBe(true);
    expect(d.cadence).toBe("daily");
    expect(d.warning).toContain("fortnightly");
  });
});

describe("plan", () => {
  test("skips paused and not-due trackers, never gives an executor-owned tracker an agent", () => {
    writeTracker("alpha", { status: "active", cadence: "daily", last_run: "2026-12-22" });
    writeTracker("beta", { status: "paused", cadence: "daily" });
    writeTracker("gamma", { status: "active", cadence: "weekly", last_run: "2026-12-20" });
    writeTracker("delta", { status: "active", cadence: "weekly", executor: "example-executor" }, `\n${AWAITING_TABLE}\n`);
    writeTracker("epsilon", { status: "active", cadence: "every-other-day" });
    const tasks = loadContinuousTasks(resolvePaths(join(root, "USER")));
    const plans = planContinuousTasks(tasks, { today: "2026-12-23", backend: "hybrid" });
    const by = Object.fromEntries(plans.map((p) => [p.task.slug, p]));
    expect(by.alpha.action).toBe("agent");
    expect(by.alpha.route).toBe("cloud");
    expect(by.beta.action).toBe("skip-status");
    expect(by.gamma.action).toBe("skip-cadence");
    expect(by.delta.action).toBe("follow-up-only");
    expect(by.delta.followUp).toBe(true);
    expect(by.epsilon.action).toBe("agent");
    expect(by.epsilon.warnings[0]).toContain("every-other-day");
  });

  test("execute runs one cloud agent per due tracker and none for executor or skipped trackers", async () => {
    writeTracker("alpha", { status: "active", cadence: "daily", last_run: "2026-12-22" });
    writeTracker("beta", { status: "active", cadence: "daily", last_run: "2026-12-21" });
    writeTracker("gamma", { status: "active", cadence: "monthly", last_run: "2026-12-01" });
    const ownedFile = writeTracker("delta", { status: "active", executor: "example-executor" }, `\n${AWAITING_TABLE}\n`);
    const ownedBefore = readFileSync(ownedFile, "utf8");
    const calls: Array<{ slug: string; prompt: string }> = [];
    const res = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      execute: true,
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      projectRoots: [],
      fetchRemotes: false,
      cloudRunner: async (prompt, tasks) => {
        calls.push({ slug: tasks[0].slug, prompt });
        touchTracker(tasks[0].filePath);
        return `done ${tasks[0].slug}`;
      },
    });
    expect(calls.map((c) => c.slug)).toEqual(["beta", "alpha"]);
    expect(res.problems).toEqual([]);
    expect(calls[0].prompt).toContain("beta.md");
    expect(calls[0].prompt).toContain("is the only file you can write");
    expect(calls[0].prompt).not.toContain("alpha.md");
    expect(res.cloudTaskSlugs).toEqual(["beta", "alpha"]);
    expect(res.agentResults.every((r) => r.status === "ok")).toBe(true);
    expect(readFileSync(ownedFile, "utf8")).toBe(ownedBefore);
    const digest = readFileSync(res.digestPath, "utf8");
    expect(digest).toContain("- gamma: skipped, cadence monthly");
    expect(digest).toContain("- delta: follow-up only, owned by executor example-executor");
    expect(digest).toContain("## Awaiting Approval");
  });

  test("dry run starts no agents and writes nothing", async () => {
    writeTracker("alpha", { status: "active" });
    let calls = 0;
    const paths = resolvePaths(join(root, "USER"));
    const res = await runDailyContinuation({
      paths,
      execute: true,
      dryRun: true,
      projectRoots: [],
      fetchRemotes: false,
      cloudRunner: async () => {
        calls++;
        return "x";
      },
    });
    expect(calls).toBe(0);
    expect(res.plans[0].action).toBe("agent");
    expect(existsSync(paths.memoryDir)).toBe(false);
  });
});

describe("awaiting approval parsing", () => {
  test("reads branch, short SHA, escaped pipes and Norwegian headers", () => {
    const rows = parseAwaitingApproval(AWAITING_TABLE.split("\n").slice(2, 9).join("\n"));
    expect(rows.length).toBe(5);
    expect(rows[0]).toEqual({
      week: "2026-W51",
      app: "app-alpha",
      branch: "feature/pending",
      recordedSha: "abc1234",
      finding: "Fixes CI (`runs-on: x`) | keeps tests",
      status: "Waiting",
    });
    expect(rows[1].recordedSha).toBeNull();
  });

  test("matches columns by English header names in any order and ignores an empty table", () => {
    const rows = parseAwaitingApproval(
      ["| Branch | Status | App | Week |", "|---|---|---|---|", "| `fix/y` (`0123abc`) | Open | app-beta | 2026-W50 |"].join("\n"),
    );
    expect(rows).toEqual([
      { week: "2026-W50", app: "app-beta", branch: "fix/y", recordedSha: "0123abc", finding: "", status: "Open" },
    ]);
    expect(parseAwaitingApproval("| Uke | App | Gren | Viktigste funn | Status |\n|---|---|---|---|---|")).toEqual([]);
  });
});

describe("follow-up mode", () => {
  test("registry accepts projects-list, array and map formats; roots are a fallback", () => {
    const repoA = join(root, "repos", "app-alpha");
    const repoB = join(root, "roots", "app-beta");
    mkdirSync(join(repoA, ".git"), { recursive: true });
    mkdirSync(join(repoB, ".git"), { recursive: true });
    const listFile = join(root, "projects.json");
    writeFileSync(listFile, JSON.stringify({ projects: [{ id: "app-alpha", name: "Alpha", repo: repoA, default_branch: "trunk" }] }));
    const mapFile = join(root, "map.json");
    writeFileSync(mapFile, JSON.stringify({ "app-alpha": repoA }));
    const arrFile = join(root, "arr.json");
    writeFileSync(arrFile, JSON.stringify([{ id: "app-alpha", path: repoA }]));

    const reg = loadProjectRegistry(listFile).entries;
    expect(resolveAppRepo("app-alpha", reg, [])).toEqual({ repo: repoA, base: "trunk", source: "registry" });
    expect(resolveAppRepo("alpha", reg, [])?.repo).toBe(repoA);
    expect(resolveAppRepo("app-alpha", loadProjectRegistry(mapFile).entries, [])?.repo).toBe(repoA);
    expect(resolveAppRepo("app-alpha", loadProjectRegistry(arrFile).entries, [])?.repo).toBe(repoA);
    expect(resolveAppRepo("app-beta", reg, [join(root, "roots")])).toEqual({ repo: repoB, base: null, source: "root" });
    expect(resolveAppRepo("../app-beta", [], [join(root, "roots")])).toBeNull();
    expect(loadProjectRegistry(join(root, "missing.json")).error).toContain("not found");
  });

  test("lists unmerged branches on origin with age, reports the rest, and never edits the tracker", async () => {
    // origin (bare) with main, a pending branch, a merged branch, and a branch deleted after fetch
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    mkdirSync(seed, { recursive: true });
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "a.txt"), "a\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "-q", "origin", "main");
    git(seed, "checkout", "-q", "-b", "feature/merged");
    writeFileSync(join(seed, "m.txt"), "m\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "merged work");
    git(seed, "push", "-q", "origin", "feature/merged");
    git(seed, "checkout", "-q", "main");
    git(seed, "merge", "-q", "--ff-only", "feature/merged");
    git(seed, "push", "-q", "origin", "main");
    git(seed, "checkout", "-q", "-b", "feature/pending");
    writeFileSync(join(seed, "p.txt"), "p\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "pending work");
    git(seed, "push", "-q", "origin", "feature/pending");
    git(seed, "push", "-q", "origin", "main:feature/deleted");
    // Squash-merged: the branch's change lands on main as a separate commit, the branch stays.
    git(seed, "checkout", "-q", "main");
    git(seed, "checkout", "-q", "-b", "feature/squashed");
    writeFileSync(join(seed, "s.txt"), "s\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "squash me");
    git(seed, "push", "-q", "origin", "feature/squashed");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "s.txt"), "s\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "squashed feature");
    git(seed, "push", "-q", "origin", "main");

    const clone = join(root, "repos", "app-alpha");
    git(root, "clone", "-q", origin, clone);
    git(seed, "push", "-q", "origin", "--delete", "feature/deleted");

    const projectsFile = join(root, "projects.json");
    writeFileSync(projectsFile, JSON.stringify({ projects: [{ id: "app-alpha", repo: clone, default_branch: "main" }] }));
    const trackerFile = writeTracker("owned", { status: "active", executor: "example-executor" }, `\n${AWAITING_TABLE}\n`);
    const before = readFileSync(trackerFile, "utf8");
    const tasks = loadContinuousTasks(resolvePaths(join(root, "USER")));

    const res = await collectFollowUp(tasks, { nowMs: Date.now() + 3 * 86_400_000, projectsFile });
    expect(res.pending.map((i) => i.branch)).toEqual(["feature/pending"]);
    expect(res.pending[0].ageDays).toBe(3);
    expect(res.pending[0].note).toContain("differs from recorded abc1234");
    const state = Object.fromEntries(res.items.map((i) => [i.branch, i.state]));
    expect(state["feature/merged"]).toBe("merged");
    expect(state["feature/deleted"]).toBe("missing-on-origin");
    expect(state["feature/x"]).toBe("repo-not-found");
    expect(state["feature/squashed"]).toBe("merged");
    expect(res.items.find((i) => i.branch === "feature/squashed")?.note).toContain("squash-merged");
    expect(readFileSync(trackerFile, "utf8")).toBe(before);

    // Network or remote gone: fetch fails, cached refs are used, nothing throws.
    git(clone, "remote", "set-url", "origin", join(root, "gone.git"));
    const offline = await collectFollowUp(tasks, { nowMs: Date.now(), projectsFile });
    expect(offline.notes.some((n) => n.includes("fetch failed"))).toBe(true);
    expect(offline.pending.map((i) => i.branch)).toEqual(["feature/pending"]);
    expect(offline.pending[0].stale).toBe(true);
    expect(formatFollowUp(offline).join("\n")).toContain("`feature/deleted` not on origin (cached refs)");
  });

  test("without any repo lookup configured it says so instead of failing", async () => {
    writeTracker("owned", { status: "active", executor: "example-executor" }, `\n${AWAITING_TABLE}\n`);
    const tasks = loadContinuousTasks(resolvePaths(join(root, "USER")));
    const res = await collectFollowUp(tasks, { nowMs: Date.now(), projectRoots: [] });
    expect(res.pending).toEqual([]);
    expect(res.notes.join(" ")).toContain("LIFEOS_CONTINUOUS_PROJECTS_FILE");
  });
});

describe("agent permissions", () => {
  test("only the agent's own tracker is writable, by absolute path", () => {
    const file = writeTracker("alpha", { status: "active" });
    const perms = buildAgentPermissions(file, []);
    const editRules = perms.allowedTools.filter((t) => t.startsWith("Edit") || t.startsWith("Write"));
    expect(editRules).toEqual([`Edit(/${perms.trackerPath})`]);
    expect(editRules[0].startsWith("Edit(//")).toBe(true);
    expect(perms.allowedTools).not.toContain("Edit");
    expect(perms.allowedTools).not.toContain("Write");
    expect(perms.allowedTools).not.toContain("Bash");
    expect(perms.allowedTools.some((t) => /^Bash\(\*\)$|^Bash\(\s*\*/.test(t))).toBe(false);
  });

  test("built-in Bash rules cannot write files or change git; extras pass through unchanged", () => {
    const writeOrGit = /\b(git|rm|mv|cp|tee|touch|mkdir|sed|curl|wget|dd|ln|chmod)\b|>/;
    for (const rule of AGENT_BASH_READ_RULES) expect(rule).not.toMatch(writeOrGit);
    const extra = ["mcp__example-server__*", "Bash(example-cli *)"];
    const file = writeTracker("alpha", { status: "active" });
    const perms = buildAgentPermissions(file, extra);
    expect(perms.allowedTools.slice(-2)).toEqual(extra);
    for (const verb of ["commit", "checkout", "reset", "add", "stash", "apply", "merge", "rebase", "branch -D", "tag", "push"]) {
      expect(perms.disallowedTools).toContain(`Bash(git ${verb}*)`);
      expect(perms.disallowedTools).toContain(`Bash(git -C * ${verb}*)`);
    }
  });

  test("invocation uses restricted dontAsk mode, never acceptEdits, and isolates MCP unless asked", () => {
    const file = writeTracker("alpha", { status: "active" });
    const paths = resolvePaths(join(root, "USER"));
    const inv = buildAgentInvocation({ filePath: file, slug: "alpha" }, paths, {
      model: "example-model",
      extraAllowed: [],
      trackerTools: {},
      claudePath: "claude",
    });
    const flag = (name: string) => inv.cmd[inv.cmd.indexOf(name) + 1];
    expect(inv.cmd).toContain("--restricted");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(inv.cmd).not.toContain("acceptEdits");
    expect(inv.cmd).not.toContain("--dangerously-skip-permissions");
    expect(inv.cmd).toContain("--strict-mcp-config");
    expect(inv.mcpConfig).toBeNull();
    expect(inv.cwd).toBe(join(inv.permissions.trackerPath, ".."));
    const withMcp = buildAgentInvocation({ filePath: file, slug: "alpha" }, paths, {
      model: "example-model",
      extraAllowed: [],
      trackerTools: { alpha: ["mcp__server-a__read_items", "mcp__server-gone__x"] },
      userMcpServers: { "server-a": { type: "http", url: "https://example.org/mcp" }, "server-b": { command: "b" } },
      claudePath: "claude",
    });
    expect(withMcp.cmd).toContain("--strict-mcp-config");
    expect(withMcp.mcpConfig).toEqual({ mcpServers: { "server-a": { type: "http", url: "https://example.org/mcp" } } });
    expect(withMcp.missingMcpServers).toEqual(["server-gone"]);
  });

  test("settings re-enable only the guard, safety and logging hooks, never PermissionRequest", () => {
    const file = writeTracker("alpha", { status: "active" });
    const hooksDir = join(root, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const f of ["PreToolGuard.hook.ts", "Safety.hook.ts"]) writeFileSync(join(hooksDir, f), "");
    const inv = buildAgentInvocation({ filePath: file, slug: "alpha" }, resolvePaths(join(root, "USER")), {
      model: "example-model",
      extraAllowed: [],
      trackerTools: {},
      hooksDir,
      claudePath: "claude",
    });
    const settings = JSON.parse(inv.cmd[inv.cmd.indexOf("--settings") + 1]);
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect(Object.keys(settings.hooks).sort()).toEqual(["PostToolUse", "PreToolUse"]);
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Bash|Write|Edit");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(JSON.stringify(join(hooksDir, "PreToolGuard.hook.ts")));
    expect(settings.hooks.PostToolUse.map((h: { matcher: string }) => h.matcher)).toEqual(["WebFetch|WebSearch|mcp__.*"]);
    expect(inv.missingHooks).toEqual(["EventLogger.hook.ts"]);
    expect(inv.cmd).toContain("--restricted");
  });

  test("per-tracker rules come only from configuration, keyed by file slug", () => {
    writeTracker("support", { status: "active" });
    // A tracker the agent can write tries to grant itself tools: by frontmatter, and by claiming another slug as id.
    writeTracker("spoof", { status: "active", id: "support", allowed_tools: "Bash(*)", tools: "Bash(*)" });
    const config = resolveTrackerTools(
      JSON.stringify({ support: ["Bash(example-mail list*)", "Bash(example-mail drafts create*)"], other: "Bash(a *), Bash(b *)" }),
    );
    expect(config.error).toBeNull();
    expect(config.bySlug.other).toEqual(["Bash(a *)", "Bash(b *)"]);

    const paths = resolvePaths(join(root, "USER"));
    const tasks = loadContinuousTasks(paths);
    const bySlug = Object.fromEntries(tasks.map((t) => [t.slug, t]));
    expect(bySlug.spoof.id).toBe("support");
    const opts = { model: "example-model", extraAllowed: [], trackerTools: config.bySlug, claudePath: "claude" };
    const supportInv = buildAgentInvocation(bySlug.support, paths, opts);
    const spoofInv = buildAgentInvocation(bySlug.spoof, paths, opts);
    expect(supportInv.permissions.trackerAllowedTools).toEqual(["Bash(example-mail list*)", "Bash(example-mail drafts create*)"]);
    expect(supportInv.permissions.allowedTools).toContain("Bash(example-mail drafts create*)");
    expect(spoofInv.permissions.trackerAllowedTools).toEqual([]);
    expect(spoofInv.permissions.allowedTools.some((t) => t.includes("example-mail") || t === "Bash(*)")).toBe(false);
    // Deny rules still apply on top of tracker rules.
    expect(supportInv.permissions.disallowedTools).toEqual(spoofInv.permissions.disallowedTools);
    for (const rule of ["Bash(gws *messages send*)", "Bash(gws *drafts send*)", "Bash(gws *+send*)", "Bash(gws *--upload*)", "Bash(gws *--output*)"]) {
      expect(supportInv.permissions.disallowedTools).toContain(rule);
    }
  });

  test("invalid tracker tool config grants nothing and is reported", async () => {
    expect(resolveTrackerTools("{not json").bySlug).toEqual({});
    expect(resolveTrackerTools("{not json").error).toContain("not valid JSON");
    expect(resolveTrackerTools('["Bash(*)"]').error).toContain("JSON object");
    writeTracker("alpha", { status: "active" });
    // Every agent hook present, so the warnings below are the tool config's alone, whatever the host has installed.
    const hooksDir = join(root, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const h of AGENT_HOOKS) writeFileSync(join(hooksDir, h.file), "");
    const run = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      dryRun: true,
      projectRoots: [],
      fetchRemotes: false,
      fetchFn: quietPulse,
      hooksDir,
      trackerToolsRaw: JSON.stringify({ alpha: ["Bash(example-cli status*)"], typo: ["Bash(x *)"] }),
    });
    expect(run.plans[0].trackerTools).toEqual(["Bash(example-cli status*)"]);
    expect(run.warnings).toEqual(['LIFEOS_CONTINUOUS_TRACKER_TOOLS names unknown tracker "typo"']);
    const broken = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      dryRun: true,
      projectRoots: [],
      fetchRemotes: false,
      fetchFn: quietPulse,
      hooksDir,
      trackerToolsRaw: "{not json",
    });
    expect(broken.plans[0].trackerTools).toEqual([]);
    expect(broken.warnings[0]).toContain("not valid JSON");
  });

  test("audit flags broad extra rules and passes exact ones", () => {
    for (const rule of [
      "Bash",
      "Bash(*)",
      "Bash(*scripts/example.sh status*)",
      "Bash(example-cli *)",
      "Bash(make -C * doctor*)",
      "mcp__example-server__*",
      "mcp__example-server",
      "Bash(gws *)",
      "Bash(gws gmail *)",
      "Bash(gws drive files create*)",
      "Bash(base64*)",
      "Bash(python3 -c*)",
      "Bash(make -C /opt/example doctor*)",
      "Bash(find . -name*)",
      "Bash(cat /opt/example/README*)",
      "Bash(env*)",
    ]) {
      expect(auditToolRule(rule)).not.toBeNull();
    }
    for (const rule of [
      "Bash(/opt/example/scripts/example.sh status)",
      "Bash(make -C /opt/example doctor)",
      "Bash(example-cli ls*)",
      "Bash(example-cli show *)",
      "mcp__example-server__read_items",
      "Bash(gws gmail users messages list*)",
      "Bash(gws gmail users drafts create*)",
      "Bash(gws calendar events list*)",
      "Read",
    ]) {
      expect(auditToolRule(rule)).toBeNull();
    }
  });

  test("deny rules cover gws writes and secret files but not drafts create", () => {
    for (const rule of [
      "Bash(gws * delete*)",
      "Bash(gws * untrash*)",
      "Bash(gws * emptyTrash*)",
      "Bash(gws * batchModify*)",
      "Bash(gws * batchUpdate*)",
      "Bash(gws * settings *)",
      "Bash(gws * permissions *)",
      "Bash(gws *+watch*)",
      "Bash(gws *messages send*)",
      "Bash(gws *spaces messages create*)",
      "Bash(gws *quickAdd*)",
      "Bash(*.env*)",
      "Bash(*id_rsa*)",
      "Bash(*id_ed25519*)",
      "Bash(*.pem*)",
      "Bash(*.key*)",
      "Read(//**/.env)",
      "Read(//**/*.pem)",
      "Read(//**/id_*)",
    ]) {
      expect(AGENT_DENY_RULES).toContain(rule);
    }
    expect(AGENT_DENY_RULES).not.toContain("Bash(gws *-o *)");
    // Claude Code matches `*` against any text; check real commands against the Bash deny patterns.
    const denied = (command: string) =>
      AGENT_DENY_RULES.filter((r) => r.startsWith("Bash(")).some((r) => {
        const body = r.slice(5, -1);
        const re = new RegExp(`^${body.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "s");
        return re.test(command);
      });
    expect(denied(`gws gmail users drafts create --params '{"userId":"me"}' --json '{"message":{"raw":"dGVzdA"}}'`)).toBe(false);
    expect(denied("gws gmail users messages list --params '{\"q\":\"from:example.org\"}'")).toBe(false);
    expect(denied("gws gmail users messages send --params '{}'")).toBe(true);
    expect(denied("gws chat spaces messages create --json '{}'")).toBe(true);
    expect(denied("gws calendar events quickAdd --params '{}'")).toBe(true);
    expect(denied("cat /opt/example/app/.env")).toBe(true);
    // Accepted trade-off: the word patterns also deny searches that contain the word.
    expect(denied("gws gmail users messages list --params '{\"q\":\"account delete request\"}'")).toBe(true);
  });
});

describe("run outcomes", () => {
  test("broad rules show up as warnings in the plan and the run", async () => {
    writeTracker("alpha", { status: "active" });
    const res = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      dryRun: true,
      projectRoots: [],
      fetchRemotes: false,
      fetchFn: quietPulse,
      allowedToolsRaw: "Bash(*scripts/example.sh status*)",
      trackerToolsRaw: JSON.stringify({ alpha: ["mcp__example-server__*", "Bash(gws gmail users messages list*)"] }),
      userMcpServers: {},
    });
    expect(res.warnings.some((w) => w.includes("Bash(*scripts/example.sh status*)") && w.includes("every agent"))).toBe(true);
    expect(res.warnings.some((w) => w.includes('MCP server "example-server"'))).toBe(true);
    expect(res.plans[0].warnings).toEqual([
      "broad rule mcp__example-server__*: MCP wildcard: allows every matching tool, write tools included",
    ]);
  });

  test("an unwritable or oddly named tracker is skipped with a warning", () => {
    writeTracker("alpha", { status: "active" });
    writeFileSync(join(root, "USER", "CONTINUOUS", "bad[1].md"), "---\nid: bad\nstatus: active\n---\n");
    const protectedDir = join(root, ".claude", "USER", "CONTINUOUS");
    mkdirSync(protectedDir, { recursive: true });
    writeFileSync(join(protectedDir, "inside.md"), "---\nid: inside\nstatus: active\n---\n");
    const tasks = [
      ...loadContinuousTasks(resolvePaths(join(root, "USER"))),
      ...loadContinuousTasks(resolvePaths(join(root, ".claude", "USER"))),
    ];
    const by = Object.fromEntries(planContinuousTasks(tasks, { today: "2026-12-23", backend: "hybrid" }).map((p) => [p.task.slug, p]));
    expect(by.alpha.action).toBe("agent");
    expect(by["bad[1]"].action).toBe("skip-unsafe");
    expect(by.inside.action).toBe("skip-unsafe");
    expect(by.inside.reason).toContain(".claude");
    // Local routing writes nothing, so it is not affected.
    expect(planContinuousTasks(tasks, { today: "2026-12-23", backend: "local" }).every((p) => p.action === "agent")).toBe(true);
  });

  test("failed and no-update agents are problems; a failing local run does not stop cloud agents", async () => {
    writeTracker("alpha", { status: "active", last_run: "2026-12-20" });
    writeTracker("beta", { status: "active", last_run: "2026-12-21" });
    writeTracker("gamma", { status: "active", last_run: "2026-12-22" });
    writeTracker("local", { status: "active", privacy_tier: "local-only" });
    const paths = resolvePaths(join(root, "USER"));
    const res = await runDailyContinuation({
      paths,
      execute: true,
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      projectRoots: [],
      fetchRemotes: false,
      localRunner: async () => {
        throw new Error("local model offline");
      },
      cloudRunner: async (_prompt, tasks) => {
        const slug = tasks[0].slug;
        if (slug === "alpha") touchTracker(tasks[0].filePath);
        if (slug === "gamma") throw new Error("claude exited 1: boom");
        return "done";
      },
    });
    const status = Object.fromEntries(res.agentResults.map((r) => [r.slug, r.status]));
    expect(status).toEqual({ alpha: "ok", beta: "no-update", gamma: "failed" });
    expect(res.problems).toEqual([
      "failed: gamma",
      "did not update their tracker: beta",
      "local run failed for local: local model offline",
    ]);
    expect(res.summary).toContain("PROBLEMS:");
    const digest = readFileSync(res.digestPath, "utf8");
    expect(digest).toContain("## Problems (job exits 1)");
    expect(digest).toContain("## Local Execution Error");
  });

  test("records tracker metadata and reports status, executor and privacy changes next run", async () => {
    const file = writeTracker("alpha", { status: "active", privacy_tier: "cloud-allowed" });
    const paths = resolvePaths(join(root, "USER"));
    const base = { paths, projectRoots: [], fetchRemotes: false };
    await runDailyContinuation(base);
    writeFileSync(file, readFileSync(file, "utf8").replace("privacy_tier: cloud-allowed", "privacy_tier: local-only\nexecutor: example-executor"));
    const second = await runDailyContinuation(base);
    expect(second.metaChanges).toEqual([
      "alpha: executor (none) -> example-executor",
      "alpha: privacy_tier cloud-allowed -> local-only",
    ]);
    expect(readFileSync(second.digestPath, "utf8")).toContain("## Tracker Changes Since Last Run");
  });

  test("least recently attempted tracker goes first", async () => {
    writeTracker("alpha", { status: "active", last_run: "2026-12-01" });
    writeTracker("beta", { status: "active", last_run: "2026-12-22" });
    const paths = resolvePaths(join(root, "USER"));
    mkdirSync(paths.memoryDir, { recursive: true });
    writeFileSync(
      join(paths.memoryDir, "runs.jsonl"),
      JSON.stringify({ ts: "2026-12-22T07:00:00.000Z", agentResults: [{ slug: "alpha", status: "failed" }] }) + "\n",
    );
    const order: string[] = [];
    await runDailyContinuation({
      paths,
      execute: true,
      projectRoots: [],
      fetchRemotes: false,
      concurrency: 1,
      cloudRunner: async (_p, tasks) => {
        order.push(tasks[0].slug);
        touchTracker(tasks[0].filePath);
        return "done";
      },
    });
    expect(order).toEqual(["beta", "alpha"]);
  });

  test("a last_run in the future counts as due, with a warning", () => {
    const d = evaluateCadence("weekly", "2027-01-15", "2026-12-23");
    expect(d.due).toBe(true);
    expect(d.warning).toContain("in the future");
  });

  test("spawnCollect kills the whole process group on timeout", async () => {
    const marker = `continuous-runner-test-${process.pid}-${Date.now()}`;
    const started = Date.now();
    const res = await spawnCollect(["bash", "-c", `sleep 30 & exec -a ${marker} sleep 30`], { timeoutMs: 300, graceMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    await Bun.sleep(100);
    const left = Bun.spawnSync(["pgrep", "-f", marker]).stdout.toString().trim();
    expect(left).toBe("");
  });

  test("an agent cut off after updating its tracker is a warning, not a problem", async () => {
    writeTracker("alpha", { status: "active", last_run: "2026-12-20" });
    writeTracker("beta", { status: "active", last_run: "2026-12-21" });
    const res = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      execute: true,
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      projectRoots: [],
      fetchRemotes: false,
      cloudRunner: async (_prompt, tasks) => {
        if (tasks[0].slug === "alpha") touchTracker(tasks[0].filePath);
        throw new Error("claude timed out after 420s");
      },
    });
    const status = Object.fromEntries(res.agentResults.map((r) => [r.slug, r.status]));
    expect(status).toEqual({ alpha: "cut-off", beta: "failed" });
    expect(res.problems).toEqual(["failed: beta"]);
    expect(res.warnings.some((w) => w.startsWith("agent alpha was cut off after updating its tracker"))).toBe(true);
    const digest = readFileSync(res.digestPath, "utf8");
    expect(digest).toContain("### alpha: cut-off");
    expect(digest).toContain("agent alpha was cut off");
  });

  test("agents with gws rules are told which words the gws denies catch", async () => {
    writeTracker("alpha", { status: "active" });
    writeTracker("beta", { status: "active" });
    const prompts: Record<string, string> = {};
    await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      execute: true,
      projectRoots: [],
      fetchRemotes: false,
      trackerToolsRaw: JSON.stringify({ alpha: ["Bash(gws gmail users messages list*)"] }),
      cloudRunner: async (prompt, tasks) => {
        prompts[tasks[0].slug] = prompt;
        touchTracker(tasks[0].filePath);
        return "done";
      },
    });
    expect(prompts.alpha).toContain("**Google Workspace CLI:**");
    expect(prompts.alpha).toContain("rephrase such searches");
    expect(prompts.beta).not.toContain("**Google Workspace CLI:**");
    expect(prompts.beta).toContain("shell commands that mention them are denied");
  });

  test("a drain break after a clean exit is flagged separately from a timeout", async () => {
    const marker = `continuous-runner-drain-${process.pid}-${Date.now()}`;
    try {
      // The child moves to its own session (outside the group kill) and keeps the pipes open.
      const res = await spawnCollect(["bash", "-c", `setsid bash -c 'exec -a ${marker} sleep 30' & sleep 0.5; echo started; exit 0`], {
        timeoutMs: 10_000,
        drainMs: 300,
      });
      expect(res.code).toBe(0);
      expect(res.timedOut).toBe(false);
      expect(res.drainTimedOut).toBe(true);
    } finally {
      Bun.spawnSync(["pkill", "-f", marker]);
    }
  });

  test("cleanupActiveRuns stops running process groups", async () => {
    const started = Date.now();
    const pending = spawnCollect(["bash", "-c", "sleep 30 & sleep 30"], { timeoutMs: 60_000 });
    await Bun.sleep(150);
    expect(cleanupActiveRuns("SIGKILL").groups).toBeGreaterThanOrEqual(1);
    const res = await pending;
    expect(res.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("leftovers that ignore SIGTERM after a clean exit get SIGKILL shortly after", async () => {
    const marker = `continuous-runner-linger-${process.pid}-${Date.now()}`;
    const alive = () => Bun.spawnSync(["pgrep", "-f", `^${marker}`]).stdout.toString().trim() !== "";
    try {
      const res = await spawnCollect(
        ["bash", "-c", `(trap "" TERM; exec -a ${marker} sleep 30) >/dev/null 2>&1 & sleep 0.3; exit 0`],
        { timeoutMs: 10_000, lingerMs: 400 },
      );
      expect(res.code).toBe(0);
      expect(res.timedOut).toBe(false);
      expect(alive()).toBe(true);
      await Bun.sleep(900);
      expect(alive()).toBe(false);
    } finally {
      Bun.spawnSync(["pkill", "-9", "-f", `^${marker}`]);
    }
  });

  test("the signal cleanup also reaches groups whose leader already exited", async () => {
    const marker = `continuous-runner-linger2-${process.pid}-${Date.now()}`;
    const alive = () => Bun.spawnSync(["pgrep", "-f", `^${marker}`]).stdout.toString().trim() !== "";
    try {
      await spawnCollect(["bash", "-c", `(trap "" TERM; exec -a ${marker} sleep 30) >/dev/null 2>&1 & sleep 0.3; exit 0`], {
        timeoutMs: 10_000,
        lingerMs: 60_000,
      });
      expect(alive()).toBe(true);
      expect(cleanupActiveRuns("SIGKILL").groups).toBeGreaterThanOrEqual(1);
      await Bun.sleep(200);
      expect(alive()).toBe(false);
    } finally {
      Bun.spawnSync(["pkill", "-9", "-f", `^${marker}`]);
    }
  });

  test("agents are told to use the Grep tool for code searches that mention .env", async () => {
    writeTracker("alpha", { status: "active" });
    let prompt = "";
    await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      execute: true,
      projectRoots: [],
      fetchRemotes: false,
      cloudRunner: async (p, tasks) => {
        prompt = p;
        touchTracker(tasks[0].filePath);
        return "done";
      },
    });
    expect(prompt).toContain("use the Grep tool instead of shell `grep` or `rg`");
  });

  test("the runner kills leftovers on its way out, also when it fails", async () => {
    // A separate bun process, because the bug only shows when the process exits before the unref'd timer.
    for (const mode of ["ok", "throw"]) {
      const marker = `continuous-runner-exit-${mode}-${process.pid}-${Date.now()}`;
      const script = join(root, `exit-${mode}.ts`);
      writeFileSync(
        script,
        `import { spawnCollect, withFinalCleanup } from ${JSON.stringify(join(import.meta.dir, "ContinuousRunner.ts"))};
await withFinalCleanup(async () => {
  await spawnCollect(["bash", "-c", ${JSON.stringify(`(trap "" TERM; exec -a ${marker} sleep 30) >/dev/null 2>&1 & sleep 0.3; exit 0`)}], { timeoutMs: 10_000 });
  if (${JSON.stringify(mode)} === "throw") throw new Error("boom");
}).catch(() => process.exit(1));
`,
      );
      try {
        const run = Bun.spawnSync([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
        expect(run.exitCode).toBe(mode === "ok" ? 0 : 1);
        await Bun.sleep(200);
        expect(Bun.spawnSync(["pgrep", "-f", `^${marker}`]).stdout.toString().trim()).toBe("");
      } finally {
        Bun.spawnSync(["pkill", "-9", "-f", `^${marker}`]);
      }
    }
  });
});

/** Pulse /api/usage/limits answer as an older Pulse gave it on 2026-12-23: cached at 06:21:52Z. */
function limitsPayload(updatedAt: string | null, fiveHourPct = 96) {
  return {
    ts: "2026-12-23T08:01:00.000Z",
    providers: [
      {
        id: "claude",
        name: "Claude",
        plan: null,
        updatedAt,
        windows: [
          { label: "5t", pct: fiveHourPct, resetsAt: "2026-12-23T08:00:00+00:00" },
          { label: "7d", pct: 48, resetsAt: "2026-12-27T12:00:00+00:00" },
        ],
      },
    ],
  };
}

function pulseAnswering(payload: unknown, urls: string[] = []): typeof fetch {
  return (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("usage check", () => {
  const AFTER_RESET = Date.parse("2026-12-23T08:01:00Z");

  test("a window past its reset does not pause, and Pulse is asked for fresh data", async () => {
    const urls: string[] = [];
    const check = await checkUsageLimits({
      nowMs: AFTER_RESET,
      pulseBase: "http://pulse.test/",
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T08:00:40Z"), urls),
    });
    expect(urls).toEqual(["http://pulse.test/api/usage/limits?refresh=1"]);
    expect(check.allowed).toBe(true);
    expect(check.maxPct).toBe(48);
    expect(check.label).toBe("Claude 7d");
    expect(check.unknown).toBeNull();
    expect(check.ignored).toEqual(["Claude 5t: 96% is from before the reset at 2026-12-23T08:00:00+00:00"]);
  });

  test("data older than the age limit is not trusted, also before the reset", async () => {
    const afterReset = await checkUsageLimits({ nowMs: AFTER_RESET, fetchFn: pulseAnswering(limitsPayload("2026-12-23T06:21:52Z")) });
    expect(afterReset.allowed).toBe(true);
    expect(afterReset.maxPct).toBeNull();
    expect(afterReset.unknown).toBe("Pulse has no current usage figures");
    expect(afterReset.ignored).toEqual(["Claude: data from 2026-12-23T06:21:52Z is 99 min old (limit 15 min)"]);

    // The 07:00Z run saw the same 96% with the reset still ahead; 38 minutes old is too old as well.
    const beforeReset = await checkUsageLimits({
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T06:21:52Z")),
    });
    expect(beforeReset.allowed).toBe(true);
    expect(beforeReset.ignored?.[0]).toContain("38 min old");

    const undated = await checkUsageLimits({ nowMs: AFTER_RESET, fetchFn: pulseAnswering(limitsPayload(null)) });
    expect(undated.allowed).toBe(true);
    expect(undated.ignored).toEqual(["Claude: no update time, figures not trusted"]);
  });

  test("current figures over the threshold still pause until the reset", async () => {
    const check = await checkUsageLimits({
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T06:59:30Z")),
    });
    expect(check.allowed).toBe(false);
    expect(check.resetsAt).toBe("2026-12-23T08:00:00+00:00");
    expect(check.reason).toBe("Usage 96% >= 90% threshold (Claude 5t)");
  });

  test("an unreachable Pulse and stale data are handled alike: unknown, agents allowed", async () => {
    const down = await checkUsageLimits({
      nowMs: AFTER_RESET,
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(down).toMatchObject({ allowed: true, maxPct: null, unknown: "Pulse did not answer (ECONNREFUSED)" });
    const httpError = await checkUsageLimits({
      nowMs: AFTER_RESET,
      fetchFn: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
    });
    expect(httpError).toMatchObject({ allowed: true, unknown: "Pulse answered HTTP 503 on /api/usage/limits" });
  });

  test("a run on stale data starts the agents and says in the digest that usage is unknown", async () => {
    writeTracker("alpha", { status: "active", cadence: "daily", last_run: "2026-12-22" });
    const paths = resolvePaths(join(root, "USER"));
    let calls = 0;
    const res = await runDailyContinuation({
      paths,
      execute: true,
      nowMs: AFTER_RESET,
      projectRoots: [],
      fetchRemotes: false,
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T06:21:52Z")),
      cloudRunner: async (_prompt, tasks) => {
        calls++;
        touchTracker(tasks[0].filePath);
        return "done";
      },
    });
    expect(calls).toBe(1);
    expect(res.rateLimitPaused).toBe(false);
    expect(res.summary).toContain("usage unknown");
    expect(loadRunnerState(paths)?.rateLimitPausedUntil ?? null).toBeNull();
    const digest = readFileSync(res.digestPath, "utf8");
    expect(digest).toContain("usage_known: false");
    expect(digest).toContain("## Usage");
    expect(digest).toContain("- **Usage unknown:** Pulse has no current usage figures. Cloud agents run anyway");
    expect(digest).toContain("- Ignored: Claude: data from 2026-12-23T06:21:52Z is 99 min old (limit 15 min).");
  });

  test("a dry run shows whether the agents would pause, and writes nothing", async () => {
    writeTracker("alpha", { status: "active" });
    const paths = resolvePaths(join(root, "USER"));
    let calls = 0;
    const cloudRunner = async () => {
      calls++;
      return "x";
    };
    const base = { paths, execute: true, dryRun: true, projectRoots: [], fetchRemotes: false, cloudRunner };

    const expired = await runDailyContinuation({
      ...base,
      nowMs: AFTER_RESET,
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T08:00:40Z")),
    });
    expect(expired.rateLimitPaused).toBe(false);
    expect(expired.usage?.maxPct).toBe(48);
    expect(expired.usage?.ignored?.[0]).toContain("before the reset");

    const high = await runDailyContinuation({
      ...base,
      nowMs: Date.parse("2026-12-23T07:00:00Z"),
      fetchFn: pulseAnswering(limitsPayload("2026-12-23T06:59:30Z")),
    });
    expect(high.rateLimitPaused).toBe(true);
    expect(high.rateLimitPausedUntil).toBe("2026-12-23T08:00:00+00:00");
    expect(high.summary).toContain("would pause until 2026-12-23T08:00:00+00:00");

    expect(calls).toBe(0);
    expect(existsSync(paths.memoryDir)).toBe(false);
  });
});

describe("usage check, newer Pulse and CLI limits", () => {
  const AFTER_RESET = Date.parse("2026-12-23T08:01:00Z");

  test("expired windows and a failed Pulse refresh are listed under Ignored", async () => {
    const check = await checkUsageLimits({
      nowMs: AFTER_RESET,
      fetchFn: pulseAnswering({
        providers: [
          {
            id: "claude",
            name: "Claude",
            updatedAt: "2026-12-23T08:00:40Z",
            stale: false,
            refreshError: { at: "2026-12-23T08:00:55Z", status: 401, reason: "usage endpoint answered with an error" },
            windows: [
              { label: "5t", pct: null, resetsAt: "2026-12-23T08:00:00+00:00", expired: true },
              { label: "7d", pct: 48, resetsAt: "2026-12-27T12:00:00+00:00", expired: false },
            ],
          },
        ],
      }),
    });
    expect(check.allowed).toBe(true);
    expect(check.maxPct).toBe(48);
    expect(check.ignored).toEqual([
      "Claude: Pulse refresh failed at 2026-12-23T08:00:55Z (HTTP 401, usage endpoint answered with an error)",
      "Claude 5t: window reset at 2026-12-23T08:00:00+00:00, no figure since",
    ]);
  });

  test("subscription limit messages from the Claude CLI count as rate limits", () => {
    for (const msg of [
      "claude exited 1: You've hit your session limit · resets 1pm (Europe/Oslo)",
      "claude exited 1: You\u2019ve reached your weekly limit · resets Dec 27, 1pm",
      "claude exited 1: Claude AI usage limit reached|1797000000",
      "claude exited 1: 5-hour limit reached ∙ resets 1pm",
      "claude exited 1: You're out of usage credits",
      "claude exited 1: API Error: 429 rate_limit_error",
    ]) {
      expect(isRateLimitError(new Error(msg))).toBe(true);
    }
    for (const msg of ["claude exited 1: Error: Reached max turns (40)", "watch limit reached", "claude exited 1: spawn failed"]) {
      expect(isRateLimitError(new Error(msg))).toBe(false);
    }
  });

  test("a CLI limit message stops further launches and records a pause", async () => {
    writeTracker("alpha", { status: "active", cadence: "daily", last_run: "2026-12-20" });
    writeTracker("beta", { status: "active", cadence: "daily", last_run: "2026-12-21" });
    const paths = resolvePaths(join(root, "USER"));
    const started: string[] = [];
    const res = await runDailyContinuation({
      paths,
      execute: true,
      nowMs: AFTER_RESET,
      concurrency: 1,
      projectRoots: [],
      fetchRemotes: false,
      fetchFn: quietPulse,
      cloudRunner: async (_prompt, tasks) => {
        started.push(tasks[0].slug);
        throw new Error("claude exited 1: You've hit your session limit · resets 1pm (Europe/Oslo)");
      },
    });
    expect(started).toEqual(["alpha"]);
    expect(res.agentResults.map((r) => r.status)).toEqual(["rate-limited", "skipped"]);
    expect(res.rateLimitPaused).toBe(true);
    expect(loadRunnerState(paths)?.pauseReason).toContain("session limit");
  });

  test("a dry run under bun test never asks the live Pulse without a stub", async () => {
    writeTracker("alpha", { status: "active" });
    const res = await runDailyContinuation({
      paths: resolvePaths(join(root, "USER")),
      dryRun: true,
      projectRoots: [],
      fetchRemotes: false,
    });
    expect(res.plans[0].action).toBe("agent");
    expect(res.usage).toBeNull();
    expect(res.rateLimitPaused).toBe(false);
  });
});
