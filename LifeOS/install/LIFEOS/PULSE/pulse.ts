#!/usr/bin/env bun
/**
 * LifeOS Pulse — The Unified Daemon
 *
 * Single process managing all LifeOS daemon functionality:
 *   - Cron job scheduling (heartbeat loop) & background ticks
 *   - Voice notifications (ElevenLabs TTS) & Voice Hub
 *   - Hook validation (skill-guard, agent-guard)
 *   - Observability (data APIs + dashboard)
 *   - Wishes, Worklist, Notifications, Jobs, Traffic, Privacy, Security Monitor
 *   - Ask AI, Approvals, Dashboards, Automations, Workshop, Docs Portal, MCP, Mobile Summary
 *   - iMessage bot (SQLite polling + claude-agent-sdk)
 *   - GitHub work polling (LifeOS Worker)
 *
 * One process. One port. One launchd/systemd unit. One log file.
 */

import { join } from "path"
import { readFileSync, existsSync } from "fs"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { loadLifeosConfig } from "../TOOLS/LifeosConfig"
import { isLoopbackHostHeader } from "./lib/host-guard.ts"
import { foreignPageDenial } from "./lib/origin-guard.ts"
import { tailnetDenial } from "./lib/tailnet-guard.ts"
import { resolveActor } from "./lib/actor.ts"
import {
  applySecurityHeaders,
  errorResponse,
  readJsonBodyWithLimit,
  robotsTxtResponse,
} from "./lib/security-headers.ts"
import {
  createRateLimiter,
  rateLimitResponse,
  type RateLimiter,
  type RateLimitGroup,
} from "./lib/rate-limit.ts"
import {
  checkReadOnlyBlock,
  disableReadOnly,
  enableReadOnly,
  getReadOnlyState,
} from "./lib/read-only.ts"
import { emitNotificationSafe, logOpsEvent } from "./lib/ops-events.ts"
import {
  registerMcpTool,
  registerOperation,
  type McpToolDef,
  type OperationDef,
} from "./lib/operation-catalog.ts"
import { handleExportPdfRequest, type HandleExportPdfOptions } from "./lib/pdf-renderer.ts"
import { drainHeldMails, recoverStaleSendingMails } from "./lib/mailer.ts"
import type { QuietHoursConfig } from "./lib/quiet-hours.ts"
import {
  isProbePath,
  recordSecuritySignal,
  type SecuritySignalKind,
} from "./modules/security-monitor.ts"
import {
  normalizeRoutePattern,
  recordTrafficEvent,
  type RecordTrafficInput,
  type RecordTrafficOptions,
} from "./modules/traffic.ts"

// ── Load .env before anything else ──

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
const LIFEOS_DIR = join(HOME, ".claude", "LIFEOS")
const PULSE_DIR = join(LIFEOS_DIR, "PULSE")

const envPath = join(HOME, ".claude", ".env")
try {
  const envContent = readFileSync(envPath, "utf-8")
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eqIdx = trimmed.indexOf("=")
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    let value = trimmed.slice(eqIdx + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (!process.env[key]) process.env[key] = value
  }
} catch { /* .env not found — rely on process environment */ }

// ── BILLING GUARD (defense-in-depth) ──
// Strip ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from the daemon environment
// AFTER .env load. Every downstream module (imessage, siri, ask, spawnClaude)
// inherits this. Prevents the Claude Agent SDK and `claude` CLI from billing
// either key instead of CLAUDE_CODE_OAUTH_TOKEN — both outrank OAuth in
// Anthropic's auth precedence chain. Mirrors LIFEOS/TOOLS/Inference.ts.
delete process.env.ANTHROPIC_API_KEY
delete process.env.ANTHROPIC_AUTH_TOKEN

// ── Imports ──

import {
  type DaemonState,
  loadConfig,
  isDue,
  matchesCron,
  readState,
  writeState,
  log,
  dispatch,
  isSentinel,
  spawnScript,
  spawnClaude,
  parseConfigToml,
  resolveModules,
} from "./lib"

import { startHooks, handleHooksRequestAsync, hooksHealth } from "./modules/hooks"
import { findMissingScripts } from "./lib/cron-scripts"

// ── Unified Module Registry ──

export interface LoadedModuleEntry {
  name: string
  mod: any
}

const loadedModules: Array<{ name: string; mod: any }> = []

function registerModule(name: string, mod: any): void {
  if (!mod) return
  const existingIdx = loadedModules.findIndex((entry) => entry.name === name)
  if (existingIdx >= 0) {
    loadedModules[existingIdx] = { name, mod }
  } else {
    loadedModules.push({ name, mod })
  }
}

function unregisterModule(name: string): void {
  const idx = loadedModules.findIndex((entry) => entry.name === name)
  if (idx >= 0) loadedModules.splice(idx, 1)
}

// Conditional module handles — loaded dynamically according to config.modules
let voiceModule: any = null
let observabilityModule: any = null
let wikiModule: any = null
let docsPortalModule: any = null
let siriModule: any = null
let imessageModule: any = null
let assistantModule: any = null
let performanceModule: any = null
let syslogModule: any = null
let workModule: any = null
let localIntelligenceModule: any = null
let telosModule: any = null
let tabFreshnessModule: any = null
let hypothesesModule: any = null
let upgradesModule: any = null
let memoryModule: any = null
let conduitModule: any = null
let menubarModule: any = null
let booksModule: any = null
let synapseModule: any = null
let ledgerModule: any = null
let projectsModule: any = null
let assetsModule: any = null
let atlasModule: any = null
let threatModelModule: any = null
let usageModule: any = null
/** /api/usage/limits may wait up to 6 s for a usage refresh (modules/usage.ts). */
const SLOW_LOG_EXEMPT = new Set(["/api/usage/limits"])
let bunkerModule: any = null
let contentModule: any = null
let doctorModule: any = null
let algorithmTabModule: any = null
let evalsModule: any = null
let hermesModule: any = null
let searchModule: any = null
let voiceHubModule: any = null
let servicesModule: any = null
let xLikesModule: any = null
let travelModule: any = null
let anatomyModule: any = null
let harnessModule: any = null

// Wave 1–2 platform modules
let wishesModule: any = null
let worklistModule: any = null
let notificationsModule: any = null
let jobsModule: any = null
let trafficModule: any = null
let privacyModule: any = null
let securityMonitorModule: any = null
let opsEventsModule: any = null
let readinessModule: any = null
let askModule: any = null
let approvalsModule: any = null
let dashboardsModule: any = null
let automationsModule: any = null
let workshopModule: any = null
let mcpServerModule: any = null
let mobileSummaryModule: any = null

// ── Config Types ──

export interface PulseMcpConfig {
  allow_writes?: boolean
  allowed_tools?: string[]
  denied_tools?: string[]
  max_output_bytes?: number
}

export interface PulseNotificationsConfig {
  ntfy?: { enabled?: boolean; topic?: string; server?: string }
  discord?: { enabled?: boolean; webhook?: string }
  twilio?: { enabled?: boolean; to_number?: string }
  quiet?: Partial<QuietHoursConfig>
  [key: string]: unknown
}

export interface PulseConfig {
  port: number
  /**
   * Resolved on/off state for every switchable surface. See MODULE_DEFAULTS.
   * ported from public PR #1748, @elhoim
   */
  modules: Record<string, boolean>
  tls?: { enabled: boolean; cert: string; key: string } // unused — TLS removed
  voice?: { enabled: boolean; [key: string]: unknown }
  imessage?: { enabled: boolean; [key: string]: unknown }
  observability?: { enabled: boolean; dashboard_dir?: string; [key: string]: unknown }
  hooks?: { enabled: boolean; blocked_skills?: string[] }
  da?: { enabled: boolean; primary?: string; [key: string]: unknown }
  performance?: { enabled: boolean; [key: string]: unknown }
  syslog?: { enabled: boolean; port?: number; [key: string]: unknown }
  work?: { enabled: boolean; [key: string]: unknown }
  bunker?: { enabled: boolean; [key: string]: unknown }
  content?: { enabled: boolean; [key: string]: unknown }
  local_intelligence?: { enabled: boolean; [key: string]: unknown }
  telos?: { enabled: boolean; [key: string]: unknown }
  hypotheses?: { enabled: boolean; [key: string]: unknown }
  upgrades?: { enabled: boolean; [key: string]: unknown }
  mcp?: PulseMcpConfig
  notifications?: PulseNotificationsConfig
  worker?: { name: string; [key: string]: unknown }
  jobs: Array<{
    name: string
    schedule: string
    type: "script" | "claude"
    command?: string
    prompt?: string
    model?: string
    output: string | string[]
    enabled: boolean
    timeout_ms?: number
  }>
}

// ── Register exported MCP tools & Operations from loaded modules ──

export function registerLoadedModuleCatalogs(
  modules: readonly LoadedModuleEntry[],
): { mcpTools: number; operations: number } {
  let mcpTools = 0
  let operations = 0

  for (const { name, mod } of modules) {
    if (!mod || typeof mod !== "object") continue
    for (const [exportName, exportVal] of Object.entries(mod)) {
      if (typeof exportVal !== "function") continue
      if (exportName === "getVisibleMcpTools") continue

      if (/^get[A-Za-z0-9]*McpTools$/.test(exportName)) {
        try {
          const defs = exportVal()
          if (Array.isArray(defs)) {
            for (const def of defs) {
              if (def && typeof def === "object" && typeof def.handler === "function") {
                registerMcpTool(def as McpToolDef)
                mcpTools += 1
              }
            }
          }
        } catch (err) {
          log("warn", `Failed to register MCP tools from module ${name} (${exportName})`, {
            error: String(err),
          })
        }
      } else if (/^get[A-Za-z0-9]*Operations$/.test(exportName)) {
        try {
          const defs = exportVal()
          if (Array.isArray(defs)) {
            for (const def of defs) {
              if (def && typeof def === "object" && typeof def.handler === "function") {
                registerOperation(def as OperationDef)
                operations += 1
              }
            }
          }
        } catch (err) {
          log("warn", `Failed to register operations from module ${name} (${exportName})`, {
            error: String(err),
          })
        }
      }
    }
  }

  return { mcpTools, operations }
}

// ── Graceful Module Shutdown ──

export async function stopLoadedModules(
  modules: readonly LoadedModuleEntry[],
): Promise<string[]> {
  const stopped: string[] = []
  for (const { name, mod } of modules) {
    if (!mod || typeof mod !== "object") continue
    try {
      if (typeof mod.stop === "function") {
        await mod.stop()
        stopped.push(name)
      } else if (typeof mod.stopIMessage === "function") {
        await mod.stopIMessage()
        stopped.push(name)
      } else if (typeof mod.stopAssistant === "function") {
        await mod.stopAssistant()
        stopped.push(name)
      } else if (typeof mod.stopWiki === "function") {
        await mod.stopWiki()
        stopped.push(name)
      }
    } catch (err) {
      log("warn", `Module ${name} threw during stop()`, { error: String(err) })
    }
  }
  return stopped
}

