#!/usr/bin/env bun
/**
 * OpsEvents CLI — inspect sanitized LifeOS Pulse operational events from `ops.sqlite`.
 *
 * Usage:
 *   bun LifeOS/install/LIFEOS/TOOLS/OpsEvents.ts [options]
 *
 * Options:
 *   --category <name>      Filter by category (http, security, jobs, wishes, ...)
 *   --severity <level>     Filter by severity (debug, info, warn, error)
 *   --type <event_type>    Filter by event type (e.g. http.slow, job.failed)
 *   --since <iso>          Filter events on/after ISO timestamp
 *   --limit <n>            Max events to return (default 50, max 500)
 *   --state-dir <path>     Override Pulse state directory
 *   --json                 Emit machine-readable JSON
 *   --help, -h             Show this help message
 */

import { EVENT_CATALOG, queryOpsEvents } from "../PULSE/lib/ops-events.ts";

export interface ParsedOpsEventsArgs {
  category?: string;
  severity?: string;
  eventType?: string;
  since?: string;
  limit: number;
  stateDir?: string;
  json: boolean;
  help: boolean;
}

export function parseOpsEventsArgs(argv: string[]): ParsedOpsEventsArgs {
  const out: ParsedOpsEventsArgs = {
    limit: 50,
    json: false,
    help: false,
  };

  const nextValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--category") {
      out.category = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("--category=")) {
      out.category = arg.slice("--category=".length);
    } else if (arg === "--severity") {
      out.severity = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("--severity=")) {
      out.severity = arg.slice("--severity=".length);
    } else if (arg === "--type" || arg === "--event-type") {
      out.eventType = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("--type=")) {
      out.eventType = arg.slice("--type=".length);
    } else if (arg.startsWith("--event-type=")) {
      out.eventType = arg.slice("--event-type=".length);
    } else if (arg === "--since") {
      out.since = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("--since=")) {
      out.since = arg.slice("--since=".length);
    } else if (arg === "--limit") {
      const n = Number(nextValue(i, arg));
      if (!Number.isFinite(n) || n < 1) throw new Error("Invalid --limit value");
      out.limit = Math.min(500, Math.floor(n));
      i += 1;
    } else if (arg.startsWith("--limit=")) {
      const n = Number(arg.slice("--limit=".length));
      if (!Number.isFinite(n) || n < 1) throw new Error("Invalid --limit value");
      out.limit = Math.min(500, Math.floor(n));
    } else if (arg === "--state-dir") {
      out.stateDir = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("--state-dir=")) {
      out.stateDir = arg.slice("--state-dir=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return out;
}

function printHelp(): void {
  console.log(
    [
      "Usage: bun OpsEvents.ts [options]",
      "",
      "Options:",
      "  --category <name>      Filter by event category",
      "  --severity <level>     Filter by severity (debug|info|warn|error)",
      "  --type <event_type>    Filter by exact event type",
      "  --since <iso>          Filter events at or after ISO timestamp",
      "  --limit <n>            Max rows (1-500, default 50)",
      "  --state-dir <path>     Override Pulse state directory",
      "  --json                 Output JSON",
      "  --help, -h             Show help",
    ].join("\n"),
  );
}

function main(): number {
  let args: ParsedOpsEventsArgs;
  try {
    args = parseOpsEventsArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (args.help) {
    printHelp();
    return 0;
  }

  const events = queryOpsEvents({
    category: args.category,
    severity: args.severity,
    eventType: args.eventType,
    since: args.since,
    limit: args.limit,
    stateDir: args.stateDir,
  });

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          count: events.length,
          events,
          catalog: EVENT_CATALOG,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (events.length === 0) {
    console.log("No operational events matched the filter.");
    return 0;
  }

  for (const ev of events) {
    const dur = ev.duration_ms !== null ? ` (${ev.duration_ms}ms)` : "";
    const route = ev.route ? ` ${ev.route}` : "";
    console.log(
      `${ev.ts}  [${ev.severity.toUpperCase().padEnd(5)}]  ${ev.event_type.padEnd(24)}  ${ev.category}${route}${dur}`,
    );
  }
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
