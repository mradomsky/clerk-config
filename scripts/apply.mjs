#!/usr/bin/env node
/**
 * Apply committed configuration to Clerk. **Run from a workstation**, after
 * `clerk auth login` — never from CI. See docs/security-model.md for why: the
 * only credential that would let CI do this is a reseller-grade Platform API
 * key that can delete an application and every user in it, which is wildly
 * disproportionate to changing two settings.
 *
 * Order matters: instance config first, JWT templates second. A template can
 * reference claims the instance config establishes, never the reverse.
 *
 * Pass --dry-run to render, guard and diff without mutating anything. Always
 * do that first — `put --destructive` is not a verb to run hopefully.
 */

import { readdirSync, existsSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  APPS_DIR,
  applicationId,
  assertNotLockingOut,
  clerk,
  clerkRaw,
  managedInstances,
  readJson,
  redact,
  render,
} from "./lib.mjs";

const dryRun = process.argv.includes("--dry-run");
const only = process.argv.find((a) => a.startsWith("--app="))?.split("=")[1];
const scratch = mkdtempSync(join(tmpdir(), "clerk-config-"));

let failed = false;

for (const instance of managedInstances()) {
  const { app, env, path } = instance;
  if (only && app !== only) continue;
  const label = `${app}/${env}`;
  try {
    const appId = applicationId(app);
    const rendered = render(readJson(path));

    // Lockout guard. Reads live state, so it cannot run in the credential-free
    // PR job — this is the one check that must happen at apply time.
    if (rendered?.auth_access_control?.sign_up_mode === "restricted") {
      const users = clerk(["users", "list", "--app", appId, "--instance", env, "--json", "--limit", "1"]);
      const allowlist = clerk(["api", "/allowlist_identifiers", "--app", appId, "--instance", env]);
      assertNotLockingOut(rendered, {
        userCount: (users.data ?? []).length,
        allowlistCount: (allowlist.data ?? allowlist ?? []).length,
      });
    }

    const renderedPath = join(scratch, `${app}-${env}.json`);
    writeFileSync(renderedPath, JSON.stringify(rendered, null, 2));

    const args = ["config", "put", "--app", appId, "--instance", env, "--file", renderedPath, "--destructive", "--yes"];
    if (dryRun) args.push("--dry-run");

    console.log(`\n=== ${label} ${dryRun ? "(dry run)" : ""} ===`);
    clerkRaw(args, { stdio: "inherit" });

    applyTemplates({ app, env, appId, dryRun });
  } catch (err) {
    failed = true;
    console.error(`\n✗ ${label}: ${err.message}`);
  }
}

if (failed) process.exit(1);
console.log(dryRun ? "\nDry run complete — nothing was changed." : "\nApplied.");

/**
 * JWT templates are Backend API objects, not instance configuration, so they
 * need their own reconciliation: create what is missing, update what differs,
 * and prune what the repository no longer declares.
 *
 * Pruning is guarded. A template an API Gateway authorizer points at is a hard
 * dependency — deleting it does not degrade auth, it stops every request with a
 * 401. So a template still listed in `templates.json` is never pruned even if
 * its file is gone. Removing one is deliberately two pull requests: drop it
 * from `required`, then delete the file.
 */
function applyTemplates({ app, env, appId, dryRun }) {
  const dir = join(APPS_DIR, app, "jwt-templates");
  const manifestPath = join(APPS_DIR, app, "templates.json");
  if (!existsSync(dir) && !existsSync(manifestPath)) return;

  const required = new Set(existsSync(manifestPath) ? readJson(manifestPath).required ?? [] : []);
  const desired = new Map(
    (existsSync(dir) ? readdirSync(dir) : [])
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const t = render(readJson(join(dir, f)));
        return [t.name, t];
      })
  );

  const live = clerk(["api", "/jwt_templates", "--app", appId, "--instance", env]);
  const existing = new Map((live.data ?? live ?? []).map((t) => [t.name, t]));

  for (const [name, template] of desired) {
    const current = existing.get(name);
    if (!current) {
      console.log(`  + jwt template ${name}`);
      if (!dryRun) run(["api", "/jwt_templates", "--app", appId, "--instance", env, "--file", bodyFile(name, template), "--yes"]);
    } else if (JSON.stringify(redact(pick(current, template))) !== JSON.stringify(redact(template))) {
      console.log(`  ~ jwt template ${name}`);
      if (!dryRun) {
        run(["api", `/jwt_templates/${current.id}`, "--app", appId, "--instance", env, "-X", "PATCH", "--file", bodyFile(name, template), "--yes"]);
      }
    }
  }

  for (const [name, current] of existing) {
    if (desired.has(name)) continue;
    if (required.has(name)) {
      console.log(`  ! jwt template ${name} has no file but is still listed in templates.json — not pruning`);
      continue;
    }
    console.log(`  - jwt template ${name}`);
    if (!dryRun) run(["api", `/jwt_templates/${current.id}`, "--app", appId, "--instance", env, "-X", "DELETE", "--yes"]);
  }
}

/** Write a request body to disk; see clerkRaw for why bodies are never inline. */
function bodyFile(name, template) {
  const path = join(scratch, `template-${name}.json`);
  writeFileSync(path, JSON.stringify(template));
  return path;
}

/** Compare only the fields the repository declares; Clerk adds id, timestamps. */
const pick = (live, desired) => Object.fromEntries(Object.keys(desired).map((k) => [k, live[k]]));

const run = (args) => clerkRaw(args, { stdio: "inherit" });