// ── Load Modules ──
// Module gates read config.modules — one resolved map layering MODULE_DEFAULTS,
// the legacy [section].enabled flags, then the [modules] table. Infrastructure
// (observability, hooks, siri, tab-freshness, search, menubar, doctor,
// security-monitor, ops-events, readiness, mobile-summary) stays ungated.
async function loadModules(config: PulseConfig) {
  loadedModules.length = 0

  if (config.modules.voice) {
    try {
      voiceModule = await import("./VoiceServer/voice")
      registerModule("voice", voiceModule)
    } catch (err) {
      log("warn", "Voice module not available", { error: String(err) })
    }
  }
  if (config.observability?.enabled !== false) {
    try {
      observabilityModule = await import("./Observability/observability")
      registerModule("observability", observabilityModule)
    } catch (err) {
      log("warn", "Observability module not available", { error: String(err) })
    }
  }
  // Wiki + Living Documentation Portal — the /docs surface.
  if (config.modules.docs) {
    try {
      wikiModule = await import("./modules/wiki")
      registerModule("wiki", wikiModule)
    } catch (err) {
      log("warn", "Wiki module not available", { error: String(err) })
    }
    try {
      docsPortalModule = await import("./modules/docs-portal")
      if (docsPortalModule.start) await docsPortalModule.start({ enabledModules: config.modules })
      registerModule("docs-portal", docsPortalModule)
    } catch (err) {
      log("warn", "DocsPortal module not available", { error: String(err) })
    }
  }
  if (config.modules.imessage) {
    try {
      imessageModule = await import("./modules/imessage")
      registerModule("imessage", imessageModule)
    } catch (err) {
      log("warn", "iMessage module not available", { error: String(err) })
    }
  }
  // Siri voice-turn endpoint — always load; fails closed without SIRI_API_KEY
  try {
    siriModule = await import("./modules/siri")
    registerModule("siri", siriModule)
  } catch (err) {
    log("warn", "Siri module not available", { error: String(err) })
  }
  // Assistant (DA subsystem) is an optional private module.
  if (config.modules.da && existsSync(join(PULSE_DIR, "Assistant", "module.ts"))) {
    try {
      assistantModule = await import("./Assistant/module")
      registerModule("assistant", assistantModule)
    } catch (err) {
      log("warn", "Assistant module not available", { error: String(err) })
    }
  }
  if (config.modules.performance) {
    try {
      performanceModule = await import("./Performance/module")
      registerModule("performance", performanceModule)
    } catch (err) {
      log("warn", "Performance module not available", { error: String(err) })
    }
  }
  if (config.modules.syslog) {
    try {
      syslogModule = await import("./modules/syslog")
      registerModule("syslog", syslogModule)
    } catch (err) {
      log("warn", "Syslog module not available", { error: String(err) })
    }
  }
  if (config.modules.work) {
    try {
      workModule = await import("./modules/work")
      registerModule("work", workModule)
    } catch (err) {
      log("warn", "Work module not available", { error: String(err) })
    }
  }
  if (config.modules.content) {
    try {
      contentModule = await import("./modules/content")
      registerModule("content", contentModule)
    } catch (err) {
      log("warn", "Content module not available", { error: String(err) })
    }
  }
  if (config.modules.local) {
    try {
      localIntelligenceModule = await import("./modules/local-intelligence")
      registerModule("local-intelligence", localIntelligenceModule)
    } catch (err) {
      log("warn", "LocalIntelligence module not available", { error: String(err) })
    }
  }
  if (config.modules.telos) {
    try {
      telosModule = await import("./modules/telos")
      if (telosModule.start) await telosModule.start()
      registerModule("telos", telosModule)
    } catch (err) {
      log("warn", "Telos freshness module not available", { error: String(err) })
    }
  }
  if (config.modules.hypotheses) {
    try {
      hypothesesModule = await import("./modules/hypotheses")
      if (hypothesesModule.start) await hypothesesModule.start()
      registerModule("hypotheses", hypothesesModule)
    } catch (err) {
      log("warn", "Hypotheses module not available", { error: String(err) })
    }
  }
  if (config.modules.upgrades) {
    try {
      upgradesModule = await import("./modules/upgrades")
      if (upgradesModule.start) await upgradesModule.start()
      registerModule("upgrades", upgradesModule)
    } catch (err) {
      log("warn", "Upgrades module not available", { error: String(err) })
    }
  }
  // Tab freshness — universal per-tab data-source freshness (always loaded, F-008).
  try {
    tabFreshnessModule = await import("./modules/tab-freshness")
    if (tabFreshnessModule.start) await tabFreshnessModule.start()
    registerModule("tab-freshness", tabFreshnessModule)
  } catch (err) {
    log("warn", "Tab freshness module not available", { error: String(err) })
  }
  // Global search + compact freshness summary (always loaded).
  try {
    searchModule = await import("./modules/search")
    if (searchModule.start) await searchModule.start({ enabledModules: config.modules })
    registerModule("search", searchModule)
  } catch (err) {
    log("warn", "Search module not available", { error: String(err) })
  }
  // Voice hub — gated on config.modules.voice (F-009).
  if (config.modules.voice) {
    try {
      voiceHubModule = await import("./modules/voice")
      if (voiceHubModule.start) await voiceHubModule.start()
      registerModule("voice-hub", voiceHubModule)
    } catch (err) {
      log("warn", "Voice hub module not available", { error: String(err) })
    }
  }
  if (config.modules.memory) {
    try {
      memoryModule = await import("./modules/memory")
      if (memoryModule.start) await memoryModule.start()
      registerModule("memory", memoryModule)
    } catch (err) {
      log("warn", "Memory module not available", { error: String(err) })
    }
  }
  if (config.modules.conduit) {
    try {
      conduitModule = await import("./modules/conduit")
      if (conduitModule.start) await conduitModule.start()
      registerModule("conduit", conduitModule)
    } catch (err) {
      log("warn", "Conduit module not available", { error: String(err) })
    }
  }
  try {
    menubarModule = await import("./modules/menubar")
    if (menubarModule.start) await menubarModule.start()
    registerModule("menubar", menubarModule)
  } catch (err) {
    log("warn", "Menubar module not available", { error: String(err) })
  }
  if (config.modules.books) {
    try {
      booksModule = await import("./modules/books")
      if (booksModule.start) await booksModule.start()
      registerModule("books", booksModule)
    } catch (err) {
      log("warn", "Books module not available", { error: String(err) })
    }
  }
  if (config.modules.synapse) {
    try {
      synapseModule = await import("./modules/synapse")
      if (synapseModule.start) await synapseModule.start()
      registerModule("synapse", synapseModule)
    } catch (err) {
      log("warn", "Synapse module not available", { error: String(err) })
    }
  }
  if (config.modules.ledger) {
    try {
      ledgerModule = await import("./modules/ledger")
      if (ledgerModule.start) await ledgerModule.start()
      registerModule("ledger", ledgerModule)
    } catch (err) {
      log("warn", "Ledger module not available", { error: String(err) })
    }
  }
  if (config.modules.projects) {
    try {
      projectsModule = await import("./modules/projects")
      if (projectsModule.start) await projectsModule.start()
      registerModule("projects", projectsModule)
    } catch (err) {
      log("warn", "Projects module not available", { error: String(err) })
    }
  }
  if (config.modules.gear) {
    try {
      assetsModule = await import("./modules/assets")
      if (assetsModule.start) await assetsModule.start()
      registerModule("assets", assetsModule)
    } catch (err) {
      log("warn", "Assets module not available", { error: String(err) })
    }
  }
  if (config.modules.atlas) {
    try {
      atlasModule = await import("./modules/atlas")
      if (atlasModule.start) await atlasModule.start()
      registerModule("atlas", atlasModule)
    } catch (err) {
      log("warn", "Atlas module not available", { error: String(err) })
    }
  }
  if (config.modules.threatmodel) {
    try {
      threatModelModule = await import("./modules/threatmodel")
      if (threatModelModule.start) await threatModelModule.start()
      registerModule("threatmodel", threatModelModule)
    } catch (err) {
      log("warn", "ThreatModel module not available", { error: String(err) })
    }
  }
  if (config.modules.usage) {
    try {
      usageModule = await import("./modules/usage")
      if (usageModule.start) await usageModule.start()
      registerModule("usage", usageModule)
    } catch (err) {
      log("warn", "Usage module not available", { error: String(err) })
    }
  }
  if (config.modules.bunker) {
    try {
      bunkerModule = await import("./modules/bunker")
      registerModule("bunker", bunkerModule)
    } catch (err) {
      log("warn", "Bunker module not available", { error: String(err) })
    }
  }
  try {
    doctorModule = await import("./modules/doctor")
    if (doctorModule.start) await doctorModule.start()
    registerModule("doctor", doctorModule)
  } catch (err) {
    log("warn", "Doctor module not available", { error: String(err) })
  }
  if (config.modules.hermes) {
    try {
      hermesModule = await import("./modules/hermes")
      if (hermesModule.start) await hermesModule.start()
      registerModule("hermes", hermesModule)
    } catch (err) {
      log("warn", "Hermes module not available", { error: String(err) })
    }
  }
  if (config.modules.algorithm) {
    try {
      algorithmTabModule = await import("./modules/algorithm-tab")
      if (algorithmTabModule.start) await algorithmTabModule.start()
      registerModule("algorithm-tab", algorithmTabModule)
    } catch (err) {
      log("warn", "AlgorithmTab module not available", { error: String(err) })
    }
  }
  if (config.modules.evals) {
    try {
      evalsModule = await import("./modules/evals")
      registerModule("evals", evalsModule)
    } catch (err) {
      log("warn", "Evals module not available", { error: String(err) })
    }
  }
  if (config.modules.services !== false) {
    try {
      servicesModule = await import("./modules/services")
      if (servicesModule.start) await servicesModule.start()
      registerModule("services", servicesModule)
    } catch (err) {
      log("warn", "Services module not available", { error: String(err) })
    }
  }
  if (config.modules.xlikes !== false) {
    try {
      xLikesModule = await import("./modules/x-likes")
      if (xLikesModule.start) await xLikesModule.start()
      registerModule("x-likes", xLikesModule)
    } catch (err) {
      log("warn", "X Likes module not available", { error: String(err) })
    }
  }
  if (config.modules.travel !== false) {
    try {
      travelModule = await import("./modules/travel")
      if (travelModule.start) await travelModule.start()
      registerModule("travel", travelModule)
    } catch (err) {
      log("warn", "Travel module not available", { error: String(err) })
    }
  }
  if (config.modules.anatomy !== false) {
    try {
      anatomyModule = await import("./modules/anatomy")
      if (anatomyModule.start) await anatomyModule.start()
      registerModule("anatomy", anatomyModule)
    } catch (err) {
      log("warn", "Anatomy module not available", { error: String(err) })
    }
  }
  if (config.modules.harness !== false) {
    try {
      harnessModule = await import("./modules/harness")
      if (harnessModule.start) await harnessModule.start()
      registerModule("harness", harnessModule)
    } catch (err) {
      log("warn", "Harness module not available", { error: String(err) })
    }
  }

  // ── Wave 1–2 Platform Modules ──

  if (config.modules.notifications) {
    try {
      notificationsModule = await import("./modules/notifications")
      if (notificationsModule.start) await notificationsModule.start()
      registerModule("notifications", notificationsModule)
    } catch (err) {
      log("warn", "Notifications module not available", { error: String(err) })
    }
  }
  if (config.modules.wishes) {
    try {
      wishesModule = await import("./modules/wishes")
      if (wishesModule.start) await wishesModule.start()
      registerModule("wishes", wishesModule)
    } catch (err) {
      log("warn", "Wishes module not available", { error: String(err) })
    }
  }
  if (config.modules.worklist) {
    try {
      worklistModule = await import("./modules/worklist")
      if (worklistModule.start) await worklistModule.start()
      registerModule("worklist", worklistModule)
    } catch (err) {
      log("warn", "Worklist module not available", { error: String(err) })
    }
  }
  if (config.modules.jobs) {
    try {
      jobsModule = await import("./modules/jobs")
      if (jobsModule.start) await jobsModule.start()
      registerModule("jobs", jobsModule)
    } catch (err) {
      log("warn", "Jobs module not available", { error: String(err) })
    }
  }
  if (config.modules.traffic) {
    try {
      trafficModule = await import("./modules/traffic")
      if (trafficModule.start) await trafficModule.start()
      registerModule("traffic", trafficModule)
    } catch (err) {
      log("warn", "Traffic module not available", { error: String(err) })
    }
  }
  if (config.modules.privacy) {
    try {
      privacyModule = await import("./modules/privacy")
      privacyModule.setRuntimeConfigProvider?.(() => ({
        modules: config.modules,
        mcp: config.mcp,
        notifications: config.notifications,
      }))
      if (privacyModule.start) await privacyModule.start()
      registerModule("privacy", privacyModule)
    } catch (err) {
      log("warn", "Privacy module not available", { error: String(err) })
    }
  }
  // Lightweight operational & security modules — always loaded
  try {
    securityMonitorModule = await import("./modules/security-monitor")
    if (securityMonitorModule.start) await securityMonitorModule.start()
    registerModule("security-monitor", securityMonitorModule)
  } catch (err) {
    log("warn", "Security monitor module not available", { error: String(err) })
  }
  try {
    opsEventsModule = await import("./modules/ops-events")
    if (opsEventsModule.start) await opsEventsModule.start()
    registerModule("ops-events", opsEventsModule)
  } catch (err) {
    log("warn", "Ops events module not available", { error: String(err) })
  }
  try {
    readinessModule = await import("./modules/readiness")
    if (readinessModule.start) await readinessModule.start()
    registerModule("readiness", readinessModule)
  } catch (err) {
    log("warn", "Readiness module not available", { error: String(err) })
  }
  if (config.modules.ask) {
    try {
      askModule = await import("./modules/ask")
      askModule.configureAskModule?.({ enabledModules: config.modules })
      if (askModule.start) await askModule.start()
      registerModule("ask", askModule)
    } catch (err) {
      log("warn", "Ask module not available", { error: String(err) })
    }
  }
  if (config.modules.approvals) {
    try {
      approvalsModule = await import("./modules/approvals")
      if (approvalsModule.start) await approvalsModule.start()
      registerModule("approvals", approvalsModule)
    } catch (err) {
      log("warn", "Approvals module not available", { error: String(err) })
    }
  }
  if (config.modules.dashboards) {
    try {
      dashboardsModule = await import("./modules/dashboards")
      if (dashboardsModule.start) await dashboardsModule.start()
      registerModule("dashboards", dashboardsModule)
    } catch (err) {
      log("warn", "Dashboards module not available", { error: String(err) })
    }
  }
  if (config.modules.automations) {
    try {
      automationsModule = await import("./modules/automations")
      if (automationsModule.start) await automationsModule.start()
      registerModule("automations", automationsModule)
    } catch (err) {
      log("warn", "Automations module not available", { error: String(err) })
    }
  }
  if (config.modules.workshop) {
    try {
      workshopModule = await import("./modules/workshop")
      if (workshopModule.start) await workshopModule.start()
      registerModule("workshop", workshopModule)
    } catch (err) {
      log("warn", "Workshop module not available", { error: String(err) })
    }
  }
  if (config.modules.mcp) {
    try {
      mcpServerModule = await import("./modules/mcp-server")
      if (mcpServerModule.start) {
        await mcpServerModule.start({
          enabledModules: config.modules,
          policy: config.mcp,
          port: config.port,
          rateLimiter: null, // Enforced centrally by pulse.ts rate-limiter without double counting
        })
      }
      registerModule("mcp", mcpServerModule)
    } catch (err) {
      log("warn", "MCP server module not available", { error: String(err) })
    }
  }
  // Mobile summary aggregator — always loaded lightweight
  try {
    mobileSummaryModule = await import("./modules/mobile-summary")
    if (mobileSummaryModule.start) {
      await mobileSummaryModule.start({
        enabledModules: () => config.modules,
        port: config.port,
      })
    }
    registerModule("mobile-summary", mobileSummaryModule)
  } catch (err) {
    log("warn", "Mobile summary module not available", { error: String(err) })
  }

  // Register all exported MCP tools & Operations from loaded modules into lib/operation-catalog.ts
  const registered = registerLoadedModuleCatalogs(loadedModules)
  log("info", "Registered module catalogs", {
    loadedModules: loadedModules.length,
    mcpTools: registered.mcpTools,
    operations: registered.operations,
  })
}

