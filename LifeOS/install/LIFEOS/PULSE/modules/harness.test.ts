import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertBackendAllowed,
  assertLocalEndpointSafe,
  buildContinuationPrompt,
  checkUsageLimits,
  loadContinuousTasks,
  loadRunnerState,
  parseAnswerCodes,
  recordAnswers,
  redactSecretsForCloud,
  resolvePaths,
  runDailyContinuation,
} from "../../TOOLS/ContinuousRunner.ts";
import {
  loadHarnessMemory,
  loadHarnessOverview,
  loadHarnessTaskDetail,
  probeCapabilityPlanes,
} from "./harness.ts";

let tempRoot = "";

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "lifeos-harness-test-"));
  mkdirSync(join(tempRoot, "CONTINUOUS"), { recursive: true });
  mkdirSync(join(tempRoot, "PRINCIPAL"), { recursive: true });
  mkdirSync(join(tempRoot, "HARNESS"), { recursive: true });
  mkdirSync(join(tempRoot, "CONFIG"), { recursive: true });

  writeFileSync(
    join(tempRoot, "CONTINUOUS", "increase-revenue.md"),
    `---
id: increase-revenue
title: Increase Revenue
goal: Grow recurring SaaS revenue
status: active
cadence: daily
priority: high
iteration: 2
last_run: 2026-12-16
repos: [repo-alpha, example.org]
---

# Increase Revenue

## Process

1. Benchmark top competitors first.
2. Audit live signup funnel.

## Active Tasks

- [x] Map competitors
- [ ] Draft pricing tiers
- [ ] Audit checkout funnel

## Experiments & Hypothesis Log

| Date | Hypothesis | Action | Result | Decision |
|------|-----------|--------|--------|----------|
| 2026-12-15 | Annual toggle lifts LTV | Added draft | Pending | Keep |

## Open Questions (Numbered — Reply 1a, 2b...)

1. Which pricing model comes first?
   - \`a\` (Recommended): Freemium + Pro tier
   - \`b\`: Paid-only with 14d trial
2. Should we keep dropship paused?
   - \`a\` (Recommended): Yes, stay focused
   - \`b\`: Re-enable it

## Next Iteration Handoff

- Finish Stripe checklist
`,
    "utf8",
  );

  writeFileSync(
    join(tempRoot, "PRINCIPAL", "DECISIONS_MEMORY.md"),
    `# Decisions Memory

## Decision Log

| Date | Domain | Topic | Decision | Rationale / Source |
|------|--------|-------|----------|--------------------|
| 2026-12-15 | Ops | CI | Self-hosted only | Cost |

## Standing Preferences (Do Not Re-Ask)

- Keep replies concise.
`,
    "utf8",
  );

  writeFileSync(
    join(tempRoot, "HARNESS", "CAPABILITIES.md"),
    "# Capabilities\n\nAll planes documented.\n",
    "utf8",
  );

  writeFileSync(
    join(tempRoot, "CONFIG", "PULSE.user.toml"),
    `[[job]]\nname = "continuous-tasks-daily"\nschedule = "0 8 * * *"\ncommand = "bun run ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run --execute"\nenabled = true\n`,
    "utf8",
  );
});

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe("ContinuousRunner & Harness module", () => {
  test("parses continuous trackers, counts tasks/experiments/questions, and builds continuation prompt", () => {
    const paths = resolvePaths(tempRoot);
    const tasks = loadContinuousTasks(paths);
    expect(tasks.length).toBe(1);
    const t = tasks[0];
    expect(t.slug).toBe("increase-revenue");
    expect(t.tasksDone).toBe(1);
    expect(t.tasksOpen).toBe(2);
    expect(t.experimentsCount).toBe(1);
    expect(t.openQuestions.length).toBe(2);
    expect(t.openQuestions[0].options[0].recommended).toBe(true);
    expect(t.nextHandoff).toEqual(["Finish Stripe checklist"]);

    const prompt = buildContinuationPrompt(tasks, paths);
    expect(prompt).toContain("Increase Revenue");
    expect(prompt).toContain("DECISIONS_MEMORY.md");
    expect(prompt).toContain("1a, 2c");
  });

  test("records quick numbered answers (1a, 2b) into DECISIONS_MEMORY.md and resolves tracker questions", () => {
    const paths = resolvePaths(tempRoot);
    expect(parseAnswerCodes("1a, 2b")).toEqual([
      { number: 1, letter: "a" },
      { number: 2, letter: "b" },
    ]);

    const res = recordAnswers("increase-revenue", "1a, 2b", paths);
    expect(res.recorded.length).toBe(2);
    expect(res.recorded[0].choice).toBe("Freemium + Pro tier");
    expect(res.recorded[1].choice).toBe("Re-enable it");

    const mem = readFileSync(paths.decisionsMemoryFile, "utf8");
    expect(mem).toContain("(1a) Freemium + Pro tier");
    expect(mem).toContain("(2b) Re-enable it");

    const reloaded = loadContinuousTasks(paths)[0];
    expect(reloaded.openQuestions.every((q) => q.resolved)).toBe(true);
    expect(reloaded.body).toContain("1. Benchmark top competitors first.");
    expect(reloaded.body).toContain("2. Audit live signup funnel.");
  });

  test("runs daily continuation brief and writes digest + runs.jsonl", async () => {
    const paths = resolvePaths(tempRoot);
    const run = await runDailyContinuation({ paths });
    expect(run.activeCount).toBe(1);
    expect(run.unresolvedQuestions).toBe(2);
    expect(run.executed).toBe(false);
    expect(readFileSync(run.digestPath, "utf8")).toContain("Increase Revenue");

    const ov = loadHarnessOverview(paths, tempRoot);
    expect(ov.totals.activeTasks).toBe(1);
    expect(ov.totals.openQuestions).toBe(2);
    expect(ov.totals.decisionsRecorded).toBe(1);
    expect(ov.dailyJob.configured).toBe(true);
    expect(ov.dailyJob.schedule).toBe("0 8 * * *");
    expect(ov.dailyJob.mode).toBe("execute");
    expect(ov.dailyJob.lastRun?.activeCount).toBe(1);
  });

  test("rejects traversal slugs and loads task detail & memory", () => {
    const paths = resolvePaths(tempRoot);
    expect(loadHarnessTaskDetail("../PRINCIPAL/DECISIONS_MEMORY", paths)).toBeNull();
    const detail = loadHarnessTaskDetail("increase-revenue", paths);
    expect(detail?.title).toBe("Increase Revenue");
    expect(detail?.content).toContain("Draft pricing tiers");

    const mem = loadHarnessMemory(paths);
    expect(mem.decisions.exists).toBe(true);
    expect(mem.capabilities.exists).toBe(true);
  });

  test("enforces fail-closed local-only security routing and rejects non-loopback local LLM URLs", async () => {
    const paths = resolvePaths(tempRoot);
    writeFileSync(
      join(tempRoot, "CONTINUOUS", "security-and-privacy.md"),
      `---
id: security-and-privacy
title: Security & Local Privacy Guard
goal: Audit homelab security strictly locally
status: active
cadence: daily
priority: high
privacy_tier: local-only
iteration: 1
last_run: 2026-12-16
repos: [tool-a, host-a]
---

# Security & Local Privacy Guard

## Active Tasks

- [ ] Check open listening ports
`,
      "utf8",
    );

    const tasks = loadContinuousTasks(paths);
    const sec = tasks.find((t) => t.slug === "security-and-privacy");
    const rev = tasks.find((t) => t.slug === "increase-revenue");
    expect(sec?.privacyTier).toBe("local-only");
    expect(rev?.privacyTier).toBe("cloud-allowed");

    // Fail-closed: cloud backend must refuse local-only tasks.
    expect(() => assertBackendAllowed(tasks, "cloud")).toThrow(/fail-closed/i);

    // Local LLM URL guard must refuse external endpoints.
    expect(() => assertLocalEndpointSafe("https://api.anthropic.com")).toThrow(/loopback/i);
    expect(() => assertLocalEndpointSafe("http://127.0.0.1:11434")).not.toThrow();

    // Hybrid execution routes local-only strictly to localRunner and cloud-allowed to cloudRunner with zero bleed.
    const localPrompts: string[] = [];
    const cloudPrompts: string[] = [];
    const hybridRes = await runDailyContinuation({
      paths,
      execute: true,
      backend: "hybrid",
      localRunner: async (prompt) => {
        localPrompts.push(prompt);
        return "LOCAL_SECURITY_AUDIT_DONE";
      },
      cloudRunner: async (prompt) => {
        cloudPrompts.push(prompt);
        return "CLOUD_REVENUE_DONE";
      },
    });
    expect(hybridRes.localTaskSlugs).toEqual(["security-and-privacy"]);
    expect(hybridRes.cloudTaskSlugs).toEqual(["increase-revenue"]);
    expect(localPrompts.length).toBe(1);
    expect(cloudPrompts.length).toBe(1);
    expect(cloudPrompts[0]).not.toContain("security-and-privacy");
    expect(cloudPrompts[0]).not.toContain("Check open listening ports");

    // Secret redaction strips tokens/keys before any cloud prompt.
    const synthJwt = ["eyJhbGci", "OiJIUzI1NiJ9", ".abcdef123456"].join("");
    const synthKey = ["sk", "ant", "api03", "1234567890abcdef123456"].join("-"); // gitleaks:allow (syntetisk nøkkel)
    const sanitized = redactSecretsForCloud(`token: Bearer ${synthJwt} and key=${synthKey}`);
    expect(sanitized).not.toContain("eyJhbGci");
    expect(sanitized).not.toContain(synthKey);
    expect(sanitized).toContain("[REDACTED");

    // --backend local routes ALL tasks locally with zero cloud calls.
    let cloudCalls = 0;
    const allLocalRes = await runDailyContinuation({
      paths,
      execute: true,
      backend: "local",
      localRunner: async () => "ALL_LOCAL_DONE",
      cloudRunner: async () => {
        cloudCalls++;
        return "SHOULD_NOT_RUN";
      },
    });
    expect(cloudCalls).toBe(0);
    expect(allLocalRes.localTaskSlugs.sort()).toEqual(["increase-revenue", "security-and-privacy"]);
    expect(allLocalRes.cloudTaskSlugs).toEqual([]);
  });

  test("probes capability planes using env vars and harness.json config without private defaults", () => {
    const tokenPath = join(tempRoot, "forge.token");
    const modelPath = join(tempRoot, "local.gguf");
    const cfgPath = join(tempRoot, "harness.json");
    writeFileSync(tokenPath, "dummy-token\n", "utf8");
    writeFileSync(modelPath, "dummy-model\n", "utf8");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        opsTools: ["git", "sh"],
        localLlmUrl: "http://127.0.0.1:11434",
        localLlmModelPath: modelPath,
        localLlmModelName: "generic-local-model",
      }),
      "utf8",
    );

    const prevToken = process.env.LIFEOS_FORGEJO_TOKEN_PATH;
    const prevCfg = process.env.LIFEOS_HARNESS_CONFIG;
    try {
      process.env.LIFEOS_FORGEJO_TOKEN_PATH = tokenPath;
      process.env.LIFEOS_HARNESS_CONFIG = cfgPath;

      const planes = probeCapabilityPlanes(tempRoot);
      const mcpPlane = planes.find((p) => p.id === "mcp-apis");
      const forgeCheck = mcpPlane?.checks.find((c) => c.id === "forgejo-api");
      expect(forgeCheck?.status).toBe("ready");

      const dataPlane = planes.find((p) => p.id === "files-data-logs");
      const opsCheck = dataPlane?.checks.find((c) => c.id === "fleet-tools");
      expect(opsCheck?.status).toBe("ready");
      expect(opsCheck?.detail).toContain("git");

      const localPlane = planes.find((p) => p.id === "local-sovereign-ai");
      const llmCheck = localPlane?.checks.find((c) => c.id === "local-llm");
      expect(llmCheck?.detail).toContain("generic-local-model");
    } finally {
      if (prevToken === undefined) delete process.env.LIFEOS_FORGEJO_TOKEN_PATH;
      else process.env.LIFEOS_FORGEJO_TOKEN_PATH = prevToken;
      if (prevCfg === undefined) delete process.env.LIFEOS_HARNESS_CONFIG;
      else process.env.LIFEOS_HARNESS_CONFIG = prevCfg;
    }
  });

  test("pauses cloud execution on high usage or HTTP 429 and exposes pause status in harness overview", async () => {
    const paths = resolvePaths(tempRoot);
    const nowMs = Date.parse("2026-12-16T10:00:00.000Z");
    const futureReset = "2026-12-16T13:00:00.000Z";

    // 1. Fail-soft when Pulse is unreachable.
    const offlineCheck = await checkUsageLimits({
      pulseBase: "http://127.0.0.1:1",
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(offlineCheck.allowed).toBe(true);
    expect(offlineCheck.maxPct).toBeNull();

    // 2. Utilization above threshold pauses cloud run and records runner-state.json.
    let cloudCalled = 0;
    const highUsageFetch = (async () =>
      new Response(
        JSON.stringify({
          ts: new Date(nowMs).toISOString(),
          providers: [
            {
              id: "claude",
              name: "Claude",
              plan: "pro",
              updatedAt: new Date(nowMs).toISOString(),
              windows: [
                { label: "5t", pct: 94, resetsAt: futureReset },
                { label: "7d", pct: 61, resetsAt: null },
              ],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const pausedRes = await runDailyContinuation({
      paths,
      execute: true,
      backend: "hybrid",
      maxUtilPct: 90,
      nowMs,
      fetchFn: highUsageFetch,
      cloudRunner: async () => {
        cloudCalled++;
        return "SHOULD_NOT_RUN";
      },
    });
    expect(cloudCalled).toBe(0);
    expect(pausedRes.rateLimitPaused).toBe(true);
    expect(pausedRes.rateLimitPausedUntil).toBe(futureReset);
    expect(pausedRes.lastUsagePct).toBe(94);
    expect(pausedRes.pauseReason).toContain("94%");

    const savedState = loadRunnerState(paths);
    expect(savedState?.rateLimitPausedUntil).toBe(futureReset);
    expect(savedState?.lastUsagePct).toBe(94);

    // 3. While inside pause window, subsequent run skips cloud without probing again.
    let probeCount = 0;
    const stillPaused = await runDailyContinuation({
      paths,
      execute: true,
      backend: "hybrid",
      nowMs: nowMs + 10 * 60_000,
      fetchFn: (async () => {
        probeCount++;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      cloudRunner: async () => {
        cloudCalled++;
        return "SHOULD_NOT_RUN";
      },
    });
    expect(stillPaused.rateLimitPaused).toBe(true);
    expect(probeCount).toBe(0);
    expect(cloudCalled).toBe(0);

    // 4. After pause expires, HTTP 429 from cloud runner triggers a fresh structured pause.
    const afterResetMs = Date.parse("2026-12-16T14:00:00.000Z");
    const lowUsageFetch = (async () =>
      new Response(
        JSON.stringify({
          providers: [
            {
              id: "claude",
              name: "Claude",
              updatedAt: new Date(afterResetMs).toISOString(),
              windows: [{ label: "5t", pct: 42, resetsAt: null }],
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const hit429 = await runDailyContinuation({
      paths,
      execute: true,
      backend: "hybrid",
      nowMs: afterResetMs,
      defaultPauseMinutes: 45,
      fetchFn: lowUsageFetch,
      cloudRunner: async () => {
        throw new Error("HTTP 429 Too Many Requests: rate limit exceeded");
      },
    });
    expect(hit429.rateLimitPaused).toBe(true);
    expect(hit429.lastUsagePct).toBe(42);
    expect(hit429.pauseReason).toContain("429");
    expect(hit429.rateLimitPausedUntil).toBe(new Date(afterResetMs + 45 * 60_000).toISOString());

    const ov = loadHarnessOverview(paths, tempRoot);
    expect(ov.dailyJob.lastUsagePct).toBe(42);
    expect(ov.dailyJob.pauseReason).toContain("429");
    expect(ov.dailyJob.rateLimitPausedUntil).toBe(hit429.rateLimitPausedUntil);
  });
});
