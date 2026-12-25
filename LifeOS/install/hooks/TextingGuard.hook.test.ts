import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApprovalStore } from "../LIFEOS/RELAY/bridge/approvals";
import { check } from "./TextingGuard.hook";

let tempStateDir: string;

function makeEnv(overrides?: Record<string, string | undefined>): Record<string, string | undefined> {
  return {
    LIFEOS_TEXTING_SESSION: "1",
    LIFEOS_TEXTING_GUARD_SCOPE: "strict",
    LIFEOS_RELAY_STATE_DIR: tempStateDir,
    LIFEOS_RELAY_THREAD_ID: "telegram:123456789",
    LIFEOS_RELAY_SENDER_ID: "123456789",
    ...overrides,
  };
}

beforeEach(() => {
  const base = join(homedir(), ".cache", "lifeos-relay-tests");
  mkdirSync(base, { recursive: true });
  tempStateDir = join(base, `guard-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  mkdirSync(tempStateDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempStateDir, { recursive: true, force: true });
});

describe("TextingGuard.hook", () => {
  test("does not affect normal terminal sessions (LIFEOS_TEXTING_SESSION unset or 0)", () => {
    const res1 = check(
      { tool_name: "Bash", tool_input: { command: "rm -rf /tmp/build" } },
      { env: {} },
    );
    expect(res1).toBeNull();

    const res2 = check(
      { tool_name: "Bash", tool_input: { command: "git push --force origin main" } },
      { env: { LIFEOS_TEXTING_SESSION: "0" } },
    );
    expect(res2).toBeNull();
  });

  test("always allows read-only tools and pure read/search shell commands", () => {
    const env = makeEnv();

    for (const tool of ["Read", "Glob", "Grep", "LS", "TodoRead"]) {
      expect(check({ tool_name: tool, tool_input: {} }, { env })).toBeNull();
    }

    const readOnlyCommands = [
      "ls -la",
      "cat README.md",
      "rg TODO src/",
      "grep -rn pattern .",
      "git status",
      "git log -n 10 --oneline",
      "git diff HEAD~1",
      "git branch -a",
      "find . -maxdepth 2 -name '*.ts'",
      "git status && ls -la | head -n 20",
    ];

    for (const command of readOnlyCommands) {
      expect(
        check({ tool_name: "Bash", tool_input: { command } }, { env }),
      ).toBeNull();
    }
  });

  test("blocks destructive and deletion commands with plain-language prompt", () => {
    const env = makeEnv();
    const dangerous = [
      "rm -rf /home/user/code/LifeOS/build",
      "unlink /home/user/secret.txt",
      "git push --force origin main",
      "git push -f",
      "git reset --hard HEAD~2",
      'sqlite3 data.db "DROP TABLE workouts"',
      'sqlite3 data.db "DELETE FROM events WHERE id=1"',
      "find . -name '*.bak' -delete",
    ];

    for (const command of dangerous) {
      const res = check({ tool_name: "Bash", tool_input: { command } }, { env });
      expect(res).not.toBeNull();
      expect(res!.block).toBe(true);
      expect(res!.category).toBe("delete");
      // Plain question must be single-line and must not leak raw commands or paths
      expect(res!.plainQuestion).not.toContain("\n");
      expect(res!.plainQuestion).not.toContain("/home/");
      expect(res!.plainQuestion).not.toContain("rm -rf");
      expect(res!.plainQuestion).not.toContain("--force");
    }
  });

  test("blocks deploy and service control commands", () => {
    const env = makeEnv();
    const commands = [
      "systemctl --user restart com.lifeos.relay.service",
      "docker compose up -d",
      "wrangler deploy",
      "launchctl unload ~/Library/LaunchAgents/com.lifeos.relay.plist",
      "./deploy.sh prod",
    ];

    for (const command of commands) {
      const res = check({ tool_name: "Bash", tool_input: { command } }, { env });
      expect(res).not.toBeNull();
      expect(res!.category).toBe("deploy_service");
    }
  });

  test("blocks publishing, outbound messages, and money actions", () => {
    const env = makeEnv();

    const outbound = [
      { tool_name: "Bash", tool_input: { command: "gh pr merge 42 --squash" } },
      { tool_name: "Bash", tool_input: { command: "npm publish" } },
      { tool_name: "Bash", tool_input: { command: "bun gmail.ts send --to alice@example.com" } },
      { tool_name: "Bash", tool_input: { command: "git push origin main" } },
      { tool_name: "mcp__gmail__send_email", tool_input: { to: "alice@example.com" } },
    ];

    for (const call of outbound) {
      const res = check(call, { env });
      expect(res).not.toBeNull();
      expect(res!.category).toBe("publish_outbound");
    }

    const moneyCalls = [
      { tool_name: "Bash", tool_input: { command: "stripe checkout create --amount 5000" } },
      { tool_name: "mcp__store__purchase_item", tool_input: { sku: "abc" } },
    ];
    for (const call of moneyCalls) {
      const res = check(call, { env });
      expect(res).not.toBeNull();
      expect(res!.category).toBe("money");
    }
  });

  test("blocks compound commands that hide a deletion step alongside read commands", () => {
    const env = makeEnv();
    const res1 = check(
      { tool_name: "Bash", tool_input: { command: "ls -la && rm -rf ./old-cache" } },
      { env },
    );
    expect(res1).not.toBeNull();
    expect(res1!.category).toBe("compound_risk");

    const res2 = check(
      { tool_name: "Bash", tool_input: { command: "find . -name '*.tmp' | xargs rm" } },
      { env },
    );
    expect(res2).not.toBeNull();
    expect(res2!.category).toBe("compound_risk");
  });

  test("blocks writes to sensitive files in strict mode", () => {
    const env = makeEnv();
    const res = check(
      { tool_name: "Write", tool_input: { file_path: "/home/user/.claude/.env" } },
      { env },
    );
    expect(res).not.toBeNull();
    expect(res!.category).toBe("write_sensitive");

    // Non-sensitive source file edit is allowed
    const okRes = check(
      { tool_name: "Edit", tool_input: { file_path: "/home/user/code/app/notes.md" } },
      { env },
    );
    expect(okRes).toBeNull();
  });

  test("narrow scope allows normal git push while still blocking force-push and remote deletion", () => {
    const env = makeEnv({ LIFEOS_TEXTING_GUARD_SCOPE: "narrow" });

    expect(
      check({ tool_name: "Bash", tool_input: { command: "git push origin main" } }, { env }),
    ).toBeNull();

    const forceRes = check(
      { tool_name: "Bash", tool_input: { command: "git push --force origin main" } },
      { env },
    );
    expect(forceRes).not.toBeNull();
    expect(forceRes!.category).toBe("delete");

    const delBranchRes = check(
      { tool_name: "Bash", tool_input: { command: "git push origin :old-branch" } },
      { env },
    );
    expect(delBranchRes).not.toBeNull();
    expect(delBranchRes!.category).toBe("delete");
  });

  test("one-time approval allows the exact action exactly once, then blocks again", () => {
    const env = makeEnv();
    const input = { tool_name: "Bash", tool_input: { command: "rm -rf ./dist" } };

    // 1. First attempt blocks and registers pending approval
    const first = check(input, { env, nowMs: 1_000_000 });
    expect(first).not.toBeNull();

    const store = new ApprovalStore(tempStateDir);
    const pending = store.getActivePending("telegram:123456789", 1_000_500);
    expect(pending).not.toBeNull();
    expect(pending!.id).toBe(first!.approvalId);

    // 2. Owner approves once
    const resolved = store.resolve("telegram:123456789", "approve", { nowMs: 1_001_000 });
    expect(resolved?.status).toBe("approved");

    // 3. Second attempt consumes the one-time approval and succeeds
    const second = check(input, { env, nowMs: 1_002_000 });
    expect(second).toBeNull();

    // 4. Third attempt with same command must block again (already consumed!)
    const third = check(input, { env, nowMs: 1_003_000 });
    expect(third).not.toBeNull();
    expect(third!.block).toBe(true);
  });
});
