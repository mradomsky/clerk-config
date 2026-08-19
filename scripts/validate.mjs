#!/usr/bin/env node
/**
 * Pull-request check. Runs with **no Clerk credentials**, deliberately.
 *
 * This repository is public, so a pull request from a fork would otherwise
 * execute in a job holding a Platform API key that can delete either Clerk
 * application and every user in it. There is no key scoping and no OIDC
 * federation to fall back on, so the only safe answer is for the PR job to
 * hold nothing at all.
 *
 * What that costs: this cannot show a real before/after diff. What it still
 * catches: schema violations, typos, unknown fields, secrets committed by
 * accident, and template manifests that disagree with the files on disk —
 * which is nearly every mistake anyone actually makes here. Drift is caught
 * separately by a scheduled job on main, where the key already lives.
 */

// Clerk's schema declares draft 2020-12; Ajv's default export is draft-07.
import Ajv from "ajv/dist/2020.js";
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APPS_DIR, managedInstances, readJson } from "./lib.mjs";

const schema = readJson("schema/instance-config.schema.json");
const ajv = new Ajv({ allErrors: true, strict: false });
const validateInstance = ajv.compile(schema);

const problems = [];
const note = (where, message) => problems.push(`${where}: ${message}`);

const instances = managedInstances();
if (instances.length === 0) note(APPS_DIR, "no managed instance files found");

for (const { app, env, path } of instances) {
  let doc;
  try {
    doc = readJson(path);
  } catch (err) {
    note(path, `not valid JSON — ${err.message}`);
    continue;
  }

  if (!validateInstance(doc)) {
    for (const e of validateInstance.errors.slice(0, 20)) {
      note(path, `${e.instancePath || "$"} ${e.message}`);
    }
  }

  // config_version is server-side metadata. Committing it invites a stale
  // value to collide with the live one on apply.
  if ("config_version" in doc) note(path, "remove `config_version` — it is server state, not configuration");

  // A committed secret is the failure this repo must never have. Development
  // instances legitimately carry "" (Clerk's shared OAuth credentials);
  // production must use a ${PLACEHOLDER}.
  walkSecrets(doc, "$", (fieldPath, value) => {
    if (value === "") return;
    if (/^\$\{[A-Z0-9_]+\}$/.test(value)) return;
    note(path, `${fieldPath} looks like a committed secret — use \${PLACEHOLDER} instead`);
  });

  if (env === "prod" && doc?.auth_access_control?.sign_up_mode === undefined) {
    note(path, "production instance does not declare auth_access_control.sign_up_mode");
  }
}

// JWT templates: the manifest and the files on disk must agree, because the
// gap between them is exactly where an accidental prune lives.
for (const app of readdirSync(APPS_DIR)) {
  const manifestPath = join(APPS_DIR, app, "templates.json");
  const dir = join(APPS_DIR, app, "jwt-templates");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  const onDisk = new Set(files.map((f) => f.replace(/\.json$/, "")));

  if (!existsSync(manifestPath)) {
    if (onDisk.size > 0) note(manifestPath, `missing, but ${dir} contains ${[...onDisk].join(", ")}`);
    continue;
  }

  const required = new Set(readJson(manifestPath).required ?? []);
  for (const name of required) {
    if (!onDisk.has(name)) {
      note(manifestPath, `requires template "${name}" but ${dir}/${name}.json does not exist`);
    }
  }
  for (const name of onDisk) {
    const t = readJson(join(dir, `${name}.json`));
    if (t.name !== name) note(join(dir, `${name}.json`), `"name" is "${t.name}" but the file is ${name}.json`);
    if (!t.claims || typeof t.claims !== "object") note(join(dir, `${name}.json`), "missing a `claims` object");
    if (JSON.stringify(t.claims ?? {}).includes("unsafe_metadata")) {
      note(
        join(dir, `${name}.json`),
        "claims read from unsafe_metadata, which the signed-in user can write from the browser — " +
          "any account could grant itself this claim. Use public_metadata."
      );
    }
  }
}

function walkSecrets(node, path, fn) {
  if (Array.isArray(node)) return node.forEach((v, i) => walkSecrets(v, `${path}[${i}]`, fn));
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string" && /(client_secret|private_key|secret_key|api_key|password)$/i.test(k)) fn(`${path}.${k}`, v);
      else walkSecrets(v, `${path}.${k}`, fn);
    }
  }
}

if (problems.length > 0) {
  console.error(`${problems.length} problem(s):\n`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}

console.log(`OK — ${instances.length} instance file(s) validated, no credentials used.`);
