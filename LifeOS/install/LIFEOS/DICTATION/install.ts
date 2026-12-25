#!/usr/bin/env bun
/**
 * install.ts
 *
 * Convenience entrypoint that runs LifeOS Dictation setup followed by check.
 *
 * Usage:
 *   bun LIFEOS/DICTATION/install.ts [--dry-run]
 */

import { formatCheckReport, runCheck, runSetup } from "./Dictation";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");

  const setupReport = runSetup({ dryRun });
  const label = setupReport.dryRun ? " (dry-run)" : "";
  console.log(`== Setup (${setupReport.platform}${label}) ==`);
  for (const item of setupReport.actions) {
    console.log(`  [${item.action}] ${item.path} (${item.detail})`);
  }

  console.log("\n== Check ==");
  const checkReport = await runCheck();
  console.log(formatCheckReport(checkReport));

  if (setupReport.nextSteps.length > 0) {
    console.log("\n== Next steps ==");
    for (const step of setupReport.nextSteps) {
      console.log(`  - ${step}`);
    }
  }

  const setupBlocked = setupReport.actions.some((a) => a.action === "blocked");
  return setupBlocked || checkReport.hasFailures ? 1 : 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}
