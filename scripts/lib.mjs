/**
 * Shared helpers: discovering managed files, rendering secret placeholders,
 * and the guards that stand between a bad file and a broken auth instance.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, execSync } from "node:child_process";

export const APPS_DIR = "apps";

/**
 * Load `.env` if present, so local runs need no shell-specific incantation.
 *
 * `export FOO=…` is bash; PowerShell wants `$env:FOO=…` and cmd wants `set`.
 * A file sidesteps all three, and keeps a secret key out of shell history —
 * which matters more, because an `sk_` in a scrollback buffer is an `sk_` in a
 * screenshot. Gitignored. CI sets real environment variables and never has one.
 */
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

/** Fields that must never be committed, and must never render empty. */
const SECRET_FIELD = /(client_secret|private_key|secret_key|api_key|password)$/i;

/**
 * Every managed instance file: apps/<app>/<env>.json.
 * A missing prod.json means "no production instance", not "someone forgot" —
 * placeholder files would make those two indistinguishable.
 */
export function managedInstances() {
  const out = [];
  for (const app of readdirSync(APPS_DIR)) {
    for (const env of ["dev", "prod"]) {
      const path = join(APPS_DIR, app, `${env}.json`);
      if (existsSync(path)) out.push({ app, env, path });
    }
  }
  return out;
}

export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * Substitute ${VAR} from the environment.
 *
 * Fails closed, deliberately and in three ways. An unresolved or empty
 * placeholder in a `client_secret` would send `""` to Clerk and wipe working
 * production OAuth — a silent, total outage for that provider. Every branch
 * here exists because the alternative is destroying credentials we cannot
 * recover, so none of them may be softened into a warning.
 */
export function render(doc, env = process.env) {
  const missing = new Set();

  const walk = (node, path) => {
    if (typeof node === "string") {
      const rendered = node.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
        const value = env[name];
        if (value === undefined || value === "") {
          missing.add(`${name} (referenced at ${path})`);
          return "";
        }
        return value;
      });
      return rendered;
    }
    if (Array.isArray(node)) return node.map((v, i) => walk(v, `${path}[${i}]`));
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, `${path}.${k}`)]));
    }
    return node;
  };

  const result = walk(doc, "$");

  if (missing.size > 0) {
    throw new Error(`Unresolved placeholders:\n  - ${[...missing].join("\n  - ")}`);
  }

  // Belt and braces: catch a placeholder that was never ${}-shaped, and any
  // secret field that ended up empty by some route this function did not model.
  const leftovers = [];
  const emptySecrets = [];
  const audit = (node, path) => {
    if (typeof node === "string") {
      if (node.includes("${")) leftovers.push(path);
      return;
    }
    if (Array.isArray(node)) return node.forEach((v, i) => audit(v, `${path}[${i}]`));
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (SECRET_FIELD.test(k) && v === "" && wasPlaceholder(doc, `${path}.${k}`)) {
          emptySecrets.push(`${path}.${k}`);
        }
        audit(v, `${path}.${k}`);
      }
    }
  };
  audit(result, "$");

  if (leftovers.length > 0) throw new Error(`Unsubstituted "\${" remains at: ${leftovers.join(", ")}`);
  if (emptySecrets.length > 0) {
    throw new Error(`Secret fields rendered empty: ${emptySecrets.join(", ")}`);
  }

  return result;
}

/**
 * Was this path a placeholder in the source? An empty secret is only an error
 * when the file meant to supply one — development instances legitimately carry
 * `client_secret: ""`, because they use Clerk's shared OAuth credentials.
 */
function wasPlaceholder(source, path) {
  const parts = path.replace(/^\$\./, "").split(".");
  let node = source;
  for (const part of parts) {
    if (node === undefined || node === null) return false;
    node = node[part];
  }
  return typeof node === "string" && node.includes("${");
}

/** Strip secret values so a diff can be printed or logged safely. */
/**
 * Key-sorted JSON, for comparing two documents by content.
 *
 * `JSON.stringify` preserves insertion order, so comparing a committed file with
 * a pulled response that happens to order its keys differently reports a change
 * that does not exist — and, worse, invites "fixing" the file by matching an
 * order the vendor never promised. The instance-config diff walks paths and is
 * already immune; the template comparison stringifies, and is not.
 */
export function canonical(doc) {
  if (Array.isArray(doc)) return doc.map(canonical);
  if (doc && typeof doc === "object") {
    return Object.fromEntries(
      Object.keys(doc)
        .sort()
        .map((k) => [k, canonical(doc[k])])
    );
  }
  return doc;
}

export function redact(doc) {
  if (Array.isArray(doc)) return doc.map(redact);
  if (doc && typeof doc === "object") {
    return Object.fromEntries(
      Object.entries(doc).map(([k, v]) => [
        k,
        SECRET_FIELD.test(k) && typeof v === "string" && v !== "" ? "«redacted»" : redact(v),
      ])
    );
  }
  return doc;
}

