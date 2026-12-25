#!/usr/bin/env bun
/**
 * DocsPortal.ts: CLI for SHA-256 source fingerprints, drift status, and stamping of the LifeOS Documentation Portal.
 *
 * Commands:
 *   status [--json] [--root=<dir>]                      Show chapter fingerprint drift against state.json
 *   stamp  [--commit=<sha>] [--allow-no-git] [--root=<dir>]  Stamp fresh SHA-256 fingerprints into state.json
 *   check  [--strict] [--json] [--root=<dir>]           Verify freshness (exit 1 with --strict on drift/missing)
 */

import {
  evaluatePortalDrift,
  resolveDefaultPortalRoot,
  stampPortalState,
  type ChapterDriftStatus,
} from "./DocsPortalLib.ts";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ParsedArgs {
  command: string | null;
  json: boolean;
  strict: boolean;
  allowNoGit: boolean;
  help: boolean;
  commit?: string;
  rootDir?: string;
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: null,
    json: false,
    strict: false,
    allowNoGit: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--strict") {
      parsed.strict = true;
    } else if (arg === "--allow-no-git") {
      parsed.allowNoGit = true;
    } else if (arg.startsWith("--commit=")) {
      parsed.commit = arg.slice("--commit=".length);
    } else if (arg === "--commit" && i + 1 < argv.length) {
      parsed.commit = argv[++i];
    } else if (arg.startsWith("--root=")) {
      parsed.rootDir = arg.slice("--root=".length);
    } else if (arg === "--root" && i + 1 < argv.length) {
      parsed.rootDir = argv[++i];
    } else if (!arg.startsWith("-") && parsed.command === null) {
      parsed.command = arg.toLowerCase();
    }
  }

  return parsed;
}

function statusLabel(status: ChapterDriftStatus): string {
  switch (status) {
    case "fresh":
      return "Stemmer med koden";
    case "drifted":
      return "Endret siden stempling";
    case "missing_source":
      return "Kilde mangler";
  }
}

function formatUsage(): string {
  return [
    "Usage: bun LifeOS/install/LIFEOS/TOOLS/DocsPortal.ts <command> [options]",
    "",
    "Commands:",
    "  status [--json] [--root=<dir>]                       Show chapter freshness and drift list",
    "  stamp  [--commit=<sha>] [--allow-no-git] [--json]    Write fresh SHA-256 hashes to state.json",
    "  check  [--strict] [--json] [--root=<dir>]            Exit 0 when fresh (or warn); exit 1 with --strict on drift",
  ].join("\n");
}

function formatDriftText(report: ReturnType<typeof evaluatePortalDrift>): string {
  const lines: string[] = [];
  const stampedInfo = report.stampedAt
    ? `${report.stampedAt}${report.commit ? ` (commit ${report.commit.slice(0, 12)})` : ""}`
    : "aldri";
  lines.push(`${report.summaryText}.`);
  lines.push(`Sist stemplet: ${stampedInfo}`);
  lines.push("");
  for (const ch of report.chapters) {
    const suffix =
      ch.missingSources.length > 0 ? ` [mangler: ${ch.missingSources.join(", ")}]` : "";
    lines.push(`  ${ch.number} ${ch.id.padEnd(34)} ${statusLabel(ch.status)}${suffix}`);
  }
  const stale = report.chapters.filter((ch) => ch.status !== "fresh");
  if (stale.length > 0) {
    lines.push("");
    lines.push(`Avvik (${stale.length}): ${stale.map((c) => c.id).join(", ")}`);
  }
  return lines.join("\n");
}

export function runDocsPortalCli(argv: readonly string[]): CliResult {
  const args = parseCliArgs(argv);

  if (args.help || !args.command) {
    return {
      exitCode: args.help ? 0 : 1,
      stdout: args.help ? formatUsage() : "",
      stderr: args.help ? "" : `Unknown or missing command.\n\n${formatUsage()}`,
    };
  }

  const rootDir = args.rootDir ?? resolveDefaultPortalRoot();

  try {
    if (args.command === "status") {
      const report = evaluatePortalDrift(rootDir);
      const stdout = args.json ? JSON.stringify(report, null, 2) : formatDriftText(report);
      return { exitCode: 0, stdout, stderr: "" };
    }

    if (args.command === "stamp") {
      const state = stampPortalState(rootDir, {
        commit: args.commit,
        allowNoGit: args.allowNoGit,
      });
      const count = Object.keys(state.chapters).length;
      const commitShort = state.commit ? state.commit.slice(0, 12) : "no-git";
      const stdout = args.json
        ? JSON.stringify(state, null, 2)
        : `Stemplet ${count} kapitler (commit ${commitShort}) til state.json.`;
      return { exitCode: 0, stdout, stderr: "" };
    }

    if (args.command === "check") {
      const report = evaluatePortalDrift(rootDir);
      const hasDrift =
        report.driftedChapters > 0 ||
        report.missingSourceChapters > 0 ||
        report.freshChapters !== report.totalChapters;

      const payload = {
        ok: !hasDrift,
        strict: args.strict,
        ...report,
      };
      const stdout = args.json ? JSON.stringify(payload, null, 2) : formatDriftText(report);

      if (hasDrift && args.strict) {
        return {
          exitCode: 1,
          stdout,
          stderr: `DocsPortal strict check failed: ${report.summaryText} (${report.driftedChapters} drifted, ${report.missingSourceChapters} missing sources).`,
        };
      }
      return { exitCode: 0, stdout, stderr: "" };
    }

    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown command '${args.command}'.\n\n${formatUsage()}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `DocsPortal error: ${message}`,
    };
  }
}

if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const res = runDocsPortalCli(process.argv.slice(2));
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exit(res.exitCode);
}
