/**
 * @file Building and rendering a plan, shared by `plan`, `apply` and `drift`.
 *
 * One implementation on purpose. If the three commands computed changes
 * separately they would eventually disagree about what is at risk, and the one
 * that under-reported would be the one somebody trusted.
 *
 * A plan has three parts, and the second is the one nothing in this repository
 * used to see:
 *
 *   changes  — a field this repository declares differs from live
 *   resets   — live holds a field this repository does NOT declare, so
 *              `put --destructive` will reset it. Invisible to a declared-field
 *              diff, which is exactly what `drift` used to be.
 *   templates — JWT templates to create, update or delete
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { APPS_DIR, canonical, clerk, readJson, redact, render } from "./lib.mjs";

let schemaCache = null;
const schema = () => (schemaCache ??= readJson("schema/instance-config.schema.json"));

/** The schema's documented default for a dotted config path, or undefined. */
function schemaDefault(path) {
  let node = schema();
  for (const part of path.split(".")) {
    node = node?.properties?.[part];
    if (!node) return undefined;
  }
  return node.default;
}

/**
 * Fields live Clerk holds that this repository does not declare — the blast
 * radius of `--destructive`.
 *
 * Filtered to **material** resets: one whose live value already equals the
 * schema's documented default changes nothing when reset. Without that filter
 * every run would list the ~30 disabled OAuth providers the committed documents
 * deliberately omit, and a wall of noise is read exactly as carefully as no
 * report at all.
 *
 * The filter trusts Clerk's documented defaults, which are not guaranteed to
 * match what a given instance was created with. It is a good filter, not a
 * proof. If something real ever hides behind it, report every reset instead and
 * live with the noise.
 */
export function materialResets(desired, live, path = "", out = []) {
  if (!live || typeof live !== "object" || Array.isArray(live)) return out;

  for (const [key, liveValue] of Object.entries(live)) {
    if (key === "config_version") continue;
    const here = path ? `${path}.${key}` : key;
    const declared = desired?.[key];

    if (declared === undefined) {
      collectMaterialLeaves(liveValue, here, out);
    } else if (liveValue && typeof liveValue === "object" && !Array.isArray(liveValue)) {
      materialResets(declared, liveValue, here, out);
    }
  }
  return out;
}

function collectMaterialLeaves(value, path, out) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) collectMaterialLeaves(v, `${path}.${k}`, out);
    return;
  }
  const fallback = schemaDefault(path);
  const isNoop =
    value === fallback ||
    (fallback === undefined && (value === null || value === "" || value === false));
  if (!isNoop) out.push({ path, live: value, resetTo: fallback });
}

/**
 * The schema's default-shaped value for a property node, or undefined if it
 * declares no default at all — a secret field like `client_id`/`client_secret`
 * has no documented default, so it is omitted rather than padded with `""`,
 * matching what Clerk's own GET already returns for an untouched provider.
 */
function schemaDefaultValue(node) {
  if (!node) return undefined;
  if ("default" in node) return node.default;
  if (node.type === "object" && node.properties) {
    const out = {};
    for (const [k, propSchema] of Object.entries(node.properties)) {
      const v = schemaDefaultValue(propSchema);
      if (v !== undefined) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return undefined;
}

/**
 * `config put --destructive` rejects a request body that omits a schema-declared
 * top-level key entirely (`missing_config_keys`) — it does not treat omission as
 * "reset this to its default" the way `materialResets` above assumes. Filling
 * every undeclared top-level key with its schema-default shape right before the
 * PUT satisfies the API while keeping committed instance files sparse (only real
 * decisions, the same convention `materialResets`'s no-op filter already
 * depends on) — `apps/<app>/<env>.json` never needs a stub block for a provider
 * nobody has touched.
 *
 * Discovered when `stagehopper/prod` — declaring only apple, facebook and google
 * — failed with `missing_config_keys` naming the other ~26 providers plus
 * `session`, none of which this repository has ever declared for any app.
 */
export function completeForPut(desired) {
  const out = { ...desired };
  for (const [key, propSchema] of Object.entries(schema().properties)) {
    if (key in out) continue;
    const fallback = schemaDefaultValue(propSchema);
    if (fallback !== undefined) out[key] = fallback;
  }
  return out;
}

/** Differences in fields this repository declares. Ordered live → desired. */
export function declaredChanges(desired, live, path = "$") {
  const out = [];
  if (Array.isArray(desired)) {
    if (JSON.stringify(desired) !== JSON.stringify(live)) out.push({ path, from: live, to: desired });
    return out;
  }
  if (desired && typeof desired === "object") {
    if (!live || typeof live !== "object") return [{ path, from: live, to: desired }];
    for (const [k, v] of Object.entries(desired)) out.push(...declaredChanges(v, live[k], `${path}.${k}`));
    return out;
  }
  if (desired !== live) out.push({ path, from: live, to: desired });
  return out;
}

/** Desired JWT templates for an app, keyed by name, with the prune manifest. */
export function desiredTemplates(app) {
  const dir = join(APPS_DIR, app, "jwt-templates");
  const manifestPath = join(APPS_DIR, app, "templates.json");
  const required = new Set(existsSync(manifestPath) ? readJson(manifestPath).required ?? [] : []);
  const templates = new Map(
    (existsSync(dir) ? readdirSync(dir) : [])
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const t = render(readJson(join(dir, f)));
        return [t.name, t];
      })
  );
  return { templates, required };
}