// ── Load Unified Config ──

async function loadPulseConfig(): Promise<PulseConfig> {
  const raw = await Bun.file(join(PULSE_DIR, "PULSE.toml")).text()
  const parsed = parseConfigToml(raw)
  const daemonConfig = await loadConfig(PULSE_DIR)

  const da = (parsed.da as PulseConfig["da"]) ?? { enabled: false }
  try {
    const daName = loadLifeosConfig().da.name
    if (daName) da.primary = daName
  } catch { /* LIFEOS_CONFIG.toml absent/invalid — keep PULSE.toml value */ }

  const userParsed = daemonConfig.userParsed
  const systemSyslog = (parsed.syslog as PulseConfig["syslog"]) ?? { enabled: false, port: 5514 }
  const userSyslog = userParsed?.syslog as PulseConfig["syslog"] | undefined

  const systemMcp = (parsed.mcp as PulseMcpConfig | undefined) ?? {}
  const userMcp = (userParsed?.mcp as PulseMcpConfig | undefined) ?? {}
  const mergedMcp: PulseMcpConfig = { ...systemMcp, ...userMcp }

  const systemNotif = (parsed.notifications as PulseNotificationsConfig | undefined) ?? {}
  const userNotif = (userParsed?.notifications as PulseNotificationsConfig | undefined) ?? {}
  const mergedNotif: PulseNotificationsConfig = {
    ...systemNotif,
    ...userNotif,
    quiet: {
      ...(systemNotif.quiet ?? {}),
      ...(userNotif.quiet ?? {}),
    },
  }

  return {
    port: (parsed.port as number) ?? parseInt(process.env.PULSE_PORT || "31337", 10),
    modules: resolveModules(parsed, userParsed),
    tls: (parsed.tls as PulseConfig["tls"]) ?? undefined,
    voice: (parsed.voice as PulseConfig["voice"]) ?? { enabled: true },
    imessage: (parsed.imessage as PulseConfig["imessage"]) ?? { enabled: false },
    observability: (parsed.observability as PulseConfig["observability"]) ?? { enabled: true },
    performance: (parsed.performance as PulseConfig["performance"]) ?? { enabled: true },
    syslog: userSyslog ? { ...systemSyslog, ...userSyslog } : systemSyslog,
    work: (parsed.work as PulseConfig["work"]) ?? { enabled: true },
    bunker: (parsed.bunker as PulseConfig["bunker"]) ?? { enabled: true },
    content: (parsed.content as PulseConfig["content"]) ?? { enabled: true },
    telos: (parsed.telos as PulseConfig["telos"]) ?? { enabled: true },
    hooks: (parsed.hooks as PulseConfig["hooks"]) ?? { enabled: true },
    mcp: mergedMcp,
    notifications: mergedNotif,
    da,
    worker: parsed.worker as PulseConfig["worker"],
    jobs: daemonConfig.jobs,
  }
}

// ── Constants ──

// Life surfaces served directly by observability.ts rather than by a module of
// their own, mapped to the module key that switches them off.
const LIFE_ROUTE_MODULES: Record<string, string> = {
  "/api/life/health": "health",
  "/api/life/finances": "finances",
  "/api/life/business": "business",
  "/api/life/growth": "growth",
  "/api/life/air": "air",
}

const STATE_PATH = join(PULSE_DIR, "state", "state.json")
const PID_PATH = join(PULSE_DIR, "state", "pulse.pid")
const MAX_FAILURES = 3
const FAILURE_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000
const MAX_SLEEP_MS = 60_000
const MIN_SLEEP_MS = 1_000
const BACKGROUND_TICK_INTERVAL_MS = 60_000
const LARGE_RESPONSE_BYTES = 1_048_576
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"])
const EXTRA_PROBE_PATH_RE = /(?:^|\/)phpinfo(?:\/|$|\.)/i

// ── Route & Guard Helpers ──

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function isScannerProbePath(pathname: string): boolean {
  return isProbePath(pathname) || EXTRA_PROBE_PATH_RE.test(pathname)
}

export function resolveRateLimitGroup(method: string, pathname: string): RateLimitGroup | null {
  const clean = pathname.replace(/\/+$/, "") || "/"
  const upper = method.toUpperCase()
  if (clean === "/api/search") return "search"
  if (clean === "/api/ask/stream") return "ai-regenerate"
  if (clean === "/mcp") return "mcp"
  if (matchesPrefix(clean, "/api/workshop")) return "workshop"
  if (/^\/api\/.+\/refresh$/.test(clean)) return "refresh"
  if (MUTATING_METHODS.has(upper)) return "mutations"
  return null
}

