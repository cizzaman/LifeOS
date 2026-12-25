import { describe, expect, test } from "bun:test"
import { extractScriptRefs, findMissingScripts, resolveScriptRef } from "./cron-scripts"

// Same shape as the continuous-tasks-daily job that Pulse disabled with
// missing=["*),Bash(*scripts/<name>.sh"]: env assignments, one of them a
// single-quoted list of tool patterns that contains a `.sh` token.
const CONTINUOUS_JOB =
  "LIFEOS_SECURITY_TIMER=example-guard.timer LIFEOS_LOCAL_LLM_CONTAINER=example-llm " +
  "LIFEOS_LOCAL_LLM_MODEL=example-model.gguf " +
  "LIFEOS_CONTINUOUS_ALLOWED_TOOLS='mcp__example-server__*,Bash(example-cli *),Bash(*scripts/example-status.sh status*),Bash(make -C * doctor*)' " +
  "bun run ~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts run --execute --backend hybrid"

describe("cron script detection", () => {
  test("ignores env values and tool patterns, keeps the script the job runs", () => {
    // The previous check (a bare regex over the whole command) saw the pattern as a script.
    const oldRegexRefs = CONTINUOUS_JOB.match(/[^\s'"]+\.(?:ts|js|sh)\b/g) ?? []
    expect(oldRegexRefs).toContain("*),Bash(*scripts/example-status.sh")
    expect(extractScriptRefs(CONTINUOUS_JOB)).toEqual(["~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts"])
  })

  test("continuous job is not disabled when only the runner exists", () => {
    const home = "/home/example"
    const present = new Set([`${home}/.claude/LIFEOS/TOOLS/ContinuousRunner.ts`])
    expect(findMissingScripts(CONTINUOUS_JOB, "/pulse", (p) => present.has(p), home)).toEqual([])
    expect(findMissingScripts(CONTINUOUS_JOB, "/pulse", () => false, home)).toEqual([
      "~/.claude/LIFEOS/TOOLS/ContinuousRunner.ts",
    ])
  })

  test("still finds scripts in chained and relative commands", () => {
    expect(
      extractScriptRefs(
        "bun run ~/.claude/LIFEOS/TOOLS/A.ts --recent 20 && bun run ~/.claude/LIFEOS/TOOLS/B.ts --week",
      ),
    ).toEqual(["~/.claude/LIFEOS/TOOLS/A.ts", "~/.claude/LIFEOS/TOOLS/B.ts"])
    expect(extractScriptRefs("bun run checks/health.ts")).toEqual(["checks/health.ts"])
    expect(extractScriptRefs("FOO=bar.sh ./scripts/run.sh --flag; (cd x && bash ~/tool.sh)")).toEqual([
      "./scripts/run.sh",
      "~/tool.sh",
    ])
  })

  test("skips options, redirect targets, quoted patterns and env values", () => {
    expect(extractScriptRefs("bun x.ts --config=other.ts > out.sh 2>&1")).toEqual(["x.ts"])
    expect(extractScriptRefs('export A="b.sh c.sh"; bun "y.ts"')).toEqual(["y.ts"])
    expect(extractScriptRefs("claude --allowedTools 'Edit(//tmp/a.ts),Bash(z.sh *)' -p hi")).toEqual([])
    expect(
      extractScriptRefs(
        `LIFEOS_CONTINUOUS_TRACKER_TOOLS='{"support":["Bash(example-mail list*)","Bash(*scripts/x.sh status*)"]}' bun run ~/runner.ts run`,
      ),
    ).toEqual(["~/runner.ts"])
  })

  test("resolves home, absolute and Pulse-relative references", () => {
    expect(resolveScriptRef("~/a.ts", "/pulse", "/home/example")).toBe("/home/example/a.ts")
    expect(resolveScriptRef("/opt/b.sh", "/pulse", "/home/example")).toBe("/opt/b.sh")
    expect(resolveScriptRef("checks/c.ts", "/pulse", "/home/example")).toBe("/pulse/checks/c.ts")
  })
})