/**
 * Refuse to lock the operator out of their own instance.
 *
 * `restricted` sign-up admits only users who already exist or hold an
 * invitation. **Not** the allowlist — per Clerk's own docs, "In Invite-only
 * and Waitlist modes, sign-ups are already restricted, so the allowlist
 * doesn't apply." An earlier version of this guard treated allowlist
 * membership as a valid way in under `restricted`, which is how
 * spacetraders/dev nearly got locked out with zero users: `apply` accepted
 * the flip because an allowlist identifier existed, and Clerk silently
 * refused to turn `allowlist_enabled` on in the same call — no error, just a
 * config that quietly didn't do what the plan said it would. The only
 * bootstrap that works once an OAuth-only instance has no users is: briefly
 * set `sign_up_mode: public`, sign in for real once, then flip back.
 */
export function assertNotLockingOut(doc, { userCount }) {
  if (doc?.auth_access_control?.sign_up_mode !== "restricted") return;
  if (userCount > 0) return;
  throw new Error(
    "Refusing to apply sign_up_mode=restricted: the instance has no users, so " +
      "nobody — including you — could sign up or sign in afterwards. The " +
      "allowlist does not help here; it only applies in `public` mode. Set " +
      "sign_up_mode to public, sign in once for real to create your account, " +
      "then apply restricted again."
  );
}

/**
 * Invoke the Clerk CLI.
 *
 * On Windows `clerk` is a `.cmd` shim, which Node refuses to exec directly, so
 * it has to go through a shell — and a shell means quoting every argument
 * ourselves. Request bodies are always passed as `--file` rather than `-d` for
 * the same reason: JSON through cmd.exe quoting is a bug waiting to happen.
 * CI is Linux, so this path exists purely so local runs behave identically.
 *
 * The Windows branch uses `execSync` with one pre-quoted command string rather
 * than `execFileSync(..., { shell: true })` with an args array. The latter is
 * exactly the shape Node's DEP0190 warns about — passing an args array
 * alongside `shell: true` used to get quoted for you, silently stopped, and
 * now just prints a warning on every call instead. `quote()` below already
 * does that quoting ourselves, so the fix is only ever passing it as a single
 * string, which has no array left for Node to warn about.
 */
const WINDOWS = process.platform === "win32";
const quote = (args) => (WINDOWS ? args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`) : args);

export function clerkRaw(args, options = {}) {
  console.error(`  → clerk ${args.join(" ")}`);

  const env = {
    ...process.env,
    // The extra cmd.exe hop on Windows can leave the CLI's own TTY
    // auto-detection ambiguous, and an ambiguous read defaults to human mode —
    // a spinner or prompt waiting on a stdin nothing is driving, which is
    // indistinguishable from a hang from the outside. Forcing agent mode
    // removes the guess.
    CLERK_MODE: "agent",
    ...options.env,
  };

  if (WINDOWS) {
    return execSync(["clerk", ...quote(args)].join(" "), { ...options, env });
  }
  return execFileSync("clerk", args, { ...options, env });
}

/** Run the Clerk CLI and parse its JSON, with the progress preamble stripped. */
export function clerk(args, options = {}) {
  const raw = clerkRaw(args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });

  // The signature of an expired `clerk auth login`. The CLI degrades to a
  // reduced, keyless config surface rather than failing, which produces a
  // confusing "unsupported config keys" error several steps later.
  if (/stored session has expired|isn't linked to an application/.test(raw)) {
    throw new Error(
      "Not authenticated to Clerk.\n" +
        "    Run `clerk auth login` and try again.\n" +
        "    Without it the CLI falls back to a secret-key path that cannot see\n" +
        "    auth_access_control, session claims or OAuth provider configuration."
    );
  }

  const start = raw.search(/^[[{]/m);
  if (start === -1) throw new Error(`No JSON in \`clerk ${args.join(" ")}\` output:\n${raw}`);
  return JSON.parse(raw.slice(start));
}

/**
 * application_id for an apps/<name>/ directory, resolved from Clerk itself.
 *
 * Needs an authenticated session, which is the whole reason this repository is
 * applied from a workstation rather than CI — see docs/security-model.md.
 */
export function applicationId(appDir) {
  const apps = clerk(["apps", "list", "--json"]);
  const rows = Array.isArray(apps) ? apps : apps.data ?? [];
  const match = rows.find((a) => a.name.toLowerCase() === appDir.toLowerCase());
  if (!match) {
    throw new Error(`No Clerk application named "${appDir}". Found: ${rows.map((r) => r.name).join(", ")}`);
  }
  return match.application_id;
}