function escapeHtmlAttr(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

// ── 6-Theme Error HTML Pages (F-012) ──
// Six canonical themes matching Observability/src/app/globals.css & theme.ts,
// default light-green (#f0f5ec), weights 400/500 only, >= 12px text, 1px hairline
// borders, 10px radius, zero shadows, storage key `shell-theme` (no legacy key).

const SIX_THEME_CSS =
  `:root,html[data-theme="light-green"]{color-scheme:light;--ground:#f0f5ec;--surface-1:#e9f0e4;--line-2:#cad1c8;--line-3:#b5bcb3;--ink-1:#1e2b22;--ink-2:#4d5a50;--accent:#0e768e;--primary-soft:rgba(14,118,142,.10)}` +
  `html[data-theme="dark"]{color-scheme:dark;--ground:#111111;--surface-1:#161616;--line-2:#393835;--line-3:#4f4d49;--ink-1:#f0e8d8;--ink-2:#98a8b3;--accent:#3fb2c9;--primary-soft:rgba(63,178,201,.13)}` +
  `html[data-theme="light"]{color-scheme:light;--ground:#fff7ed;--surface-1:#f8f0e6;--line-2:#d8d1c9;--line-3:#c3bcb5;--ink-1:#292524;--ink-2:#57534e;--accent:#9a5800;--primary-soft:rgba(154,88,0,.10)}` +
  `html[data-theme="light-pink"]{color-scheme:light;--ground:#fcf2f5;--surface-1:#f5ebee;--line-2:#d7ccd0;--line-3:#c2b7bb;--ink-1:#2c2127;--ink-2:#5e4f57;--accent:#8e3563;--primary-soft:rgba(142,53,99,.10)}` +
  `html[data-theme="paper"]{color-scheme:dark;--ground:#191919;--surface-1:#202020;--line-2:#3d3d3d;--line-3:#525151;--ink-1:#e3e2e0;--ink-2:#9b9b9b;--accent:#ebebea;--primary-soft:rgba(255,255,255,.08)}` +
  `html[data-theme="paper-light"]{color-scheme:light;--ground:#ffffff;--surface-1:#f7f7f7;--line-2:#d8d8d8;--line-3:#c2c2c2;--ink-1:#252525;--ink-2:#6b6b6b;--accent:#191919;--primary-soft:rgba(25,25,25,.07)}` +
  `body{font:400 15px/1.6 system-ui,-apple-system,sans-serif;background:var(--ground);color:var(--ink-1);padding:3rem 1.25rem;max-width:48rem;margin:0 auto}` +
  `.card{background:var(--ground);border:1px solid var(--line-2);border-radius:10px;padding:1.5rem}` +
  `h1{font-weight:500;font-size:26px;line-height:1.25;margin:0 0 0.75rem;color:var(--ink-1)}` +
  `p{font-weight:400;font-size:14px;color:var(--ink-2);margin:0.65rem 0}` +
  `.badge{display:inline-block;font:400 12px/1.4 ui-monospace,monospace;padding:2px 8px;border:1px solid var(--line-2);border-radius:10px;color:var(--ink-1);background:var(--surface-1);margin-bottom:0.75rem}` +
  `code{font:400 12px/1.5 ui-monospace,monospace;background:var(--surface-1);border:1px solid var(--line-2);border-radius:6px;padding:1px 5px;color:var(--ink-1)}` +
  `pre{font:400 12px/1.6 ui-monospace,monospace;background:var(--surface-1);border:1px solid var(--line-2);border-radius:10px;padding:1rem;overflow-x:auto;color:var(--ink-1)}` +
  `a{color:var(--ink-1);text-decoration-color:var(--line-3);text-underline-offset:3px}` +
  `.theme-switch{position:fixed;top:16px;right:16px;z-index:100;display:flex;gap:6px;background:var(--ground);border:1px solid var(--line-2);border-radius:10px;padding:4px}` +
  `.theme-swatch{width:26px;height:26px;padding:3px;border:1px solid transparent;border-radius:50%;background:transparent;cursor:pointer}` +
  `.theme-swatch:hover{border-color:var(--line-3)}` +
  `.theme-swatch.active{border-color:var(--accent);background:var(--primary-soft)}` +
  `.theme-swatch::before{content:"";display:block;width:100%;height:100%;border-radius:50%;background:conic-gradient(var(--swatch-ground) 0deg 180deg,var(--swatch-accent) 180deg 360deg)}` +
  `.swatch-light-green{--swatch-ground:#f0f5ec;--swatch-accent:#0e768e}` +
  `.swatch-dark{--swatch-ground:#111111;--swatch-accent:#3fb2c9}` +
  `.swatch-light{--swatch-ground:#fff7ed;--swatch-accent:#9a5800}` +
  `.swatch-light-pink{--swatch-ground:#fcf2f5;--swatch-accent:#8e3563}` +
  `.swatch-paper{--swatch-ground:#191919;--swatch-accent:#ebebea}` +
  `.swatch-paper-light{--swatch-ground:#ffffff;--swatch-accent:#191919}`

const SIX_THEME_PREPAINT =
  `(function(){try{var v=["light-green","dark","light","light-pink","paper","paper-light"];var raw=localStorage.getItem("shell-theme");var t=raw&&v.indexOf(raw)!==-1?raw:"light-green";var isDark=t==="dark"||t==="paper";var d=document.documentElement;d.setAttribute("data-theme",t);d.style.colorScheme=isDark?"dark":"light";}catch(e){}})()`

const SIX_THEME_CONTROLS =
  `<div class="theme-switch" role="group" aria-label="Tema">` +
  `<button type="button" class="theme-swatch swatch-light-green" data-theme-choice="light-green" aria-label="Lys grønn" title="Lys grønn"></button>` +
  `<button type="button" class="theme-swatch swatch-dark" data-theme-choice="dark" aria-label="Mørk" title="Mørk"></button>` +
  `<button type="button" class="theme-swatch swatch-light" data-theme-choice="light" aria-label="Lys gul" title="Lys gul"></button>` +
  `<button type="button" class="theme-swatch swatch-light-pink" data-theme-choice="light-pink" aria-label="Lys rosa" title="Lys rosa"></button>` +
  `<button type="button" class="theme-swatch swatch-paper" data-theme-choice="paper" aria-label="Papir" title="Papir"></button>` +
  `<button type="button" class="theme-swatch swatch-paper-light" data-theme-choice="paper-light" aria-label="Lys papir" title="Lys papir"></button>` +
  `</div>`

const SIX_THEME_RUNTIME_SCRIPT =
  `(function(){var K="shell-theme",LK="shell-light-theme";function apply(t){var isDark=t==="dark"||t==="paper";document.documentElement.setAttribute("data-theme",t);document.documentElement.style.colorScheme=isDark?"dark":"light";document.querySelectorAll(".theme-swatch").forEach(function(b){b.classList.toggle("active",b.dataset.themeChoice===t);});}document.querySelectorAll(".theme-swatch").forEach(function(b){b.addEventListener("click",function(){var t=b.dataset.themeChoice;try{localStorage.setItem(K,t);if(t!=="dark"&&t!=="paper")localStorage.setItem(LK,t);}catch(e){}apply(t);});});apply(document.documentElement.getAttribute("data-theme")||"light-green");})();`

function sha256CspHash(source: string): string {
  return `sha256-${createHash("sha256").update(source, "utf8").digest("base64")}`
}

export const ERROR_PAGE_SCRIPT_HASHES: readonly string[] = [
  sha256CspHash(SIX_THEME_PREPAINT),
  sha256CspHash(SIX_THEME_RUNTIME_SCRIPT),
]

const ANATOMY_COMPAT_ASSET_PREFIX_RE = /^\/(?:anatomy-assets|[a-z0-9-]+-assets\/anatomy-atlas)\//

function isAnatomyAssetPath(pathname: string): boolean {
  if (pathname.startsWith("/anatomy-assets/")) return true
  const rawEnv = process.env.LIFEOS_ANATOMY_ASSET_PREFIX?.trim()
  if (rawEnv && rawEnv.length > 1) {
    const normalized = rawEnv.startsWith("/") ? rawEnv : `/${rawEnv}`
    const prefix = normalized.endsWith("/") ? normalized : `${normalized}/`
    if (prefix.length > 2 && pathname.startsWith(prefix)) return true
  }
  return ANATOMY_COMPAT_ASSET_PREFIX_RE.test(pathname)
}

export function renderMissingBuildHtml(cmd: string): string {
  const safeCmd = escapeHtmlAttr(cmd)
  return (
    `<!doctype html><html lang="no" data-theme="light-green"><head>` +
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Pulse — dashboard-bygg mangler</title>` +
    `<script>${SIX_THEME_PREPAINT}</script>` +
    `<style>${SIX_THEME_CSS}</style></head><body>` +
    SIX_THEME_CONTROLS +
    `<main class="card">` +
    `<div class="badge">503 · Service Unavailable</div>` +
    `<h1>Pulse kjører, men dashboard-bygget mangler</h1>` +
    `<p>Serveren og API-ene er oppe, men den statiske Next.js-eksporten i <code>Observability/out/</code> finnes ikke ennå.</p>` +
    `<p>Bygg grensesnittet på nytt:</p><pre>${safeCmd}</pre>` +
    `<p>Last siden på nytt når bygget er ferdig — omstart av Pulse er ikke nødvendig.</p>` +
    `<p><a href="/healthz">/healthz</a> viser full status for alle delsystemer.</p>` +
    `</main>` +
    `<script>${SIX_THEME_RUNTIME_SCRIPT}</script>` +
    `</body></html>`
  )
}

export function renderForbiddenHtml(code: string, message: string): string {
  const safeCode = escapeHtmlAttr(code)
  const safeMsg = escapeHtmlAttr(message)
  return (
    `<!doctype html><html lang="no" data-theme="light-green"><head>` +
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>403 — Ingen tilgang</title>` +
    `<script>${SIX_THEME_PREPAINT}</script>` +
    `<style>${SIX_THEME_CSS}</style></head><body>` +
    SIX_THEME_CONTROLS +
    `<main class="card">` +
    `<div class="badge">403 · ${safeCode}</div>` +
    `<h1>Ingen tilgang</h1>` +
    `<p>${safeMsg}</p>` +
    `<p>Kontroller at du aksesserer LifeOS via lokal loopback eller godkjent Tailnet-økt.</p>` +
    `</main>` +
    `<script>${SIX_THEME_RUNTIME_SCRIPT}</script>` +
    `</body></html>`
  )
}

function buildForbiddenResponse(req: Request, pathname: string, code: string, message: string): Response {
  const isApi =
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/hooks/")
  const accept = (req.headers.get("accept") ?? "").toLowerCase()
  if (!isApi && accept.includes("text/html")) {
    return new Response(renderForbiddenHtml(code, message), {
      status: 403,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
      },
    })
  }
  return errorResponse(403, code, message)
}

// ── Supervisor: restart crashed subsystems without killing the process ──

async function supervise(name: string, fn: () => Promise<void>, shuttingDown: () => boolean) {
  while (!shuttingDown()) {
    try {
      await fn()
      if (!shuttingDown()) {
        log("info", `${name} exited cleanly, restarting in 10s`)
        await Bun.sleep(10_000)
      }
    } catch (err) {
      if (shuttingDown()) return
      log("error", `${name} crashed, restarting in 30s`, { error: String(err) })
      await Bun.sleep(30_000)
    }
  }
}

// ── Compute next due time ──

function msUntilNextDue(jobs: PulseConfig["jobs"], _state: DaemonState): number {
  const now = new Date()
  for (let offset = 1; offset <= 60; offset++) {
    const future = new Date(now.getTime() + offset * 60_000)
    for (const job of jobs) {
      if (!job.enabled) continue
      try {
        if (matchesCron(job.schedule, future)) return offset * 60_000
      } catch {
        // Unusable schedules are already reported at load time
      }
    }
  }
  return MAX_SLEEP_MS
}

// ── Unified Health Response (F-011) ──

function dashboardDir(config: PulseConfig): string {
  const dir = config.observability?.dashboard_dir ?? "Observability/out"
  return dir.startsWith("/") ? dir : join(PULSE_DIR, dir)
}

export function dashboardHealth(config: PulseConfig): { status: "ok" | "missing"; indexPath: string } {
  const indexPath = join(dashboardDir(config), "index.html")
  return { status: existsSync(indexPath) ? "ok" : "missing", indexPath }
}

function invokeModuleHealth(name: string, mod: any): { hasHealth: boolean; value?: unknown } {
  if (!mod || typeof mod !== "object") return { hasHealth: false }
  const candidateFns = [
    mod.health,
    mod.voiceHealth,
    mod.observabilityHealth,
    mod.performanceHealth,
    mod.imessageHealth,
    mod.assistantHealth,
    mod.wikiHealth,
    mod.siriHealth,
  ]
  for (const fn of candidateFns) {
    if (typeof fn === "function") {
      try {
        return { hasHealth: true, value: fn() }
      } catch (err) {
        return {
          hasHealth: true,
          value: { status: "error", module: name, error: String(err) },
        }
      }
    }
  }
  return { hasHealth: false }
}

export function buildHealthResponse(
  state: DaemonState,
  config: PulseConfig,
  modules: readonly LoadedModuleEntry[] = loadedModules,
  dashHealthFn: (cfg: PulseConfig) => { status: "ok" | "missing"; indexPath: string } = dashboardHealth,
): Response {
  const subsystems: Record<string, unknown> = {}

  // Cron jobs
  subsystems.cron = {
    status: "ok",
    jobs: Object.entries(state.jobs).map(([name, s]) => ({
      name,
      lastRun: new Date(s.lastRun).toISOString(),
      agoMs: Date.now() - s.lastRun,
      result: s.lastResult,
      failures: s.consecutiveFailures,
    })),
  }

  // Hooks
  if (config.hooks?.enabled !== false) {
    subsystems.hooks = hooksHealth()
  }

  // Unified module registry health (F-011): report every loaded module that implements health()
  for (const { name, mod } of modules) {
    if (Object.prototype.hasOwnProperty.call(subsystems, name)) continue
    const res = invokeModuleHealth(name, mod)
    if (res.hasHealth) {
      subsystems[name] = res.value
    }
  }

  // Dashboard assets (content-liveness, not just process-liveness)
  const dash = dashHealthFn(config)
  subsystems.dashboard = dash

  const reasons: string[] = []
  if (dash.status === "missing") {
    reasons.push(`dashboard build missing: ${dash.indexPath} — run: cd ${PULSE_DIR}/Observability && bun install && bun run build`)
  }
  const enabledJobNames = new Set(config.jobs.filter((j) => j.enabled).map((j) => j.name))
  for (const [name, s] of Object.entries(state.jobs)) {
    if (!enabledJobNames.has(name)) continue
    if (s.consecutiveFailures >= MAX_FAILURES) reasons.push(`job ${name}: ${s.consecutiveFailures} consecutive failures`)
  }
  const status = reasons.length === 0 ? "ok" : "degraded"
  const httpStatus = dash.status === "missing" ? 503 : 200

  return Response.json(
    {
      status,
      reasons,
      service: "pulse",
      pid: process.pid,
      port: config.port,
      startedAt: new Date(state.startedAt).toISOString(),
      uptime: Math.round((Date.now() - state.startedAt) / 1000),
      subsystems,
    },
    { status: httpStatus },
  )
}

