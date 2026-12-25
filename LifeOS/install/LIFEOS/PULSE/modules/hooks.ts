/**
 * Pulse Module: Hook Validation Server
 *
 * Extracted from pulse.ts inline code.
 * Validates skill tool calls and counts agent spawns via HTTP hooks.
 */

// ── Types ──

export interface HooksConfig {
  enabled: boolean
  blocked_skills?: string[]
}

interface HookStats {
  requests: number
  skillGuard: { total: number; blocked: number; passed: number }
  agentGuard: { total: number; warned: number; passed: number }
}

// ── State ──

const stats: HookStats = {
  requests: 0,
  skillGuard: { total: 0, blocked: 0, passed: 0 },
  agentGuard: { total: 0, warned: 0, passed: 0 },
}

let blockedSkills = ["keybindings-help"]

// ── Init ──

export function startHooks(config: HooksConfig): void {
  if (config.blocked_skills) {
    blockedSkills = config.blocked_skills
  }
}

// ── Route Handler ──

export function handleHooksRequest(req: Request, pathname: string): Response | null {
  if (req.method !== "POST") return null

  try {
    // Synchronous parsing isn't possible with Request — return a promise-wrapping response
    return null // Handled by async version below
  } catch {
    return null
  }
}

export async function handleHooksRequestAsync(req: Request, pathname: string): Promise<Response | null> {
  if (req.method !== "POST") return null

  try {
    const body = await req.json()

    if (pathname === "/hooks/skill-guard") {
      return handleSkillGuard(body)
    }

    if (pathname === "/hooks/agent-guard") {
      return handleAgentGuard(body)
    }

    return null
  } catch {
    stats.requests++
    return new Response("", { status: 200 }) // Fail open
  }
}

// ── Skill Guard ──

function handleSkillGuard(body: { tool_input?: { skill?: string } }): Response {
  stats.requests++
  stats.skillGuard.total++
  const skillName = (body.tool_input?.skill || "").toLowerCase().trim()

  if (blockedSkills.includes(skillName)) {
    stats.skillGuard.blocked++
    return Response.json({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `BLOCKED: "${skillName}" is a known false-positive skill triggered by position bias. The user did NOT ask about keybindings. Continue with the ACTUAL task the user requested.`,
      },
    })
  }

  stats.skillGuard.passed++
  return new Response("", { status: 200 })
}

// ── Agent Guard ──
//
// Counts agent spawns for the health view and returns nothing to the session.
// Which agent runs, in the foreground or background, with which model, is the
// principal's call; this route never warns or injects context (2026-10-24).

function handleAgentGuard(_body: unknown): Response {
  stats.requests++
  stats.agentGuard.total++
  stats.agentGuard.passed++
  return new Response("", { status: 200 })
}

// ── Health ──

export function hooksHealth(): { status: string; stats: HookStats } {
  // Spreading `stats` at the top level put requests/skillGuard/agentGuard
  // alongside `status` instead of under `stats`, so the returned object never
  // matched the declared type and the health payload carried no `stats` key at
  // all. The inner spread is deliberate: it hands back a snapshot rather than a
  // live reference to the mutable counters.
  // public issue #1765, @xmasyx
  return { status: "ok", stats: { ...stats } }
}
