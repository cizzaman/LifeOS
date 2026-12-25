import { expect, test } from "bun:test"
import { parseCliArgs } from "../../TOOLS/Inference.ts"

test("parseCliArgs preserves backwards-compatible positional <system> <user> parsing", () => {
  const parsed = parseCliArgs([
    "--level",
    "high",
    "--json",
    "--timeout",
    "45000",
    "You are helpful.",
    "Summarize this.",
  ])

  expect(parsed).toEqual({
    expectJson: true,
    timeout: 45000,
    level: "high",
    userStdin: false,
    systemPrompt: "You are helpful.",
    userPrompt: "Summarize this.",
  })
})

test("parseCliArgs accepts --user-stdin with only <system_prompt> positional arg", () => {
  const parsed = parseCliArgs([
    "--level",
    "low",
    "--timeout",
    "30000",
    "--user-stdin",
    "System prompt only",
  ])

  expect(parsed).toEqual({
    expectJson: false,
    timeout: 30000,
    level: "low",
    userStdin: true,
    systemPrompt: "System prompt only",
    userPrompt: undefined,
  })
})

test("parseCliArgs rejects missing required positional args and invalid levels", () => {
  expect(() => parseCliArgs(["only-system"])).toThrow(/Usage:/)
  expect(() => parseCliArgs(["--user-stdin"])).toThrow(/Usage:/)
  expect(() => parseCliArgs(["--level", "fast", "sys", "usr"])).toThrow(/Invalid level/)
})
