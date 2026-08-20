#!/usr/bin/env node
/**
 * Drift check. **Run from a workstation**, after `clerk auth login`. Writes
 * nothing, ever — it reports and fails.
 *
 * The point is to notice a dashboard click. Configuration drifts when someone
 * changes a setting where it is convenient rather than where it is reviewed,
 * and without this the repository quietly becomes fiction while still looking
 * authoritative.
 *
 * It commits nothing on purpose. An earlier design had it write a snapshot of
 * live state back to the repository, which would mean an unattended job with a
 * production credential pushing Clerk's full config — including OAuth client
 * secrets — into a public repository, correct only for as long as the redaction
 * list stays ahead of every secret-shaped field Clerk ever adds. Reporting a
 * difference is nearly all of the value and none of that risk.
 */

import { managedInstances, applicationId, clerk, readJson, redact, render } from "./lib.mjs";

let drifted = false;

for (const instance of managedInstances()) {
  const { app, env, path } = instance;
  const label = `${app}/${env}`;
  try {
    const appId = applicationId(app);
    const desired = render(readJson(path));
    const live = clerk(["config", "pull", "--app", appId, "--instance", env]);
    delete live.config_version;

    const differences = diff(redact(desired), redact(live), "$");
    if (differences.length === 0) {
      console.log(`✓ ${label} matches`);
      continue;
    }

    drifted = true;
    console.error(`\n✗ ${label} has drifted — ${differences.length} difference(s):`);
    for (const d of differences.slice(0, 40)) console.error(`    ${d}`);
    if (differences.length > 40) console.error(`    … and ${differences.length - 40} more`);
  } catch (err) {
    drifted = true;
    console.error(`\n✗ ${label}: ${err.message}`);
  }
}

if (drifted) {
  console.error(
    "\nLive configuration differs from this repository.\n" +
      "Either someone changed it in the dashboard — in which case bring the change here, " +
      "as a reviewable diff — or Clerk added a field this repository does not declare, " +
      "in which case adopt it before the next apply resets it to its default."
  );
  process.exit(1);
}

console.log("\nNo drift.");

/**
 * Compare only what the repository declares. Clerk returns fields we do not
 * manage, and flagging those would make every run noisy enough to be ignored —
 * which is the same as not running it.
 */
function diff(desired, live, path) {
  const out = [];
  if (Array.isArray(desired)) {
    if (JSON.stringify(desired) !== JSON.stringify(live)) out.push(`${path}: ${json(live)} → ${json(desired)}`);
    return out;
  }
  if (desired && typeof desired === "object") {
    if (!live || typeof live !== "object") return [`${path}: ${json(live)} → ${json(desired)}`];
    for (const [k, v] of Object.entries(desired)) out.push(...diff(v, live[k], `${path}.${k}`));
    return out;
  }
  if (desired !== live) out.push(`${path}: ${json(live)} → ${json(desired)}`);
  return out;
}

// A declaration, not a const arrow: `diff` runs during the loop near the top of
// this module, before a const down here would be initialised. As a const it
// threw "Cannot access 'json' before initialization" the first time a real
// difference was found — which is the one moment this script has to work.
function json(v) {
  return JSON.stringify(v ?? null);
}
