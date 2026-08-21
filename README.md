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
3. Merge, then apply **from your workstation**:

```bash
npm ci
clerk auth login     # once, until the session expires
npm run plan         # dry run against live Clerk — always first
npm run apply
npm run drift        # prove live now matches the repository
```

**Nothing applies from CI, and no Clerk credential is stored anywhere.** That is
deliberate, not a limitation: the only credential that would let a pipeline do
this is a reseller-grade Platform API key that can delete an application and
every user in it. `mradomsky/infrastructure` draws the same line around
`bootstrap/`, and for the same reason — something that can revoke your ability
to log in should require you to be logged in.

The cost is that merging no longer implies applying. `npm run drift` is how you
notice, and it is worth running after every merge rather than only on a hunch.

### What `npm run apply` does

Plans **every** instance first, shows the whole blast radius, then asks — so
approving one instance never means consenting blind to what a later one will do.

The plan has three sections, and the second is the one that matters:

| | |
|---|---|
| **Changes** | a field this repository declares differs from live |
| **RESETS** | live holds a value this repository does *not* declare, so `put --destructive` will reset it |
| **Templates** | JWT templates to create, update or delete |

Then:

- `y/N` for ordinary changes.
- **Typing the instance label** — `spacetraders/dev`, not `yes` — when the plan
  contains a reset or a template deletion. Those are the two things re-running
  with a corrected file cannot undo, and typing the name forces you to read
  *which* instance you are about to damage. Escalating on everything would just
  train the escalation away.
- Re-checks `config_version` immediately before writing, so a plan approved
  against one server state cannot be applied to another.
- Verifies afterwards by re-reading live, turning "no error" into evidence.
- Stops at the first failure and prints a ledger of what landed, because a
  failure here is usually an expired session and pressing on only makes more
  half-states.

**There is no `--yes`.** It would exist only for the CI path this repository
deliberately does not have, and it is what you would reach for in a hurry —
exactly when the prompt is earning its keep. Passing it exits 2. A non-terminal
stdin refuses rather than proceeding, so a piped or scripted run cannot slip
through.

## Two surfaces

Clerk splits along a seam that is not obvious until it bites:

| | Managed by |
|---|---|
| Instance settings — sign-up mode, session claims, OAuth providers, lifetimes | `clerk config put` |
| JWT templates | `scripts/apply.mjs` reconciler |

JWT templates are **not** in the instance config document. They are Backend API
objects with their own CRUD, so they need their own reconciliation.

Both reach Clerk through your `clerk auth login` session. An **instance secret
key is not sufficient** — this was tried, and on an `sk_` the CLI treats the
application as unclaimed and exposes a much smaller vocabulary that contains
none of `auth_access_control`, `session` or the OAuth providers.
[docs/security-model.md](docs/security-model.md) has the evidence and the two
credentials that were rejected.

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

**`put` resets what you do not declare.** That is the point, and it has teeth: a
document missing `auth_attack_protection` wipes bot protection, user lockout and
enumeration protection. The committed files therefore carry every section.
**Always `npm run plan` first.**

That once excluded disabled OAuth providers, on the reasoning that an omitted
provider resets to "disabled" — a no-op. It is not quite a no-op. Omitting
`connection_oauth_apple` leaves `authenticatable` resetting to its default
`true`, which `plan` correctly reports as a RESET on every future run. The
behaviour is harmless — `authenticatable` means nothing on a provider that is
off — but a permanent RESET entry costs the thing RESETs exist to buy, since it
demands the type-the-instance-name confirmation forever. Escalating on
everything trains the escalation away. Disabled providers are therefore declared
explicitly, `enabled: false`, and the plan stays quiet enough that a real reset
is visible.

It has teeth in smaller ways too. The first real `npm run drift` caught
`organization_settings.domains_default_role` about to be overwritten with `""`
by a committed file — a field nobody had thought about, heading for an
unintended change. That is the whole argument for the drift check in one line.

**Pull and put are not symmetric.** Pulled config renders unset fields as `null`
or `""`, which the write schema rejects. Committed files are normalised: nulls
dropped, and empty credentials removed from enabled providers (a development
instance uses Clerk's shared OAuth credentials, which is what an empty
`client_id` means). Disabled providers are kept and declared `enabled: false`,
for the reason above.

## Current state

**Nothing has been applied yet.** `npm run drift` currently reports exactly the
three intended spacetraders changes and a clean stagehopper, which is the
expected state before a first apply:

```
✗ spacetraders/dev has drifted — 3 difference(s):
    $.auth_access_control.allowlist_enabled: false → true
    $.auth_access_control.sign_up_mode: "public" → "restricted"
    $.session: null → {"claims":{"scope":"{{user.public_metadata.scope}}"}}
✓ stagehopper/dev matches
```


- **spacetraders/dev** — declares `sign_up_mode: restricted` with
  `allowlist_enabled`. The instance has **no users**, so apply will refuse until
  an allowlist identifier exists. That guard is deliberate; add yourself first:
  ```bash
  clerk api /allowlist_identifiers --app <app_id> --instance dev -d '{"identifier":"you@example.com"}'
  ```
- **stagehopper/dev** — matches live. Sign-up is public by design; it is a
  room-sharing app for friends and a closed instance breaks the product. Google
  is the only OAuth provider: Apple and Facebook were enabled and have been
  turned off, and phone authentication with them. Both are recorded here as
  declared-disabled rather than deleted, so the file states the decision instead
  of merely omitting it.
- **stagehopper's `apigw` JWT template is now captured** in
  `apps/stagehopper/jwt-templates/apigw.json`, after being created by hand while
  building [stagehopper#97](https://github.com/mradomsky/stagehopper/pull/97).
  `npm run plan` should report it as no change; if it reports *create*, the file
  and the live instance have diverged and the file is wrong.

  `templates.json` lists it as required. `validate.mjs` rejects a
  `jwt-templates/` directory with no manifest beside it, so the manifest is the
  declared inventory rather than an optional guard — the two are cross-checked in
  both directions, which is what closes the gap an accidental prune lives in.
