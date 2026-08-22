#!/usr/bin/env node
/**
 * Plan, review, confirm, apply. **Run from a workstation**, after
 * `clerk auth login` — never from CI. See docs/security-model.md.
 *
 * Two phases, deliberately. Every instance is planned and shown before anything
 * is written, so approving one instance never means consenting blind to what a
 * later one will do.
 *
 * There is **no `--yes`**. An escape hatch would exist only for the CI path this
 * repository deliberately does not have, and it is what you would reach for in a
 * hurry — which is precisely when the prompt is earning its keep. `--yes` on the
 * underlying CLI calls is how `put --destructive` came to fire unattended in the
 * first place; the prompts here replace it rather than sitting in front of it.
 *
 * `npm run plan` runs the same planning code with no prompts and no writes.
 */

import { createInterface } from "node:readline/promises";
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applicationId, assertNotLockingOut, clerk, clerkRaw, managedInstances, redact } from "./lib.mjs";
import { completeForPut, declaredChanges, irreversible, isEmpty, planInstance, printPlan } from "./plan.mjs";

const planOnly = process.argv.includes("--dry-run");
const only = process.argv.find((a) => a.startsWith("--app="))?.split("=")[1];
const scratch = mkdtempSync(join(tmpdir(), "clerk-config-"));

if (process.argv.includes("--yes")) {
  console.error(
    "There is no --yes. Applying requires reading the plan and confirming it.\n" +
      "See the header of scripts/apply.mjs for why."
  );
  process.exit(2);
}

// ---- Phase 1: plan everything ----------------------------------------------

const instances = managedInstances().filter((i) => !only || i.app === only);
const plans = [];

for (const instance of instances) {
  try {
    plans.push(planInstance(instance, applicationId(instance.app)));
  } catch (err) {
    console.error(`\n✗ ${instance.app}/${instance.env}: ${err.message}`);
    console.error("\nNothing has been changed.");
    process.exit(1);
  }
}

const pending = plans.filter((p) => !isEmpty(p));
for (const plan of plans) printPlan(plan);

if (pending.length === 0) {
  console.log("\nEverything is in sync.");
  process.exit(0);
}

if (planOnly) {
  console.log("\nPlan only — nothing was changed.");
  process.exit(0);
}

// ---- Phase 2: confirm -------------------------------------------------------

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(
    "\napply requires an interactive terminal, and nothing has been changed.\n" +
      "Use `npm run plan` for a non-interactive report."
  );
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });

try {
  const { resets, deletes } = irreversible(pending);

  const summary = pending.map((p) => p.label).join(", ");
  const proceed = await rl.question(`\nApply to ${summary}? [y/N] `);
  if (proceed.trim().toLowerCase() !== "y") {
    console.log("Aborted. Nothing has been changed.");
    process.exit(0);
  }

  // Typed confirmation for the two things re-running with a corrected file
  // cannot undo. Escalating on everything would train the escalation away; the
  // token is the instance label rather than "yes" so that confirming requires
  // reading *which* instance is about to be damaged.
  for (const plan of pending) {
    const planResets = resets.filter((r) => r.label === plan.label);
    const planDeletes = deletes.filter((d) => d.label === plan.label);
    if (planResets.length === 0 && planDeletes.length === 0) continue;

    console.log(`\n${plan.label} has irreversible changes:`);
    for (const r of planResets) console.log(`    reset  ${r.path}`);
    for (const d of planDeletes) console.log(`    delete jwt template "${d.name}" — every request using it will 401`);

    const typed = await rl.question(`  Type "${plan.label}" to confirm: `);
    if (typed.trim() !== plan.label) {
      console.log("Did not match. Aborted, and nothing has been changed.");
      process.exit(0);
    }
  }
} finally {
  rl.close();
}

// ---- Phase 3: apply ---------------------------------------------------------

const applied = [];