/** Compare only the fields the repository declares; Clerk adds id, timestamps. */
const pick = (live, desired) => Object.fromEntries(Object.keys(desired).map((k) => [k, live[k]]));

/**
 * Everything one instance would change, plus the `config_version` observed
 * while computing it — the token `apply` re-checks before mutating, so a plan
 * approved against one state cannot be applied to another.
 */
export function planInstance({ app, env, path }, appId) {
  console.error(`\nPlanning ${app}/${env}…`);
  const desired = render(readJson(path));
  const live = clerk(["config", "pull", "--app", appId, "--instance", env]);
  const configVersion = live.config_version ?? null;
  delete live.config_version;

  // `GET /jwt_templates` answers with a bare array, not the `{ data: [...] }`
  // envelope most list endpoints use. Reading `.data` off it yielded undefined,
  // so this map was always empty: every declared template reported "create" even
  // when identical, and the prune loop below — which iterates it — could never
  // fire. `templates.json` and the type-the-instance-name confirmation were both
  // unreachable as a result. Same normalisation lib.mjs already does for /apps.
  const liveTemplateList = clerk(["api", "/jwt_templates", "--app", appId, "--instance", env]) ?? [];
  const liveTemplates = new Map(
    (Array.isArray(liveTemplateList) ? liveTemplateList : (liveTemplateList.data ?? [])).map((t) => [
      t.name,
      t
    ])
  );
  const { templates, required } = desiredTemplates(app);

  const templateActions = [];
  for (const [name, template] of templates) {
    const current = liveTemplates.get(name);
    if (!current) templateActions.push({ action: "create", name, template });
    else if (
      JSON.stringify(canonical(redact(pick(current, template)))) !==
      JSON.stringify(canonical(redact(template)))
    ) {
      templateActions.push({ action: "update", name, template, id: current.id });
    }
  }
  for (const [name, current] of liveTemplates) {
    if (templates.has(name)) continue;
    if (required.has(name)) {
      templateActions.push({ action: "keep", name, reason: "still listed in templates.json" });
      continue;
    }
    templateActions.push({ action: "delete", name, id: current.id });
  }

  return {
    app,
    env,
    label: `${app}/${env}`,
    appId,
    desired,
    configVersion,
    changes: declaredChanges(redact(desired), redact(live)),
    resets: materialResets(desired, live),
    templates: templateActions,
  };
}

export const isEmpty = (plan) =>
  plan.changes.length === 0 &&
  plan.resets.length === 0 &&
  plan.templates.every((t) => t.action === "keep");

const show = (v) => JSON.stringify(v ?? null);

/** Print one instance's plan. Returns true if anything would change. */
export function printPlan(plan) {
  if (isEmpty(plan)) {
    console.log(`\n${plan.label}: already in sync`);
    return false;
  }

  console.log(`\n=== ${plan.label} ===`);

  if (plan.changes.length > 0) {
    console.log(`\n  Changes (${plan.changes.length}):`);
    for (const c of plan.changes) console.log(`    ~ ${c.path}: ${show(c.from)} → ${show(c.to)}`);
  }

  if (plan.resets.length > 0) {
    console.log(`\n  RESETS (${plan.resets.length}) — live values this repository does not declare.`);
    console.log("  `put --destructive` will set each back to its default:");
    for (const r of plan.resets) console.log(`    ! ${r.path}: ${show(r.live)} → ${show(r.resetTo)}`);
  }

  const actions = plan.templates.filter((t) => t.action !== "keep");
  if (actions.length > 0) {
    console.log(`\n  JWT templates (${actions.length}):`);
    for (const t of actions) {
      const mark = { create: "+", update: "~", delete: "-" }[t.action];
      const note = t.action === "delete" ? "  ← every request using it will 401" : "";
      console.log(`    ${mark} ${t.name}${note}`);
    }
  }
  for (const t of plan.templates.filter((t) => t.action === "keep")) {
    console.log(`\n  ! template "${t.name}" has no file but is ${t.reason} — not pruning`);
  }

  return true;
}

/** Changes that cannot be undone by re-running with a corrected file. */
export const irreversible = (plans) => ({
  resets: plans.flatMap((p) => p.resets.map((r) => ({ label: p.label, ...r }))),
  deletes: plans.flatMap((p) =>
    p.templates.filter((t) => t.action === "delete").map((t) => ({ label: p.label, name: t.name }))
  ),
});
