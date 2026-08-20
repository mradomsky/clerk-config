# clerk-config

Clerk configuration as code for two independent applications: **spacetraders**
([V-M-Pioneer-Trading](https://github.com/V-M-Pioneer-Trading)) and
**stagehopper** ([mradomsky/stagehopper](https://github.com/mradomsky/stagehopper)).

They share no user pool, no session and no code. They live in one repository
because they share a vendor and a discipline: every setting that decides who may
sign in, and what they may do, is a file you can review in a diff — not a click
somebody made once and nobody can find again.

Sibling to [mradomsky/infrastructure](https://github.com/mradomsky/infrastructure),
which does the same job for AWS. Read
[docs/security-model.md](docs/security-model.md) for how this one is
*meaningfully weaker*, and why that could not be avoided.

## Layout

```text
apps/
  spacetraders/
    dev.json          # instance configuration, applied with `clerk config put`
    scopes.md         # the permission vocabulary and why each scope exists
  stagehopper/
    dev.json
    scopes.md
    templates.json    # JWT templates that must not be pruned
    jwt-templates/    # one file per template
schema/               # Clerk's own config schema, committed for offline validation
scripts/              # validate / apply / drift
```

A `prod.json` appears when a production instance exists. Its **absence means
there is no production instance** — placeholder files would make "not created
yet" and "someone forgot" indistinguishable.

## Changing something

1. Edit the file. Open a pull request.
2. CI validates it against Clerk's schema — **with no credentials**. See the
   security model for why that matters more than a nicer diff would.
3. Merge. `apply.yml` runs `clerk config patch` on every managed instance, then
   reconciles JWT templates.

To see the real before/after locally:

```bash
npm ci
cp .env.example .env   # then fill in the instance secret keys
npm run plan           # renders, guards, and dry-runs against live Clerk
```

`.env` is gitignored and loaded automatically. Prefer it over exporting in a
shell: it is identical on PowerShell, cmd and bash — none of which agree on
syntax — and it keeps an `sk_` out of scrollback, where it would eventually end
up in a screenshot. CI sets real environment variables and never has a `.env`.

## Two surfaces, one key per instance

Clerk splits along a seam that is not obvious until it bites:

| | Managed by |
|---|---|
| Instance settings — sign-up mode, session claims, OAuth providers, lifetimes | `clerk config patch` |
| JWT templates | `scripts/apply.mjs` reconciler |

JWT templates are **not** in the instance config document. They are Backend API
objects with their own CRUD, so they need their own reconciliation.

Both reach Clerk through **one instance secret key**, named by convention:
`apps/spacetraders/dev.json` → `CLERK_SECRET_KEY_SPACETRADERS_DEV`. Nothing
passes `--app` or `--instance`, because resolving those needs a Platform API
key — account-level, unscoped, and able to delete an application and all its
users. [docs/security-model.md](docs/security-model.md) has the full reasoning
and what scoping down costs.

## What is deliberately not here

**User-to-scope bindings.** `scopes.md` records the vocabulary and the reasoning;
which human holds which scope is applied by command:

```bash
clerk api /users/<user_id> -X PATCH \
  -d '{"public_metadata":{"scope":"fleet:control agent:reset"}}' --dry-run
```

The vocabulary is stable and worth reviewing. The binding is one row, changes
when people change, and does not need a public repository's permanence.

**Allowlist identifiers.** `allowlist_enabled` is configuration; the email
addresses on it are values, treated the same way `infrastructure` treats
`ADMIN_EMAILS`.

**Secrets.** There are **none today** — no committed file contains a
`${PLACEHOLDER}`, because development instances use Clerk's shared OAuth
credentials and an absent `client_id` is exactly what that means.

They arrive with the first `prod.json`: a production instance cannot use Clerk's
shared credentials, so its `connection_oauth_google` will carry
`${SPACETRADERS_GOOGLE_CLIENT_ID}` and `${..._SECRET}`, rendered from GitHub
Actions secrets at apply time. `render()` in `scripts/lib.mjs` fails closed on an
unresolved or empty placeholder, because sending `""` to a `client_secret` does
not error — it silently destroys working production OAuth. The workflows do not
reference those secrets yet; wiring up what does not exist would be the same
mistake as committing empty `prod.json` files.

## Two things worth knowing before you touch this

**`patch`, not `put` — and the surface is reduced.** `put` needs platform auth,
which this repository deliberately does not hold. So undeclared fields keep
whatever they currently hold instead of resetting to defaults, and the drift
check compares only declared fields to stay honest about that.

The CLI also warns that the secret-key path *"covers fewer settings"*. Which
settings are outside it is undocumented; the practical test is whether
`npm run plan` shows a field in its diff. **Anything it will not show cannot be
managed here** and remains a dashboard click.

The committed files still carry every section they can, because `put` — had it
been available — is hazardous on this schema: a document missing
`auth_attack_protection` wipes bot protection, user lockout and enumeration
protection.

**Pull and put are not symmetric.** Pulled config renders unset fields as `null`
or `""`, which the write schema rejects. Committed files are normalised: nulls
dropped, disabled providers dropped, and empty credentials removed from enabled
providers (a development instance uses Clerk's shared OAuth credentials, which is
what an empty `client_id` means).

## Current state

**Nothing has been applied yet, and one thing needs verifying first.** Set
`CLERK_SECRET_KEY_SPACETRADERS_DEV` from the dashboard and run:

```bash
npm run plan
```

If the diff shows `sign_up_mode` and `session.claims`, both are inside the
secret-key surface and this design holds. If either is missing, that setting is
outside it and has to stay a dashboard click — say so here rather than leaving a
file that quietly does nothing.


- **spacetraders/dev** — declares `sign_up_mode: restricted` with
  `allowlist_enabled`. The instance has **no users**, so apply will refuse until
  an allowlist identifier exists. That guard is deliberate; add yourself first:
  ```bash
  clerk api /allowlist_identifiers --app <app_id> --instance dev -d '{"identifier":"you@example.com"}'
  ```
- **stagehopper/dev** — captured as-is. Sign-up is public by design; it is a
  room-sharing app for friends and a closed instance breaks the product.
  Apple and Facebook are enabled alongside Google — worth confirming that is
  intended, since both need real credentials in production.
- **stagehopper's `apigw` JWT template is not yet captured.** It exists on the
  development instance, created by hand while building
  [stagehopper#97](https://github.com/mradomsky/stagehopper/pull/97). Until its
  definition is committed here, `templates.json` is absent and the prune guard
  has nothing to protect.