// ── Testable Global HTTP Pipeline (F-004, F-005, F-012, F-016, F-134, F-140..F-142) ──

export interface PulseModulesMap {
  voiceModule?: any
  observabilityModule?: any
  wikiModule?: any
  docsPortalModule?: any
  siriModule?: any
  imessageModule?: any
  assistantModule?: any
  performanceModule?: any
  syslogModule?: any
  workModule?: any
  localIntelligenceModule?: any
  telosModule?: any
  tabFreshnessModule?: any
  hypothesesModule?: any
  upgradesModule?: any
  memoryModule?: any
  conduitModule?: any
  menubarModule?: any
  booksModule?: any
  synapseModule?: any
  ledgerModule?: any
  projectsModule?: any
  assetsModule?: any
  atlasModule?: any
  threatModelModule?: any
  usageModule?: any
  bunkerModule?: any
  contentModule?: any
  doctorModule?: any
  algorithmTabModule?: any
  evalsModule?: any
  hermesModule?: any
  searchModule?: any
  voiceHubModule?: any
  servicesModule?: any
  xLikesModule?: any
  travelModule?: any
  anatomyModule?: any
  harnessModule?: any
  wishesModule?: any
  worklistModule?: any
  notificationsModule?: any
  jobsModule?: any
  trafficModule?: any
  privacyModule?: any
  securityMonitorModule?: any
  opsEventsModule?: any
  readinessModule?: any
  askModule?: any
  approvalsModule?: any
  dashboardsModule?: any
  automationsModule?: any
  workshopModule?: any
  mcpServerModule?: any
  mobileSummaryModule?: any
}

export interface PulseFetchDeps {
  config: PulseConfig
  state: DaemonState
  bindAll?: boolean
  loadedModules?: readonly LoadedModuleEntry[]
  rateLimiter?: RateLimiter
  stateDir?: string
  slowHttpMs?: number
  modules?: PulseModulesMap
  handleHooks?: (req: Request, pathname: string) => Promise<Response | null>
  exportPdfHandler?: (req: Request, opts?: HandleExportPdfOptions) => Promise<Response>
  dashboardHealthFn?: (config: PulseConfig) => { status: "ok" | "missing"; indexPath: string }
  recordSecuritySignalFn?: (kind: SecuritySignalKind, opts?: { count?: number; now?: Date; stateDir?: string }) => void
  recordTrafficEventFn?: (input: RecordTrafficInput, opts?: RecordTrafficOptions) => boolean
  logOpsEventFn?: typeof logOpsEvent
}

function buildModuleDisabledResponse(moduleKey: string): Response {
  return errorResponse(404, "module_disabled", `Module '${moduleKey}' is disabled.`, {
    module: moduleKey,
  })
}

async function callWithHeadFallback(
  req: Request,
  isHead: boolean,
  invoke: (r: Request) => Promise<Response | null> | Response | null,
  allowHeadToGetFallback = true,
): Promise<Response | null> {
  const first = await invoke(req)
  if (!isHead || !allowHeadToGetFallback) return first
  if (first !== null && first.status !== 405) return first
  // HTTP GET is read-only; if a legacy module only handles GET and returned null or 405 for HEAD,
  // execute its GET path and let the post-response wrapper strip the body while preserving headers.
  const getReq = new Request(req.url, { method: "GET", headers: req.headers })
  const second = await invoke(getReq)
  return second ?? first
}

