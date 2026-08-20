#!/usr/bin/env node
/**
 * Apply committed configuration to Clerk. Runs on `main`, with one instance
 * secret key per managed file.
 *
 * Order matters: instance config first, JWT templates second. A template can
 * reference claims the instance config establishes, never the reverse.
 *
 * Pass --dry-run to render, guard and diff without mutating anything.
 *
 * Uses `config patch`, not `put`, because `put` requires platform auth. That is
 * a smaller loss than it sounds — `put` on this schema is hazardous anyway: a
 * document missing `auth_attack_protection` silently wipes bot protection, user
 * lockout and enumeration protection, and a pulled document does not even
 * validate for writing. What is genuinely given up is "fields nobody declared
 * reset to their default"; the drift check narrows to declared fields to match.
 */

import { readdirSync, existsSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  APPS_DIR,
  assertNotLockingOut,
  clerk,
  clerkRaw,
  managedInstances,
  readJson,
  redact,
  render,
  secretKeyFor,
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
    const secretKey = secretKeyFor(instance);
    const rendered = render(readJson(path));

    // Lockout guard. Reads live state, so it cannot run in the credential-free
    // PR job — this is the one check that must happen at apply time.
    if (rendered?.auth_access_control?.sign_up_mode === "restricted") {
      const users = clerk(["users", "list", "--json", "--limit", "1"], { secretKey });
      const allowlist = clerk(["api", "/allowlist_identifiers"], { secretKey });
      assertNotLockingOut(rendered, {
        userCount: (users.data ?? []).length,
        allowlistCount: (allowlist.data ?? allowlist ?? []).length,
      });
    }

    const renderedPath = join(scratch, `${app}-${env}.json`);
    writeFileSync(renderedPath, JSON.stringify(rendered, null, 2));

    const args = ["config", "patch", "--file", renderedPath, "--yes"];
    if (dryRun) args.push("--dry-run");

    console.log(`\n=== ${label} ${dryRun ? "(dry run)" : ""} ===`);
    clerkRaw(args, { secretKey, stdio: "inherit" });

    applyTemplates({ app, env, secretKey, dryRun });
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
function applyTemplates({ app, secretKey, dryRun }) {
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

  const live = clerk(["api", "/jwt_templates"], { secretKey });
  const existing = new Map((live.data ?? live ?? []).map((t) => [t.name, t]));

  for (const [name, template] of desired) {
    const current = existing.get(name);
    if (!current) {
      console.log(`  + jwt template ${name}`);
      if (!dryRun) run(["api", "/jwt_templates", "--file", bodyFile(name, template), "--yes"], secretKey);
    } else if (JSON.stringify(redact(pick(current, template))) !== JSON.stringify(redact(template))) {
      console.log(`  ~ jwt template ${name}`);
      if (!dryRun) {
        run(["api", `/jwt_templates/${current.id}`, "-X", "PATCH", "--file", bodyFile(name, template), "--yes"], secretKey);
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
    if (!dryRun) run(["api", `/jwt_templates/${current.id}`, "-X", "DELETE", "--yes"], secretKey);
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

const run = (args, secretKey) => clerkRaw(args, { secretKey, stdio: "inherit" });
