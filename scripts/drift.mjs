#!/usr/bin/env node
/**
 * Drift check. **Run from a workstation**, after `clerk auth login`. Writes
 * nothing, ever — it reports and fails.
 *
 * The point is to notice a dashboard click, and — since nothing applies from CI
 * — to notice a merge nobody applied. Configuration drifts when someone changes
 * a setting where it is convenient rather than where it is reviewed, and
 * without this the repository quietly becomes fiction while still looking
 * authoritative.
 *
 * It reports **material resets** as well as declared-field differences. An
 * earlier version compared only declared fields, which meant it could print
 * "matches" while live held values the next `put --destructive` would wipe —
 * the tool you are told to trust, silent about the only irreversible thing.
 *
 * It commits nothing on purpose. An earlier design had it write a snapshot of
 * live state back to the repository, which would put an automated job in the
 * business of pushing Clerk's config — OAuth client secrets included — into a
 * public repository, correct only for as long as a redaction list stays ahead of
 * every secret-shaped field Clerk ever adds. Reporting a difference is nearly
 * all of the value and none of that risk.
 */

import { applicationId, managedInstances } from "./lib.mjs";
import { isEmpty, planInstance, printPlan } from "./plan.mjs";

let drifted = false;

for (const instance of managedInstances()) {
  const label = `${instance.app}/${instance.env}`;
  try {
    const plan = planInstance(instance, applicationId(instance.app));
    if (isEmpty(plan)) {
      console.log(`✓ ${label} matches`);
      continue;
    }
    drifted = true;
    printPlan(plan);
  } catch (err) {
    drifted = true;
    console.error(`\n✗ ${label}: ${err.message}`);
  }
}

if (drifted) {
  console.error(
    "\nLive configuration differs from this repository.\n" +
      "  · Changes — someone edited the dashboard, or a merge was never applied.\n" +
      "    Bring dashboard edits here as a reviewable diff, or run `npm run apply`.\n" +
      "  · RESETS — live holds values this repository does not declare, and the\n" +
      "    next apply will destroy them. Declare them here first if they matter."
  );
  process.exit(1);
}

console.log("\nNo drift.");
