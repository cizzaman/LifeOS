#!/usr/bin/env bun
/**
 * Readiness.ts — Comprehensive operational readiness check for LifeOS Pulse.
 *
 * Verifies Bun runtime, Observability static build, USER/MEMORY directories,
 * disk space, SQLite WAL & integrity, PULSE.toml modules, security guards,
 * encryption key availability, optional mail/PDF integrations, backup age,
 * and local NTP clock sync.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/Readiness.ts [options]
 *
 * Options:
 *   --json                  Emit structured JSON report
 *   --state-dir <path>      Override Pulse state directory
 *   --backup-dir <path>     Override backup directory
 *   --out-dir <path>        Override Observability/out directory
 *   --pulse-toml <path>     Override PULSE.toml path
 *   --help, -h              Show this help message
 *
 * Exit codes:
 *   0 = pass or warn (non-fatal warnings do not fail readiness)
 *   1 = at least one check failed
 */

import { resolve } from "node:path"
import {
  formatReadinessTable,
  runReadinessChecks,
  type ReadinessOptions,
  type ReadinessReport,
} from "../PULSE/modules/readiness.ts"

export interface ParsedReadinessArgs {
  json: boolean
  help: boolean
  stateDir?: string
  backupDir?: string
  outDir?: string
  pulseTomlPath?: string
}

export function parseReadinessArgs(argv: string[]): ParsedReadinessArgs {
  const out: ParsedReadinessArgs = {
    json: false,
    help: false,
  }

  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1]
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`)
    }
    return resolve(val)
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--help" || arg === "-h") {
      out.help = true
    } else if (arg === "--json") {
      out.json = true
    } else if (arg === "--state-dir") {
      out.stateDir = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--state-dir=")) {
      out.stateDir = resolve(arg.slice("--state-dir=".length))
    } else if (arg === "--backup-dir") {
      out.backupDir = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--backup-dir=")) {
      out.backupDir = resolve(arg.slice("--backup-dir=".length))
    } else if (arg === "--out-dir") {
      out.outDir = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--out-dir=")) {
      out.outDir = resolve(arg.slice("--out-dir=".length))
    } else if (arg === "--pulse-toml") {
      out.pulseTomlPath = nextVal(i, arg)
      i += 1
    } else if (arg.startsWith("--pulse-toml=")) {
      out.pulseTomlPath = resolve(arg.slice("--pulse-toml=".length))
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  return out
}

export function readinessUsage(): string {
  return [
    "Usage: bun LifeOS/install/LIFEOS/TOOLS/Readiness.ts [options]",
    "",
    "Options:",
    "  --json                  Emit structured JSON report",
    "  --state-dir <path>      Override Pulse state directory",
    "  --backup-dir <path>     Override backup directory",
    "  --out-dir <path>        Override Observability/out directory",
    "  --pulse-toml <path>     Override PULSE.toml path",
    "  --help, -h              Show this help message",
  ].join("\n")
}

export async function executeReadinessCli(
  argv: string[],
  overrides?: ReadinessOptions,
): Promise<{ exitCode: number; output: string; report?: ReadinessReport }> {
  const parsed = parseReadinessArgs(argv)
  if (parsed.help) {
    return { exitCode: 0, output: readinessUsage() }
  }

  const report = await runReadinessChecks({
    ...overrides,
    ...(parsed.stateDir ? { stateDir: parsed.stateDir } : {}),
    ...(parsed.backupDir ? { backupDir: parsed.backupDir } : {}),
    ...(parsed.outDir ? { outDir: parsed.outDir } : {}),
    ...(parsed.pulseTomlPath ? { pulseTomlPath: parsed.pulseTomlPath } : {}),
  })

  const output = parsed.json
    ? JSON.stringify(report, null, 2)
    : formatReadinessTable(report)
  const exitCode = report.status === "fail" ? 1 : 0
  return { exitCode, output, report }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  executeReadinessCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      console.log(output)
      process.exit(exitCode)
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
