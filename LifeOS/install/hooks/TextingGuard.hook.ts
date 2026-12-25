#!/usr/bin/env bun
/**
 * @version 1.0.0
 * TextingGuard.hook.ts — PreToolUse safety gate for mobile/texting DA sessions.
 *
 * Activates ONLY when `LIFEOS_TEXTING_SESSION === "1"`. Normal terminal
 * sessions bypass immediately with zero overhead (exit 0).
 *
 * In texting sessions:
 *   - Pure read/search tools and read-only shell commands are always allowed.
 *   - Destructive, deploy/service, publishing/outbound, payment/money, sensitive
 *     writes, and compound risky commands require an explicit one-time approval
 *     stored in ApprovalStore (24h expiry, consumed once).
 *   - In "narrow" scope (`LIFEOS_TEXTING_GUARD_SCOPE=narrow`), ordinary non-force
 *     `git push` is allowed; force-push and remote branch deletion stay gated.
 *   - When blocking, writes a plain-language single-line approval request (no
 *     raw commands or file paths) to the approval queue and instructs the DA to
 *     ask the owner for "ja" / 👍.
 *
 * EXIT CODES: 0 = allow, 2 = deny (message on stderr goes to the model).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ApprovalStore,
  formatPlainApprovalQuestion,
} from "../LIFEOS/RELAY/bridge/approvals";
import type { ApprovalCategory } from "../LIFEOS/RELAY/bridge/types";
import { resolveStateDir, type GuardScope } from "../LIFEOS/RELAY/config";

export interface TextingHookInput {
  tool_name?: string;
  tool_input?: {
    command?: string;
    file_path?: string;
    path?: string;
    content?: string;
    recipient?: string;
    to?: string;
    [key: string]: unknown;
  };
}

export interface TextingGuardOptions {
  env?: Record<string, string | undefined>;
  stateDir?: string;
  scope?: GuardScope;
  threadId?: string;
  senderId?: string;
  nowMs?: number;
}

export type GuardDecision = {
  block: true;
  message: string;
  category: ApprovalCategory;
  actionKey: string;
  approvalId: string;
  plainQuestion: string;
} | null;

export interface RiskAssessment {
  category: ApprovalCategory;
  summary: string;
  actionKey: string;
}

const READ_ONLY_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "TodoRead",
  "WebFetch",
  "WebSearch",
  "NotebookRead",
]);

const SAFE_SINGLE_COMMANDS = new Set([
  "ls",
  "ll",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "which",
  "whoami",
  "id",
  "date",
  "uname",
  "uptime",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "fd",
  "stat",
  "file",
  "du",
  "df",
  "ps",
  "free",
  "env",
  "printenv",
  "echo",
  "printf",
  "true",
  "false",
  "realpath",
  "dirname",
  "basename",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "shortlog",
  "blame",
  "grep",
  "remote",
  "tag",
]);

function computeActionKey(toolName: string, category: ApprovalCategory, normalizedSignature: string): string {
  const hash = createHash("sha256")
    .update(`${toolName}:${category}:${normalizedSignature}`)
    .digest("hex")
    .slice(0, 16);
  return `${category}:${hash}`;
}

/**
 * Splits a shell command into top-level segments separated by &&, ||, ;, or |
 * while respecting simple quotes.
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i++;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function stripLeadingEnvAssignments(segment: string): string {
  return segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "").trim();
}

function isPureReadOnlySegment(segment: string): boolean {
  const cleaned = stripLeadingEnvAssignments(segment);
  if (!cleaned) return true;

  // Output redirection writes files -> not read-only
  if (/(?:^|[^2])>>?/.test(cleaned)) return false;
  // Subshell command substitution could hide mutations
  if (/\$\(|`/.test(cleaned)) return false;

  const tokens = cleaned.split(/\s+/);
  const cmd = tokens[0];
  if (!cmd) return true;

  if (SAFE_SINGLE_COMMANDS.has(cmd)) {
    return true;
  }

  if (cmd === "find") {
    if (/\s-(delete|exec|execdir|ok|okdir|fprint|fls)\b/.test(cleaned)) {
      return false;
    }
    return true;
  }

  if (cmd === "git") {
    // Skip global git flags like -C <dir> or --no-pager
    let idx = 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === "-C" || tok === "--git-dir" || tok === "--work-tree" || tok === "-c") {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = tokens[idx];
    if (!sub) return true;
    if (SAFE_GIT_SUBCOMMANDS.has(sub)) {
      if (sub === "remote" && tokens.slice(idx + 1).some((t) => ["add", "remove", "rm", "set-url", "rename"].includes(t))) {
        return false;
      }
      if (sub === "tag" && tokens.slice(idx + 1).some((t) => ["-d", "--delete", "-a", "-s"].includes(t))) {
        return false;
      }
      return true;
    }
    if (sub === "branch") {
      // Only read-only branch listing (no -d, -D, -m, -M, -c, --delete)
      const rest = tokens.slice(idx + 1);
      const hasMutation = rest.some((t) =>
        /^-(?:[dDmMc]|-delete|-move|-copy)/.test(t) || (!t.startsWith("-") && rest.length >= 1),
      );
      return !hasMutation;
    }
    return false;
  }

  return false;
}

function classifySingleSegment(
  segment: string,
  scope: GuardScope,
): { category: ApprovalCategory; summary: string } | null {
  const cleaned = stripLeadingEnvAssignments(segment);
  if (!cleaned) return null;

  // 1. Destructive / Deletion
  if (
    /\b(?:rm|unlink|rmdir|shred|srm|wipe)\b/.test(cleaned) ||
    /\bxargs\b[^|;&\n]*\b(?:rm|unlink|rmdir)\b/.test(cleaned) ||
    /\bfind\b[^|;&\n]*\s-delete\b/.test(cleaned) ||
    /\bgit\b[^|;&\n]*\bpush\b[^|;&\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b|\s--delete\b|\s:\S+)/.test(
      cleaned,
    ) ||
    /\bgit\b[^|;&\n]*\breset\b[^|;&\n]*--hard\b/.test(cleaned) ||
    /\bgit\b[^|;&\n]*\bclean\b[^|;&\n]*-[a-zA-Z]*f/.test(cleaned) ||
    /\bgit\b[^|;&\n]*\bbranch\b[^|;&\n]*\s-D\b/.test(cleaned) ||
    /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i.test(
      cleaned,
    )
  ) {
    if (/\bgit\b[^|;&\n]*\bpush\b/.test(cleaned)) {
      return {
        category: "delete",
        summary: "Kan jeg tvinge eller slette historikk på git-fjernlageret?",
      };
    }
    if (/\b(?:DROP|TRUNCATE|DELETE\s+FROM)\b/i.test(cleaned)) {
      return {
        category: "delete",
        summary: "Kan jeg slette rader eller tabeller i databasen?",
      };
    }
    return {
      category: "delete",
      summary: "Kan jeg slette de valgte filene eller dataene?",
    };
  }

  // 2. Money / payments / purchases
  if (
    /\b(?:stripe|vipps|paypal)\b[^|;&\n]*\b(?:pay|charge|transfer|refund|payout|invoice|checkout|create)\b/i.test(
      cleaned,
    ) ||
    /\b(?:purchase|buy|checkout|transfer-funds|send-payment|order-create)\b/i.test(cleaned)
  ) {
    return {
      category: "money",
      summary: "Kan jeg gjennomføre denne betalingen eller bestillingen?",
    };
  }

  // 3. Deploy & service control
  if (
    /\b(?:systemctl|launchctl|service|supervisorctl|pm2|reboot|shutdown|poweroff)\b/.test(
      cleaned,
    ) ||
    /\b(?:docker|docker-compose|podman|kubectl|helm)\b/.test(cleaned) ||
    /\bwrangler\b[^|;&\n]*\b(?:deploy|publish|delete|secret)\b/.test(cleaned) ||
    /\b(?:terraform|tofu)\b[^|;&\n]*\b(?:apply|destroy)\b/.test(cleaned) ||
    /\bansible-playbook\b/.test(cleaned) ||
    /(?:^|\s)(?:\S*deploy(?:\.sh|\.ts|\.py)?)\b/.test(cleaned)
  ) {
    return {
      category: "deploy_service",
      summary: "Kan jeg rulle ut endringen eller styre tjenesten?",
    };
  }

  // 4. Publishing & outbound communication
  if (
    /\bgh\b[^|;&\n]*\b(?:pr\s+merge|release\s+create|issue\s+close)\b/.test(cleaned) ||
    /\b(?:npm|bun|pnpm|yarn|cargo|gem)\b[^|;&\n]*\bpublish\b/.test(cleaned) ||
    /\btwine\b[^|;&\n]*\bupload\b/.test(cleaned) ||
    /\bgmail\.ts\b[^|;&\n]*\bsend\b/.test(cleaned) ||
    /\baws\s+sesv?2?\s+send(?:-raw)?-email\b/.test(cleaned) ||
    /\b(?:sendmail|mailx|mutt)\b/.test(cleaned) ||
    /\b(?:imessage-send|slack-send|telegram-send)\b/.test(cleaned)
  ) {
    return {
      category: "publish_outbound",
      summary: "Kan jeg publisere endringen eller sende meldingen ut?",
    };
  }

  // Ordinary git push: gated in strict scope, allowed in narrow scope
  if (/\bgit\b[^|;&\n]*\bpush\b/.test(cleaned)) {
    if (scope === "strict") {
      return {
        category: "publish_outbound",
        summary: "Kan jeg pushe endringene til git-lageret?",
      };
    }
    return null;
  }

  return null;
}

const SENSITIVE_WRITE_PATTERNS = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)secrets?(?:\/|$)/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)systemd(?:\/|$)/i,
  /(?:^|\/)LaunchAgents(?:\/|$)/i,
  /(?:^|\/)LaunchDaemons(?:\/|$)/i,
  /(?:^|\/)wrangler\.toml$/i,
  /(?:^|\/)sudoers/i,
  /(?:^|\/)authorized_keys$/i,
];

/**
 * Classifies any tool invocation in a texting session.
 * Returns null if allowed without approval, or a RiskAssessment if approval is required.
 */