for (const plan of pending) {
  try {
    console.log(`\n=== applying ${plan.label} ===`);

    // The plan was approved against a specific server state. If live moved while
    // it was on screen — another session, a dashboard tab — the approval no
    // longer describes what would happen.
    console.log("  checking nothing changed since the plan was shown…");
    const current = clerk(["config", "pull", "--app", plan.appId, "--instance", plan.env]);
    if (plan.configVersion !== null && current.config_version !== plan.configVersion) {
      throw new Error(
        `configuration changed since the plan was shown (${plan.configVersion} → ${current.config_version}). ` +
          "Re-run to see the current plan."
      );
    }

    if (plan.desired?.auth_access_control?.sign_up_mode === "restricted") {
      console.log("  checking sign-up would stay reachable (restricted mode)…");
      const users = clerk(["users", "list", "--app", plan.appId, "--instance", plan.env, "--json", "--limit", "1"]);
      assertNotLockingOut(plan.desired, { userCount: (users.data ?? []).length });
    }

    // `--destructive` needs every schema key present or Clerk 400s with
    // missing_config_keys — see completeForPut's comment in plan.mjs. The
    // committed file itself (plan.desired) stays sparse; only the payload
    // actually sent to Clerk gets padded out.
    const renderedPath = join(scratch, `${plan.app}-${plan.env}.json`);
    writeFileSync(renderedPath, JSON.stringify(completeForPut(plan.desired), null, 2));

    console.log("  replacing instance config…");
    clerkRaw(
      ["config", "put", "--app", plan.appId, "--instance", plan.env, "--file", renderedPath, "--destructive", "--yes"],
      { stdio: "inherit" }
    );
    applyTemplates(plan);
    console.log(`  ✓ ${plan.label} applied`);
    applied.push(plan);
  } catch (err) {
    // Stop rather than continue: a failure here is usually an expired session or
    // a Clerk outage, and pressing on would only produce more half-states.
    console.error(`\n✗ ${plan.label}: ${err.message}`);
    reportLedger(applied, plan, pending);
    process.exit(1);
  }
}

// ---- Phase 4: verify --------------------------------------------------------

console.log("\nVerifying…");
let verified = true;
for (const plan of applied) {
  const live = clerk(["config", "pull", "--app", plan.appId, "--instance", plan.env]);
  delete live.config_version;
  // Unredacted, this always "fails": Clerk never echoes a real secret back, only the
  // literal string "REDACTED" — comparing that against the value we just sent would flag
  // every secret field as never having taken, on every apply, forever. planInstance's own
  // pre-apply diff already redacts both sides for the same reason; this just matches it.
  const remaining = declaredChanges(redact(plan.desired), redact(live));
  if (remaining.length === 0) {
    console.log(`  ✓ ${plan.label}`);
  } else {
    verified = false;
    console.error(`  ✗ ${plan.label} — ${remaining.length} field(s) did not take:`);
    for (const c of remaining) console.error(`      ${c.path}`);
  }
}

if (!verified) {
  console.error("\nApplied, but live does not match the repository. Investigate before assuming it worked.");
  process.exit(1);
}
console.log("\nApplied and verified.");

function applyTemplates(plan) {
  for (const t of plan.templates) {
    const target = ["--app", plan.appId, "--instance", plan.env];
    if (t.action === "create") {
      console.log(`  + jwt template ${t.name}`);
      clerkRaw(["api", "/jwt_templates", ...target, "--file", bodyFile(t.name, t.template), "--yes"], {
        stdio: "inherit",
      });
    } else if (t.action === "update") {
      console.log(`  ~ jwt template ${t.name}`);
      clerkRaw(
        ["api", `/jwt_templates/${t.id}`, ...target, "-X", "PATCH", "--file", bodyFile(t.name, t.template), "--yes"],
        { stdio: "inherit" }
      );
    } else if (t.action === "delete") {
      console.log(`  - jwt template ${t.name}`);
      clerkRaw(["api", `/jwt_templates/${t.id}`, ...target, "-X", "DELETE", "--yes"], { stdio: "inherit" });
    }
  }
}

function bodyFile(name, template) {
  const path = join(scratch, `template-${name}.json`);
  writeFileSync(path, JSON.stringify(template));
  return path;
}

/** What actually landed, so a partial run leaves a readable state, not a trace. */
function reportLedger(done, failedPlan, all) {
  const untouched = all.filter((p) => p !== failedPlan && !done.includes(p));
  console.error("\n--- what happened ---");
  for (const p of done) console.error(`  applied   ${p.label}`);
  console.error(`  FAILED    ${failedPlan.label}  (may be partially applied)`);
  for (const p of untouched) console.error(`  untouched ${p.label}`);
  console.error("\nRe-run to see the current plan; already-applied instances will show as in sync.");
}