export function createPulseFetchHandler(deps: PulseFetchDeps): (req: Request) => Promise<Response> {
  const { config, state } = deps
  const bindAll = deps.bindAll ?? false
  const rateLimiter = deps.rateLimiter ?? createRateLimiter()
  const stateDir = deps.stateDir
  const modulesRegistry = deps.loadedModules ?? loadedModules
  const m: PulseModulesMap = deps.modules ?? {
    voiceModule,
    observabilityModule,
    wikiModule,
    docsPortalModule,
    siriModule,
    imessageModule,
    assistantModule,
    performanceModule,
    syslogModule,
    workModule,
    localIntelligenceModule,
    telosModule,
    tabFreshnessModule,
    hypothesesModule,
    upgradesModule,
    memoryModule,
    conduitModule,
    menubarModule,
    booksModule,
    synapseModule,
    ledgerModule,
    projectsModule,
    assetsModule,
    atlasModule,
    threatModelModule,
    usageModule,
    bunkerModule,
    contentModule,
    doctorModule,
    algorithmTabModule,
    evalsModule,
    hermesModule,
    searchModule,
    voiceHubModule,
    servicesModule,
    xLikesModule,
    travelModule,
    anatomyModule,
    harnessModule,
    wishesModule,
    worklistModule,
    notificationsModule,
    jobsModule,
    trafficModule,
    privacyModule,
    securityMonitorModule,
    opsEventsModule,
    readinessModule,
    askModule,
    approvalsModule,
    dashboardsModule,
    automationsModule,
    workshopModule,
    mcpServerModule,
    mobileSummaryModule,
  }

  const handleHooksFn = deps.handleHooks ?? handleHooksRequestAsync
  const exportPdfFn = deps.exportPdfHandler ?? handleExportPdfRequest
  const dashHealthFn = deps.dashboardHealthFn ?? dashboardHealth
  const recordSignalFn = deps.recordSecuritySignalFn ?? recordSecuritySignal
  const recordTrafficFn = deps.recordTrafficEventFn ?? recordTrafficEvent
  const logOpsFn = deps.logOpsEventFn ?? logOpsEvent

  return async function pulseFetch(req: Request): Promise<Response> {
    const startedAt = performance.now()
    const url = new URL(req.url)
    const pathname = url.pathname
    const origMethod = req.method.toUpperCase()
    const isHead = origMethod === "HEAD"
    const isApi =
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      pathname === "/mcp" ||
      pathname.startsWith("/mcp/")

    let response: Response
    let responseScriptHashes: string[] | undefined

    try {
      response = await routeRequest()
    } catch (err) {
      log("error", "Unhandled Pulse HTTP error", {
        route: normalizeRoutePattern(pathname),
        method: origMethod,
        error: String(err),
      })
      response = errorResponse(500, "internal_error", "Internal server error.")
    }

    // ── Post-response wrapper (F-004, F-140, F-141, F-142) ──
    let secured = applySecurityHeaders(response, {
      pathname,
      isApi,
      scriptHashes: responseScriptHashes,
    })

    // Enforce empty body on HEAD while preserving exact headers & status
    if (isHead && secured.body !== null) {
      try { await secured.body.cancel() } catch {}
      secured = new Response(null, {
        status: secured.status,
        statusText: secured.statusText,
        headers: secured.headers,
      })
    }

    const durationMs = performance.now() - startedAt
    const slowThreshold = deps.slowHttpMs ?? Number(process.env.LIFEOS_SLOW_HTTP_MS || 1000)
    const normalizedPath = normalizeRoutePattern(pathname)

    // Log slow requests with normalized path only — NEVER query strings (F-140).
    // Routes in SLOW_LOG_EXEMPT wait on purpose (bounded) and would only add noise.
    if (
      Number.isFinite(slowThreshold) &&
      slowThreshold >= 0 &&
      durationMs > slowThreshold &&
      !SLOW_LOG_EXEMPT.has(normalizedPath)
    ) {
      logOpsFn({
        eventType: "http.slow",
        category: "http",
        severity: "warn",
        actor: resolveActor(req).id,
        route: normalizedPath,
        durationMs: Math.round(durationMs),
        detail: {
          method: origMethod,
          status: secured.status,
        },
        stateDir,
      })
    }

    // Security signals for 5xx and >1 MB responses (F-142)
    if (secured.status >= 500) {
      recordSignalFn("server_error", { stateDir })
    }
    const contentLengthRaw = secured.headers.get("content-length")
    const contentLength = contentLengthRaw !== null ? Number(contentLengthRaw) : NaN
    if (Number.isFinite(contentLength) && contentLength > LARGE_RESPONSE_BYTES) {
      recordSignalFn("large_response", { stateDir })
    }

    // Async privacy-preserving traffic recording without IP, query strings, or cookies (F-141)
    if (config.modules.traffic !== false) {
      const actorId = resolveActor(req).id
      const finalStatus = secured.status
      const bytesOut = Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null
      queueMicrotask(() => {
        try {
          recordTrafficFn(
            {
              method: origMethod,
              path: normalizedPath,
              status: finalStatus,
              durationMs: Math.round(durationMs),
              bytesOut,
              visitorIdentity: actorId,
            },
            { stateDir },
          )
        } catch {
          // Telemetry must never break request handling
        }
      })
    }

    return secured

    async function routeRequest(): Promise<Response> {
      // 1. Security guards, for every route: the address, whose browser it is, and which page is asking (F-012, F-142)
      const refuse = (signal: SecuritySignalKind, code: string, message: string, detail: { reason: string; page?: string }): Response => {
        recordSignalFn(signal, { stateDir })
        // A page can send thousands of these. All are refused and counted, but the log takes sixty a minute for each reason.
        if (rateLimiter.check("refused", detail.reason).allowed) {
          logOpsFn({
            eventType: "security.denied",
            category: "security",
            severity: "warn",
            route: normalizeRoutePattern(pathname),
            detail,
            stateDir,
          })
        }
        const forbidden = buildForbiddenResponse(req, pathname, code, message)
        if ((forbidden.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
          responseScriptHashes = [...ERROR_PAGE_SCRIPT_HASHES]
        }
        return forbidden
      }

      if (!bindAll && !isLoopbackHostHeader(req.headers.get("host"), config.port)) {
        return refuse("denied_host", "host_denied", "Adgang avslått: ikke-loopback Host-header.", { reason: "denied_host" })
      }
      if (tailnetDenial(req.headers)) {
        return refuse("denied_tailnet", "tailnet_denied", "Adgang avslått: Tailnet-tilgang er ikke tillatt.", { reason: "denied_tailnet" })
      }
      const foreignPage = foreignPageDenial(req, pathname, config.port)
      if (foreignPage) {
        const page = (req.headers.get("origin") ?? req.headers.get("sec-fetch-site") ?? "").slice(0, 200)
        return refuse("denied_host", "foreign_page", foreignPage, { reason: "foreign_page", page })
      }

      // 2. Scanner probe paths (/.env, /.git/, /wp-admin, /phpinfo, etc.)
      if (isScannerProbePath(pathname)) {
        recordSignalFn("probe_path", { stateDir })
        return errorResponse(404, "not_found", "Not found.")
      }

      // 3. /robots.txt (GET & HEAD, no cookies/session, F-016)
      if ((origMethod === "GET" || origMethod === "HEAD") && pathname === "/robots.txt") {
        return robotsTxtResponse(origMethod)
      }

      // 4. Server-enforced Read-Only Mode API & Guard (F-134)
      if (pathname === "/api/system/readonly") {
        if (origMethod === "GET" || origMethod === "HEAD") {
          return Response.json(getReadOnlyState(), {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
          })
        }
        if (origMethod === "POST") {
          const actor = resolveActor(req)
          if (!actor.interactiveBrowser || !actor.isManager) {
            logOpsFn({
              eventType: "security.denied",
              actor: actor.id,
              route: "/api/system/readonly",
              detail: { reason: actor.isManager ? "not_a_browser" : "not_a_manager" },
              stateDir,
            })
            return errorResponse(
              403,
              "interactive_session_required",
              "Endring av lesemodus krever en interaktiv nettleserøkt.",
            )
          }
          const parsed = await readJsonBodyWithLimit<{ enabled?: unknown; minutes?: unknown }>(req, 16 * 1024)
          if (!parsed.ok) return parsed.response
          if (typeof parsed.data?.enabled !== "boolean") {
            return errorResponse(400, "invalid_payload", "Feltet 'enabled' (boolean) er påkrevd.")
          }
          if (parsed.data.enabled) {
            const minutes = typeof parsed.data.minutes === "number" ? parsed.data.minutes : undefined
            const nextState = enableReadOnly(minutes, actor.id)
            logOpsFn({
              eventType: "readonly.enabled",
              category: "system",
              severity: "info",
              actor: actor.id,
              route: "/api/system/readonly",
              detail: {
                minutes: minutes ?? 30,
                expiresAt: nextState.expiresAt,
              },
              stateDir,
            })
            return Response.json(nextState, {
              status: 200,
              headers: { "Cache-Control": "private, no-store" },
            })
          }
          if (getReadOnlyState().permanent) {
            return errorResponse(
              409,
              "readonly_permanent",
              "Lesemodus er permanent aktivert via miljøvariabelen LIFEOS_READ_ONLY.",
            )
          }
          const nextState = disableReadOnly(actor.id)
          logOpsFn({
            eventType: "readonly.disabled",
            category: "system",
            severity: "info",
            actor: actor.id,
            route: "/api/system/readonly",
            stateDir,
          })
          return Response.json(nextState, {
            status: 200,
            headers: { "Cache-Control": "private, no-store" },
          })
        }
        return errorResponse(405, "method_not_allowed", "Method not allowed.")
      }

      const readOnlyBlocked = checkReadOnlyBlock(origMethod, pathname)
      if (readOnlyBlocked) return readOnlyBlocked

      // 5. Rate-limiter per route group (F-005)
      const rlGroup = resolveRateLimitGroup(origMethod, pathname)
      if (rlGroup) {
        const actorKey = resolveActor(req).id
        const rl = rateLimiter.check(rlGroup, actorKey)
        if (!rl.allowed) {
          recordSignalFn("rate_limited", { stateDir })
          logOpsFn({
            eventType: "security.rate_limited",
            category: "security",
            severity: "warn",
            actor: actorKey,
            route: normalizeRoutePattern(pathname),
            detail: { group: rlGroup, retryAfterSec: rl.retryAfterSec },
            stateDir,
          })
          return rateLimitResponse(rl.retryAfterSec)
        }
      }

      // 6. Core Health & Config Endpoints
      if ((origMethod === "GET" || origMethod === "HEAD") && (pathname === "/api/pulse/health" || pathname === "/healthz")) {
        return buildHealthResponse(state, config, modulesRegistry, dashHealthFn)
      }

      if ((origMethod === "GET" || origMethod === "HEAD") && pathname === "/api/config/modules") {
        return Response.json({ modules: config.modules })
      }

      // ── Wave 1–2 Platform Endpoints ──

      // MCP Streamable HTTP & Operations Gateway (/mcp, /api/operations)
      if (pathname === "/mcp" || pathname === "/api/operations") {
        if (!config.modules.mcp) return buildModuleDisabledResponse("mcp")
        if (m.mcpServerModule) {
          const resp = await m.mcpServerModule.handleRequest(req, pathname, {
            enabledModules: config.modules,
            policy: config.mcp,
            port: config.port,
            rateLimiter: null,
          })
          if (resp) return resp
        }
        return buildModuleDisabledResponse("mcp")
      }

      // Mobile summary aggregator (/api/mobile/summary)
      if (pathname === "/api/mobile/summary") {
        if (m.mobileSummaryModule) {
          const resp = await m.mobileSummaryModule.handleRequest(req, pathname, {
            enabledModules: () => config.modules,
            port: config.port,
          })
          if (resp) return resp
        }
      }

      // Wishes (/api/wishes, /api/wishes/*)
      if (matchesPrefix(pathname, "/api/wishes")) {
        if (!config.modules.wishes) return buildModuleDisabledResponse("wishes")
        if (m.wishesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.wishesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("wishes")
      }

      // Worklist (/api/worklist, /api/worklist/*)
      if (matchesPrefix(pathname, "/api/worklist")) {
        if (!config.modules.worklist) return buildModuleDisabledResponse("worklist")
        if (m.worklistModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.worklistModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("worklist")
      }

      // Notifications (/api/notifications, /api/notifications/*)
      if (matchesPrefix(pathname, "/api/notifications")) {
        if (!config.modules.notifications) return buildModuleDisabledResponse("notifications")
        if (m.notificationsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.notificationsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("notifications")
      }

      // Scheduled Jobs (/api/scheduled, /api/jobs, /api/jobs/*)
      if (pathname === "/api/scheduled" || matchesPrefix(pathname, "/api/jobs")) {
        if (!config.modules.jobs) return buildModuleDisabledResponse("jobs")
        if (m.jobsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.jobsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("jobs")
      }

      // Traffic Telemetry (/api/traffic, /api/traffic/*)
      if (matchesPrefix(pathname, "/api/traffic")) {
        if (!config.modules.traffic) return buildModuleDisabledResponse("traffic")
        if (m.trafficModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.trafficModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("traffic")
      }

      // Privacy & Dynamic Transparency (/api/system/transparency, /api/privacy/*)
      if (pathname === "/api/system/transparency" || matchesPrefix(pathname, "/api/privacy")) {
        if (!config.modules.privacy) return buildModuleDisabledResponse("privacy")
        if (m.privacyModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.privacyModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("privacy")
      }

      // Security Monitor (/api/security/signals, /api/security/audit, /api/security/status)
      // Runs before observabilityModule, which handles /api/security & /api/security/hooks-detail.
      if (
        m.securityMonitorModule &&
        (pathname === "/api/security/signals" ||
          pathname === "/api/security/audit" ||
          pathname === "/api/security/status")
      ) {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.securityMonitorModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Ops Events (/api/ops/events, /api/ops/events/*)
      if (m.opsEventsModule && matchesPrefix(pathname, "/api/ops/events")) {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.opsEventsModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Readiness (/api/readiness)
      if (m.readinessModule && pathname === "/api/readiness") {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.readinessModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Ask AI & Prompt Templates (/api/ask, /api/ask/*, /api/ai/*)
      if (matchesPrefix(pathname, "/api/ask") || matchesPrefix(pathname, "/api/ai")) {
        if (!config.modules.ask) return buildModuleDisabledResponse("ask")
        if (m.askModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) =>
            m.askModule.handleRequest(r, pathname, { enabledModules: config.modules }),
          )
          if (resp) return resp
        }
        return buildModuleDisabledResponse("ask")
      }

      // Approvals Queue (/api/approvals, /api/approvals/*)
      if (matchesPrefix(pathname, "/api/approvals")) {
        if (!config.modules.approvals) return buildModuleDisabledResponse("approvals")
        if (m.approvalsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.approvalsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("approvals")
      }

      // Custom Dashboards (/api/dashboards, /api/dashboards/*)
      if (matchesPrefix(pathname, "/api/dashboards")) {
        if (!config.modules.dashboards) return buildModuleDisabledResponse("dashboards")
        if (m.dashboardsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.dashboardsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("dashboards")
      }

      // Automations (/api/automations, /api/automations/*)
      if (matchesPrefix(pathname, "/api/automations")) {
        if (!config.modules.automations) return buildModuleDisabledResponse("automations")
        if (m.automationsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.automationsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("automations")
      }

      // Workshop (/api/workshop, /api/workshop/*)
      if (matchesPrefix(pathname, "/api/workshop")) {
        if (!config.modules.workshop) return buildModuleDisabledResponse("workshop")
        if (m.workshopModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.workshopModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("workshop")
      }

      // Living Documentation Portal (/api/docs/*)
      if (matchesPrefix(pathname, "/api/docs")) {
        if (!config.modules.docs) return buildModuleDisabledResponse("docs")
        if (m.docsPortalModule) {
          // Do not fall back HEAD -> GET on /api/docs/pdf (avoid spawning Chromium on HEAD)
          const allowFallback = pathname !== "/api/docs/pdf"
          const resp = await callWithHeadFallback(
            req,
            isHead,
            (r) => m.docsPortalModule.handleRequest(r, pathname, { enabledModules: config.modules }),
            allowFallback,
          )
          if (resp) return resp
        }
        return buildModuleDisabledResponse("docs")
      }

      // Server-side PDF export (POST /api/export/pdf, F-057, gated by config.modules.export_pdf)
      if (pathname === "/api/export/pdf") {
        return exportPdfFn(req, { enabled: config.modules.export_pdf === true })
      }

      // ── Existing Pulse Modules ──

      // Voice routes: /notify, /notify/personality, /voice, /voice/health
      if (
        pathname === "/notify" ||
        pathname === "/notify/personality" ||
        pathname === "/voice" ||
        pathname === "/voice/health"
      ) {
        if (!config.modules.voice) return buildModuleDisabledResponse("voice")
        if (m.voiceModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.voiceModule.handleVoiceRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Hook routes: /hooks/*
      if (pathname.startsWith("/hooks/")) {
        const resp = await handleHooksFn(req, pathname)
        if (resp) return resp
      }

      // Siri voice-turn route: POST /api/siri/turn
      if (m.siriModule && matchesPrefix(pathname, "/api/siri")) {
        const resp = await m.siriModule.handleSiriRequest(req, pathname)
        if (resp) return resp
      }

      // Wiki routes: /api/wiki*
      if (matchesPrefix(pathname, "/api/wiki")) {
        if (!config.modules.docs) return buildModuleDisabledResponse("docs")
        if (m.wikiModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.wikiModule.handleWikiRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Assistant routes: /assistant/*
      if (pathname.startsWith("/assistant/")) {
        if (!config.modules.da) return buildModuleDisabledResponse("da")
        if (m.assistantModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.assistantModule.handleAssistantRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Hermes routes: /api/hermes*
      if (matchesPrefix(pathname, "/api/hermes")) {
        if (!config.modules.hermes) return buildModuleDisabledResponse("hermes")
        if (m.hermesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.hermesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Performance routes: /api/performance/*
      if (matchesPrefix(pathname, "/api/performance")) {
        if (!config.modules.performance) return buildModuleDisabledResponse("performance")
        if (m.performanceModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.performanceModule.handlePerformanceRequest(r))
          if (resp) return resp
        }
      }

      // Syslog routes: /api/syslog*
      if (matchesPrefix(pathname, "/api/syslog")) {
        if (!config.modules.syslog) return buildModuleDisabledResponse("syslog")
        if (m.syslogModule) {
          const subPath = pathname.replace(/^\/api\/syslog/, "")
          const body: Record<string, unknown> = Object.fromEntries(url.searchParams)
          return m.syslogModule.handleRequest(subPath, body)
        }
      }

      // Work routes: /api/work (exact/subpath — does NOT match /api/worklist or /api/workshop)
      if (matchesPrefix(pathname, "/api/work")) {
        if (!config.modules.work) return buildModuleDisabledResponse("work")
        if (m.workModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.workModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Evals route: /api/evals
      if (matchesPrefix(pathname, "/api/evals")) {
        if (!config.modules.evals) return buildModuleDisabledResponse("evals")
        if (m.evalsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.evalsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Content routes: /api/content*
      if (matchesPrefix(pathname, "/api/content")) {
        if (!config.modules.content) return buildModuleDisabledResponse("content")
        if (m.contentModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.contentModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Bunker routes: /api/bunker*
      if (matchesPrefix(pathname, "/api/bunker")) {
        if (!config.modules.bunker) return buildModuleDisabledResponse("bunker")
        if (m.bunkerModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.bunkerModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // LocalIntelligence routes: /api/local-intelligence*
      if (matchesPrefix(pathname, "/api/local-intelligence")) {
        if (!config.modules.local) return buildModuleDisabledResponse("local")
        if (m.localIntelligenceModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.localIntelligenceModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Global search + search refresh + compact freshness summary (always loaded, passes config.modules)
      if (
        m.searchModule &&
        (pathname === "/api/search" || pathname === "/api/search/refresh" || pathname === "/api/freshness/summary")
      ) {
        const resp = await callWithHeadFallback(req, isHead, (r) =>
          m.searchModule.handleRequest(r, pathname, undefined, { enabledModules: config.modules }),
        )
        if (resp) return resp
      }

      // Voice hub API: /api/voice* (gated on config.modules.voice, F-009)
      if (matchesPrefix(pathname, "/api/voice")) {
        if (!config.modules.voice) return buildModuleDisabledResponse("voice")
        if (m.voiceHubModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.voiceHubModule.handleRequest(r, pathname))
          if (resp) return resp
        }
        return buildModuleDisabledResponse("voice")
      }

      // Telos + multi-file freshness: /api/telos*, /api/freshness*
      if (matchesPrefix(pathname, "/api/telos") || matchesPrefix(pathname, "/api/freshness")) {
        if (!config.modules.telos) return buildModuleDisabledResponse("telos")
        if (m.telosModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.telosModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Tab freshness: /api/tab-freshness?tab=<id>
      if (m.tabFreshnessModule && pathname === "/api/tab-freshness") {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.tabFreshnessModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Hypotheses API: /api/hypotheses*
      if (matchesPrefix(pathname, "/api/hypotheses")) {
        if (!config.modules.hypotheses) return buildModuleDisabledResponse("hypotheses")
        if (m.hypothesesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.hypothesesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Upgrades API: /api/upgrades*
      if (matchesPrefix(pathname, "/api/upgrades")) {
        if (!config.modules.upgrades) return buildModuleDisabledResponse("upgrades")
        if (m.upgradesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.upgradesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Memory API: /api/memory* (falls through to observabilityModule for /api/memory/graph)
      if (matchesPrefix(pathname, "/api/memory")) {
        if (!config.modules.memory) return buildModuleDisabledResponse("memory")
        if (m.memoryModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.memoryModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Conduit API: /api/conduit*
      if (matchesPrefix(pathname, "/api/conduit")) {
        if (!config.modules.conduit) return buildModuleDisabledResponse("conduit")
        if (m.conduitModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.conduitModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Menu bar API: /api/menubar*
      if (m.menubarModule && matchesPrefix(pathname, "/api/menubar")) {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.menubarModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Books API: /api/books*
      if (matchesPrefix(pathname, "/api/books")) {
        if (!config.modules.books) return buildModuleDisabledResponse("books")
        if (m.booksModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.booksModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Synapse API: /api/synapse*
      if (matchesPrefix(pathname, "/api/synapse")) {
        if (!config.modules.synapse) return buildModuleDisabledResponse("synapse")
        if (m.synapseModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.synapseModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Ledger API: /api/ledger*
      if (matchesPrefix(pathname, "/api/ledger")) {
        if (!config.modules.ledger) return buildModuleDisabledResponse("ledger")
        if (m.ledgerModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.ledgerModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Projects API: /api/projects*
      if (matchesPrefix(pathname, "/api/projects")) {
        if (!config.modules.projects) return buildModuleDisabledResponse("projects")
        if (m.projectsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.projectsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Assets API: /api/assets* (gated on gear)
      if (matchesPrefix(pathname, "/api/assets")) {
        if (!config.modules.gear) return buildModuleDisabledResponse("gear")
        if (m.assetsModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.assetsModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Atlas API: /api/atlas*
      if (matchesPrefix(pathname, "/api/atlas")) {
        if (!config.modules.atlas) return buildModuleDisabledResponse("atlas")
        if (m.atlasModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.atlasModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // ThreatModel API: /api/threatmodel*
      if (matchesPrefix(pathname, "/api/threatmodel")) {
        if (!config.modules.threatmodel) return buildModuleDisabledResponse("threatmodel")
        if (m.threatModelModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.threatModelModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Usage API: /api/usage*
      if (matchesPrefix(pathname, "/api/usage")) {
        if (!config.modules.usage) return buildModuleDisabledResponse("usage")
        if (m.usageModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.usageModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Doctor API: /api/doctor*
      if (m.doctorModule && matchesPrefix(pathname, "/api/doctor")) {
        const resp = await callWithHeadFallback(req, isHead, (r) => m.doctorModule.handleRequest(r, pathname))
        if (resp) return resp
      }

      // Algorithm tab API: /api/algorithm-tab*
      if (matchesPrefix(pathname, "/api/algorithm-tab")) {
        if (!config.modules.algorithm) return buildModuleDisabledResponse("algorithm")
        if (m.algorithmTabModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.algorithmTabModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Services API: /api/services*
      if (matchesPrefix(pathname, "/api/services")) {
        if (config.modules.services === false) return buildModuleDisabledResponse("services")
        if (m.servicesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.servicesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // X Likes API: /api/x-likes*
      if (matchesPrefix(pathname, "/api/x-likes")) {
        if (config.modules.xlikes === false) return buildModuleDisabledResponse("xlikes")
        if (m.xLikesModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.xLikesModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Travel API: /api/travel*
      if (matchesPrefix(pathname, "/api/travel")) {
        if (config.modules.travel === false) return buildModuleDisabledResponse("travel")
        if (m.travelModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.travelModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Anatomy Atlas API + standalone bundle
      if (
        matchesPrefix(pathname, "/api/anatomy") ||
        pathname === "/anatomy-app" ||
        pathname === "/anatomy-app/" ||
        isAnatomyAssetPath(pathname)
      ) {
        if (config.modules.anatomy === false) return buildModuleDisabledResponse("anatomy")
        if (m.anatomyModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.anatomyModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Harness API: /api/harness*
      if (matchesPrefix(pathname, "/api/harness")) {
        if (config.modules.harness === false) return buildModuleDisabledResponse("harness")
        if (m.harnessModule) {
          const resp = await callWithHeadFallback(req, isHead, (r) => m.harnessModule.handleRequest(r, pathname))
          if (resp) return resp
        }
      }

      // Module gates for observability-served routes: pages, air, and life surfaces (F-009)
      if (matchesPrefix(pathname, "/api/pages") && !config.modules.pages) {
        return buildModuleDisabledResponse("pages")
      }
      if (matchesPrefix(pathname, "/api/air") && !config.modules.air) {
        return buildModuleDisabledResponse("air")
      }
      const lifeModule = LIFE_ROUTE_MODULES[pathname]
      if (lifeModule && !config.modules[lifeModule]) {
        return buildModuleDisabledResponse(lifeModule)
      }

      // Observability routes: /api/*, /dashboard/*, /_next/*, /favicon.ico, /manifest.webmanifest
      if (
        m.observabilityModule &&
        (pathname.startsWith("/api/") ||
          pathname.startsWith("/dashboard") ||
          pathname.startsWith("/_next/") ||
          pathname === "/favicon.ico" ||
          pathname === "/manifest.webmanifest")
      ) {
        const resp = await m.observabilityModule.handleObservabilityRequest(req, pathname, {
          modules: config.modules,
        })
        if (resp) return resp
      }

      // Fallback: serve dashboard pages at root level (GET & HEAD)
      if (m.observabilityModule && (origMethod === "GET" || origMethod === "HEAD")) {
        const resp = await m.observabilityModule.handleObservabilityRequest(req, pathname, {
          modules: config.modules,
        })
        if (resp) return resp
      }

      // Missing-build guard: 6-theme 503 HTML (F-012)
      if (
        (origMethod === "GET" || origMethod === "HEAD") &&
        !pathname.includes(".") &&
        !pathname.startsWith("/api/") &&
        dashHealthFn(config).status === "missing"
      ) {
        const cmd = `cd ${PULSE_DIR}/Observability && bun install && bun run build`
        responseScriptHashes = [...ERROR_PAGE_SCRIPT_HASHES]
        return new Response(renderMissingBuildHtml(cmd), {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      }

      return errorResponse(404, "not_found", "Not found.")
    }
  }
}

// ── Lightweight 60s Background Tick Helper (F-099, F-103, F-104, F-121) ──

export interface BackgroundTickDeps {
  tickNumber: number
  quietHours?: Partial<QuietHoursConfig>
  stateDir?: string
  recoverStaleFn?: typeof recoverStaleSendingMails
  drainHeldFn?: typeof drainHeldMails
  automationsMod?: { runAutomationsTick?: () => Promise<unknown> } | null
  worklistMod?: { runWorklistSyncTick?: () => Promise<unknown> } | null
}

export async function runBackgroundTickOnce(deps: BackgroundTickDeps): Promise<void> {
  const recoverFn = deps.recoverStaleFn ?? recoverStaleSendingMails
  const drainFn = deps.drainHeldFn ?? drainHeldMails

  // 1. Quiet-hours mail queue recovery + drain (fail-soft)
  try {
    recoverFn({ stateDir: deps.stateDir })
  } catch (err) {
    log("warn", "Background tick: recoverStaleSendingMails failed", { error: String(err) })
  }
  try {
    await drainFn(20, {
      quietHours: deps.quietHours,
      stateDir: deps.stateDir,
    })
  } catch (err) {
    log("warn", "Background tick: drainHeldMails failed", { error: String(err) })
  }

  // 2. Automations tick (fail-soft)
  if (deps.automationsMod?.runAutomationsTick) {
    try {
      await deps.automationsMod.runAutomationsTick()
    } catch (err) {
      log("warn", "Background tick: runAutomationsTick failed", { error: String(err) })
    }
  }

  // 3. Worklist federated sync every 5th minute (fail-soft)
  if (deps.tickNumber % 5 === 0 && deps.worklistMod?.runWorklistSyncTick) {
    try {
      await deps.worklistMod.runWorklistSyncTick()
    } catch (err) {
      log("warn", "Background tick: runWorklistSyncTick failed", { error: String(err) })
    }
  }
}

// ── Main ──

async function main() {
  // Singleton guard — refuse to boot a duplicate pulse.ts
  try {
    const oldPid = parseInt((await Bun.file(PID_PATH).text()).trim(), 10)
    if (oldPid && oldPid !== process.pid) {
      process.kill(oldPid, 0)
      const cmd = new TextDecoder()
        .decode(Bun.spawnSync(["ps", "-p", String(oldPid), "-o", "command="]).stdout)
        .trim()
      if (cmd.includes("pulse.ts")) {
        log("error", "Another pulse.ts is already running — refusing to start a duplicate", {
          existingPid: oldPid,
          existingCommand: cmd,
        })
        process.exit(1)
      }
    }
  } catch { /* stale or missing pid file — normal boot */ }

  await Bun.write(PID_PATH, String(process.pid))

  const config = await loadPulseConfig()
  const state = await readState(STATE_PATH)
  state.startedAt = Date.now()

  const declaredJobNames = new Set(config.jobs.map((j) => j.name))
  for (const name of Object.keys(state.jobs)) {
    if (!declaredJobNames.has(name)) {
      log("info", `Pruning state for job no longer in config: ${name}`, {
        job: name,
        subsystem: "cron",
      })
      delete state.jobs[name]
    }
  }

  const enabledJobs = config.jobs.filter((j) => j.enabled)
  log("info", "LifeOS Pulse starting (unified daemon)", {
    pid: process.pid,
    port: config.port,
    jobs: enabledJobs.length,
    modules: {
      voice: config.modules.voice,
      hooks: config.hooks?.enabled !== false,
      observability: config.observability?.enabled !== false,
      wishes: config.modules.wishes,
      worklist: config.modules.worklist,
      notifications: config.modules.notifications,
      ask: config.modules.ask,
      approvals: config.modules.approvals,
      dashboards: config.modules.dashboards,
      automations: config.modules.automations,
      workshop: config.modules.workshop,
      mcp: config.modules.mcp,
      imessage: config.modules.imessage,
      syslog: config.modules.syslog,
      da: config.modules.da,
    },
  })

  // Graceful shutdown
  let shuttingDown = false
  const isShuttingDown = () => shuttingDown
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    log("info", "Shutting down gracefully")
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)

  // Ensure state/user-index.json exists so /life (/api/user-index) never 503s on boot
  const userIndexPath = join(PULSE_DIR, "state", "user-index.json")
  const userIndexScript = join(PULSE_DIR, "modules", "user-index.ts")
  if (!existsSync(userIndexPath) && existsSync(userIndexScript)) {
    try {
      const idxRes = Bun.spawnSync([process.execPath || "bun", userIndexScript], {
        stdout: "ignore",
        stderr: "pipe",
        timeout: 15_000,
      })
      if (idxRes.exitCode === 0) {
        log("info", "Generated initial state/user-index.json")
      } else {
        log("warn", "Initial user-index generation returned non-zero", {
          exitCode: idxRes.exitCode,
          stderr: new TextDecoder().decode(idxRes.stderr).slice(0, 200),
        })
      }
    } catch (err) {
      log("warn", "Initial user-index generation failed", { error: String(err) })
    }
  }

  // ── Load Modules ──
  await loadModules(config)

  // ── Startup self-check: content-liveness ──
  const dashAtBoot = dashboardHealth(config)
  if (dashAtBoot.status === "missing") {
    log("error", "DASHBOARD BUILD MISSING — all dashboard pages will 503 until rebuilt", {
      expected: dashAtBoot.indexPath,
      fix: `cd ${PULSE_DIR}/Observability && bun install && bun run build`,
    })
  }

  // ── Initialize Legacy-Start Modules ──
  if (config.hooks?.enabled !== false) {
    startHooks(config.hooks ?? { enabled: true })
  }

  if (voiceModule && config.modules.voice) {
    voiceModule.startVoice(config.voice)
    log("info", "Voice module loaded")
  }

  if (observabilityModule && config.observability?.enabled !== false) {
    observabilityModule.startObservability(config.observability)
    log("info", "Observability module loaded")
  }

  if (performanceModule && config.modules.performance) {
    performanceModule.startPerformance(config.performance)
    log("info", "Performance module loaded")
  }

  if (wikiModule) {
    wikiModule.startWiki()
    log("info", "Wiki module loaded")
  }

  if (assistantModule && config.modules.da) {
    assistantModule.startAssistant(config.da, config.jobs)
    log("info", "Assistant module loaded")
  }

  if (syslogModule && config.modules.syslog) {
    try {
      if (config.syslog?.port) process.env.PULSE_SYSLOG_PORT = String(config.syslog.port)
      await syslogModule.start()
      log("info", "Syslog module loaded")
    } catch (err) {
      log("error", "Syslog module failed to start", { error: String(err) })
      syslogModule = null
      unregisterModule("syslog")
    }
  }

  if (workModule && config.modules.work) {
    try {
      await workModule.start()
      log("info", "Work module loaded")
    } catch (err) {
      log("error", "Work module failed to start", { error: String(err) })
      workModule = null
      unregisterModule("work")
    }
  }

  if (bunkerModule && config.modules.bunker) {
    try {
      await bunkerModule.start()
      log("info", "Bunker module loaded")
    } catch (err) {
      log("error", "Bunker module failed to start", { error: String(err) })
      bunkerModule = null
      unregisterModule("bunker")
    }
  }

  if (contentModule && config.modules.content) {
    try {
      await contentModule.start()
      log("info", "Content module loaded")
    } catch (err) {
      log("error", "Content module failed to start", { error: String(err) })
      contentModule = null
      unregisterModule("content")
    }
  }

  if (localIntelligenceModule && config.modules.local) {
    try {
      await localIntelligenceModule.start()
      log("info", "LocalIntelligence module loaded")
    } catch (err) {
      log("error", "LocalIntelligence module failed to start", { error: String(err) })
      localIntelligenceModule = null
      unregisterModule("local-intelligence")
    }
  }

  // ── HTTP Server (single port, unified fetch pipeline) ──

  const bindAll = (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1"
  const fetchHandler = createPulseFetchHandler({
    config,
    state,
    bindAll,
    loadedModules,
    rateLimiter: createRateLimiter(),
  })

  const server = Bun.serve({
    hostname: bindAll ? "0.0.0.0" : "127.0.0.1",
    port: config.port,
    fetch: fetchHandler,
  })

  log("info", "HTTP server listening", { port: server.port })

  // ── Start Long-Running Subsystems (supervised) ──

  if (imessageModule && config.modules.imessage) {
    supervise("imessage", () => imessageModule.startIMessage(config.imessage), isShuttingDown)
    log("info", "iMessage module started (supervised)")
  }

  // ── 60s Lightweight Background Tick (overlap-guarded, cleared on shutdown) ──

  let backgroundTickRunning = false
  let backgroundTickCount = 0
  const backgroundTickTimer = setInterval(() => {
    if (shuttingDown || backgroundTickRunning) return
    backgroundTickRunning = true
    backgroundTickCount += 1
    const tickNum = backgroundTickCount
    runBackgroundTickOnce({
      tickNumber: tickNum,
      quietHours: config.notifications?.quiet,
      automationsMod: automationsModule,
      worklistMod: worklistModule,
    })
      .catch((err) => {
        log("warn", "Background tick error", { error: String(err) })
      })
      .finally(() => {
        backgroundTickRunning = false
      })
  }, BACKGROUND_TICK_INTERVAL_MS)

  // ── Cron Heartbeat Loop ──

  const missingScriptJobs = new Set<string>()
  for (const job of config.jobs) {
    if (!job.enabled || job.type === "claude" || !job.command) continue
    // Only paths the job actually runs count; env values and tool patterns such as
    // `Bash(*scripts/x.sh status*)` are ignored (see lib/cron-scripts.ts).
    const missing = findMissingScripts(job.command, PULSE_DIR, existsSync)
    if (missing.length > 0) {
      missingScriptJobs.add(job.name)
      log("warn", `Disabling cron job ${job.name}: script not present on this install`, {
        missing,
        subsystem: "cron",
      })
    }
  }

  const badScheduleJobs = new Set<string>()

  while (!shuttingDown) {
    const tickStart = Date.now()
    const now = new Date()

    for (const job of config.jobs) {
      if (!job.enabled) continue
      if (missingScriptJobs.has(job.name)) continue
      if (badScheduleJobs.has(job.name)) continue
      if (shuttingDown) break

      const jobState = state.jobs[job.name]

      let due: boolean
      try {
        due = isDue(job.schedule, now, jobState?.lastRun)
      } catch (err) {
        badScheduleJobs.add(job.name)
        log("error", `Disabling cron job ${job.name}: unusable schedule`, {
          schedule: job.schedule,
          error: String(err),
          subsystem: "cron",
        })
        continue
      }
      if (!due) continue

      if ((jobState?.consecutiveFailures ?? 0) >= MAX_FAILURES) {
        const sinceLastRun = Date.now() - (jobState?.lastRun ?? 0)
        if (sinceLastRun < FAILURE_RETRY_COOLDOWN_MS) {
          log("warn", `Skipping ${job.name}: ${jobState!.consecutiveFailures} consecutive failures`, {
            lastResult: jobState!.lastResult,
          })
          continue
        }
        log("info", `Retrying ${job.name} after failure cooldown`, {
          consecutiveFailures: jobState!.consecutiveFailures,
          subsystem: "cron",
        })
      }

      log("info", `Running: ${job.name}`, { type: job.type, subsystem: "cron" })
      const startMs = Date.now()
      const startedAtIso = new Date(startMs).toISOString()

      try {
        let output: string

        if (job.type === "claude") {
          output = await spawnClaude(job.prompt!, { model: job.model ?? "sonnet" })
        } else {
          output = await spawnScript(job.command!, job.timeout_ms)
        }

        const durationMs = Date.now() - startMs
        const finishedAtIso = new Date().toISOString()

        if (!isSentinel(output)) {
          await dispatch(output, job.output as any, job.name)
          const targets = Array.isArray(job.output) ? job.output.join(", ") : job.output
          log("info", `${job.name} completed — dispatched to ${targets}`, {
            durationMs,
            subsystem: "cron",
            outputPreview: output.slice(0, 200),
          })
        } else {
          log("info", `${job.name} completed — nothing to report`, { durationMs, subsystem: "cron" })
        }

        state.jobs[job.name] = { lastRun: Date.now(), lastResult: "ok", consecutiveFailures: 0 }
        try {
          jobsModule?.recordJobRun?.({
            jobName: job.name,
            executor: "pulse",
            startedAt: startedAtIso,
            finishedAt: finishedAtIso,
            status: "ok",
            durationMs,
            exitCode: 0,
            summary: isSentinel(output) ? "no action" : output.slice(0, 200),
          })
        } catch { /* non-fatal job_runs write failure */ }
      } catch (err) {
        const durationMs = Date.now() - startMs
        const finishedAtIso = new Date().toISOString()
        const failures = (jobState?.consecutiveFailures ?? 0) + 1
        state.jobs[job.name] = { lastRun: Date.now(), lastResult: "error", consecutiveFailures: failures }
        log("error", `${job.name} failed`, {
          error: String(err),
          failures,
          subsystem: "cron",
          durationMs,
        })
        try {
          jobsModule?.recordJobRun?.({
            jobName: job.name,
            executor: "pulse",
            startedAt: startedAtIso,
            finishedAt: finishedAtIso,
            status: "error",
            durationMs,
            exitCode: 1,
            summary: String(err).slice(0, 200),
            notifyOnError: false,
          })
        } catch { /* non-fatal job_runs write failure */ }

        // Automatic bell notification when failure threshold is reached (F-102)
        if (failures >= MAX_FAILURES) {
          emitNotificationSafe({
            category: "cron_failed",
            title: `Planlagt jobb feilet ${failures} ganger: ${job.name}`,
            body: `Jobben ${job.name} har nådd grensen på ${MAX_FAILURES} feil på rad.`,
            href: "/jobs",
            severity: "error",
            source: job.name,
          })
        }
      }

      await writeState(STATE_PATH, state).catch((err) =>
        log("error", "Failed to persist state", { error: String(err) }),
      )
    }

    const nextDueMs = msUntilNextDue(config.jobs, state)
    const elapsed = Date.now() - tickStart
    const sleepMs = Math.max(MIN_SLEEP_MS, Math.min(nextDueMs - elapsed, MAX_SLEEP_MS))

    if (!shuttingDown) {
      await Bun.sleep(sleepMs)
    }
  }

  // ── Cleanup (F-011) ──
  clearInterval(backgroundTickTimer)
  server.stop()
  await stopLoadedModules(loadedModules)
  await writeState(STATE_PATH, state).catch(() => {})
  log("info", "LifeOS Pulse stopped", { uptimeMs: Date.now() - state.startedAt })
}

if (import.meta.main) {
  main().catch((err) => {
    log("error", "Pulse crashed", { error: String(err) })
    process.exit(1)
  })
}