export function assessToolRisk(
  input: TextingHookInput,
  scope: GuardScope,
): RiskAssessment | null {
  const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
  if (!toolName) return null;

  if (READ_ONLY_TOOLS.has(toolName)) {
    return null;
  }

  // Check Bash commands
  if (toolName === "Bash") {
    const command = typeof input.tool_input?.command === "string" ? input.tool_input.command.trim() : "";
    if (!command) return null;

    const segments = splitShellSegments(command);
    if (segments.length > 0 && segments.every((seg) => isPureReadOnlySegment(seg))) {
      return null;
    }

    let highestRisk: { category: ApprovalCategory; summary: string } | null = null;
    for (const seg of segments) {
      const risk = classifySingleSegment(seg, scope);
      if (risk) {
        if (!highestRisk || riskPriority(risk.category) > riskPriority(highestRisk.category)) {
          highestRisk = risk;
        }
      }
    }

    if (highestRisk) {
      // Compound command containing a deletion or risky step alongside other steps
      if (segments.length > 1 && highestRisk.category === "delete") {
        return {
          category: "compound_risk",
          summary: "Kan jeg kjøre denne sammensatte oppgaven som også sletter filer eller data?",
          actionKey: computeActionKey("Bash", "compound_risk", command.replace(/\s+/g, " ")),
        };
      }
      return {
        category: highestRisk.category,
        summary: highestRisk.summary,
        actionKey: computeActionKey("Bash", highestRisk.category, command.replace(/\s+/g, " ")),
      };
    }

    // Check embedded subshells `$(...)` or backticks for hidden deletion/deploy
    const subshellMatches = [
      ...command.matchAll(/\$\(([^)]+)\)/g),
      ...command.matchAll(/`([^`]+)`/g),
    ];
    for (const match of subshellMatches) {
      const inner = match[1] || "";
      const risk = classifySingleSegment(inner, scope);
      if (risk) {
        return {
          category: "compound_risk",
          summary: "Kan jeg kjøre denne sammensatte handlingen som sletter eller endrer systemet?",
          actionKey: computeActionKey("Bash", "compound_risk", command.replace(/\s+/g, " ")),
        };
      }
    }

    return null;
  }

  // Check file write tools on sensitive targets
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    const filePath = String(input.tool_input?.file_path ?? input.tool_input?.path ?? "").trim();
    if (!filePath) return null;
    if (scope === "strict" && SENSITIVE_WRITE_PATTERNS.some((re) => re.test(filePath))) {
      return {
        category: "write_sensitive",
        summary: "Kan jeg oppdatere denne sensitive konfigurasjons- eller sikkerhetsfilen?",
        actionKey: computeActionKey(toolName, "write_sensitive", filePath),
      };
    }
    return null;
  }

  // Check MCP / external messaging or payment tools
  const lowerTool = toolName.toLowerCase();
  if (
    /(?:pay|payment|purchase|checkout|order|stripe|vipps|paypal|transfer|invoice)/.test(
      lowerTool,
    )
  ) {
    return {
      category: "money",
      summary: "Kan jeg gjennomføre denne betalingen eller bestillingen?",
      actionKey: computeActionKey(toolName, "money", JSON.stringify(input.tool_input ?? {})),
    };
  }

  if (
    /(?:send_email|send_message|post_message|publish|tweet|dm|slack.*send|gmail.*send|mail.*send|sms.*send|imessage.*send)/.test(
      lowerTool,
    )
  ) {
    return {
      category: "publish_outbound",
      summary: "Kan jeg sende denne meldingen til mottakeren?",
      actionKey: computeActionKey(
        toolName,
        "publish_outbound",
        JSON.stringify(input.tool_input ?? {}),
      ),
    };
  }

  if (/(?:delete|remove|drop|destroy|deploy|restart|reboot)/.test(lowerTool)) {
    const isDelete = /(?:delete|remove|drop|destroy)/.test(lowerTool);
    const category: ApprovalCategory = isDelete ? "delete" : "deploy_service";
    return {
      category,
      summary: isDelete
        ? "Kan jeg slette disse dataene?"
        : "Kan jeg rulle ut eller starte tjenesten på nytt?",
      actionKey: computeActionKey(toolName, category, JSON.stringify(input.tool_input ?? {})),
    };
  }

  return null;
}

function riskPriority(cat: ApprovalCategory): number {
  switch (cat) {
    case "money":
      return 6;
    case "delete":
      return 5;
    case "compound_risk":
      return 5;
    case "deploy_service":
      return 4;
    case "publish_outbound":
      return 3;
    case "write_sensitive":
      return 2;
  }
}

/**
 * Pure hook check. Returns null to allow, or a blocking decision with the
 * plain-language approval prompt written to ApprovalStore.
 */
export function check(
  input: TextingHookInput,
  options?: TextingGuardOptions,
): GuardDecision {
  const env = options?.env ?? process.env;

  // Never interfere with regular terminal sessions
  if (env.LIFEOS_TEXTING_SESSION !== "1") {
    return null;
  }

  const scope: GuardScope =
    options?.scope ??
    (env.LIFEOS_TEXTING_GUARD_SCOPE === "narrow" ? "narrow" : "strict");

  const assessment = assessToolRisk(input, scope);
  if (!assessment) {
    return null;
  }

  const stateDir = options?.stateDir ?? resolveStateDir(env.LIFEOS_RELAY_STATE_DIR);
  const threadId = options?.threadId ?? env.LIFEOS_RELAY_THREAD_ID ?? "default";
  const senderId = options?.senderId ?? env.LIFEOS_RELAY_SENDER_ID ?? "owner";
  const nowMs = options?.nowMs ?? Date.now();

  const store = new ApprovalStore(stateDir);

  // Check if the owner already granted a one-time approval for this exact action
  const consumed = store.consumeApprovedAction(assessment.actionKey, {
    threadId,
    nowMs,
  });
  if (consumed) {
    return null;
  }

  // Record a fresh plain-language approval request (superseding older pending ones)
  const pending = store.createPending({
    threadId,
    senderId,
    actionKey: assessment.actionKey,
    category: assessment.category,
    summary: assessment.summary,
    originalPrompt: env.LIFEOS_RELAY_ORIGINAL_PROMPT,
    nowMs,
  });

  const plainQuestion = formatPlainApprovalQuestion(
    assessment.category,
    assessment.summary,
  );

  const message = [
    "[TextingGuard] Handling krever eksplisitt godkjenning fra eieren i mobiløkt.",
    `Kategori: ${assessment.category}`,
    `Godkjennings-ID: ${pending.id}`,
    "",
    "Stopp nå og still eieren KUN dette ene spørsmålet i klartekst (ingen rå kommandoer eller filstier):",
    plainQuestion,
  ].join("\n");

  return {
    block: true,
    message,
    category: assessment.category,
    actionKey: assessment.actionKey,
    approvalId: pending.id,
    plainQuestion,
  };
}

function readHookInput(): TextingHookInput {
  try {
    return JSON.parse(readFileSync(0, "utf-8")) as TextingHookInput;
  } catch {
    return {};
  }
}

if (import.meta.main) {
  const result = check(readHookInput());
  if (result?.block) {
    process.stderr.write(result.message + "\n");
    process.exit(2);
  }
  process.exit(0);
}
