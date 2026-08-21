# Security model

How this repository is allowed to touch Clerk, and where it is weaker than its
AWS sibling.

## Where this is applied, and why not from CI

**This repository holds no Clerk credential, and neither does its CI.** Applying
is done from a workstation, by a human with a live `clerk auth login` session.

That is not a limitation being worked around. `mradomsky/infrastructure` already
draws the same line for the same reason:

> `bootstrap/` is applied from a workstation, never from CI, because it manages
> the OIDC provider and the CI roles themselves — a bad run there could
> otherwise break its own trust and lock everyone out.

This repository is that class. It configures the authentication system itself; a
bad apply locks the operator out of their own instances, which is precisely why
`scripts/apply.mjs` carries a lockout guard. Something that can revoke your
ability to log in should require you to be logged in.

Clerk's missing OIDC federation forced the question earlier than it would
otherwise have arisen. The answer would have been the same.

### The credential, and the one we refused

Three credentials could in principle reach Clerk from a pipeline. Two were
tested and one was refused; the record matters because the obvious choice is the
wrong one.

**Instance secret key (`sk_`) — tested, insufficient.** Scoped to a single
instance, cannot enumerate or delete applications: an excellent credential to
leave in CI. It simply cannot do this job. On an `sk_` the CLI treats the
application as *unclaimed and keyless* and exposes a different, far smaller
configuration vocabulary:

```
Supported: instance, communication, restrictions, organization_settings,
           protect, oauth_application_settings, instance_settings
```

`auth_access_control`, `session`, `connection_oauth_google` — everything this
repository manages — are outside it. Confirmed by pulling the reduced document,
not inferred from the error.

**Clerk M2M tokens — wrong layer.** They authenticate machines to *your
application*. They say nothing about your Clerk account and cannot configure an
instance.

**Platform API key — refused.** It is the documented headless path and it would
work. It is also the *partner/reseller* surface, for "creating and managing
Clerk applications, domains, transfers and users **on behalf of end
customers**". That is why it can:

```
DELETE  /platform/applications/{applicationID}    Delete an application
```

Account-level, no read-only variant, no per-resource scoping, and gated behind a
beta request. Holding a reseller-grade credential in a public repository's CI in
order to change two settings is disproportionate, and no engineering on this side
makes it proportionate.

**So: no stored credential at all.** Applying uses a human's `clerk auth login`
session, which grants the full configuration document, expires on its own, and
lives in an OS keychain rather than a CI secret store.

### What that costs

**Merged is no longer the same as applied.** A pull request can land without the
change reaching Clerk, which is the drift this repository exists to eliminate.
`npm run drift` is the answer, and now has a second reason to exist beyond
catching dashboard clicks — run it after merging.

Should Clerk ship scoped platform credentials or OIDC federation, this converts
back to CI-applied by restoring two workflow files. Nothing in `scripts/` would
change.

## The pull-request job holds nothing

This repository is public, so anyone can fork it and open a pull request whose
workflow runs code they wrote. `infrastructure` already guards against this —
`plan.yml` refuses forked pull requests, because `terraform plan` executes
provider code inside a job holding account-wide read credentials.

The same reasoning applies here, and the answer is stronger because there is
nothing to protect: **`validate.yml` has no Clerk credentials, and neither does
any other workflow — there are no other workflows.** Nothing to exfiltrate, so
nothing to guard.

The cost is that a pull request cannot show a real before/after diff. What it
still catches, offline, against Clerk's own committed schema:

- schema violations, unknown fields, malformed JSON
- a secret committed by accident, in any field ending `client_secret`,
  `private_key`, `secret_key`, `api_key` or `password`
- a JWT template whose claims read from `unsafe_metadata`
- a template manifest that disagrees with the files on disk

That is nearly every mistake anyone actually makes. Drift — the one thing it
cannot see — is caught by `npm run drift`, run from a workstation after
merging.

## Applying, and the guard that matters most

```bash
clerk auth login     # once, until the session expires
npm run plan         # dry run — always first
npm run apply
npm run drift        # after merging, to prove live matches the repository
```

`config put --destructive` resets every field the committed document does not
declare, which on this schema has teeth: a document missing
`auth_attack_protection` silently wipes bot protection, user lockout and
enumeration protection.

**That blast radius is now computed and shown, not left implicit.** The plan
lists *resets* — values live holds that the repository does not declare —
alongside ordinary changes. They are filtered to **material** ones, where live
differs from the schema's documented default, because an unfiltered list is
~150 lines of disabled OAuth providers and a wall of noise is read as carefully
as no report at all. Measured against the current instances: 150 undeclared
leaves, 0 material. Drop `organization_settings` and `auth_attack_protection`
from a document and it reports 11, including
`max_allowed_memberships 5 → 0`.

Applying then requires **typing the instance label** whenever the plan contains
a reset or a template deletion — the two outcomes re-running with a corrected
file cannot undo. Ordinary changes take `y/N`. Escalating on everything would
train the escalation away.

There is **no `--yes`**, and a non-interactive stdin refuses rather than
proceeding. Previously every underlying call carried `--yes`, which suppressed
Clerk's own confirmation: `put --destructive` fired with no human gate at all.
The prompts here replace that flag rather than sitting in front of it.

**The lockout guard** in `scripts/apply.mjs` refuses `sign_up_mode: restricted`
on an instance that has no users *and* no allowlist identifiers. Applying it
there would leave nobody — including the operator — able to sign up, with no
self-service route back. It has already fired once in anger, on
spacetraders/dev, which is the only reason anyone noticed that instance was
empty.

The remaining CI workflow, `validate.yml`, pins its actions to commit SHAs.
Tags are mutable and this repository is public, so an unpinned action is a
supply-chain hole even in a job that holds nothing.

## Secrets

No secret is committed, and none exists yet — development instances use Clerk's
shared OAuth credentials, so no committed file contains a placeholder at all.

They arrive with the first production instance, which cannot use those shared
credentials. Its `connection_oauth_google` will carry `${...}` placeholders,
rendered at apply time from a gitignored `.env` on the workstation doing the
applying — not from a CI secret store, because nothing applies from CI.

`render()` in `scripts/lib.mjs` **fails closed**, in three separate ways: an
unresolved variable, a leftover `${`, and a secret field that rendered empty when
the source declared a placeholder. Each exists because the failure mode is
silent and destructive — Clerk accepts `"client_secret": ""` without error and
the provider simply stops working. None of those branches may be softened into a
warning.

`npm run drift` **writes nothing**. An earlier design had it commit a snapshot of
live configuration so the repository would describe full state. That would put
an automated job in the business of pushing
Clerk's config — OAuth client secrets included — into a public repository,
correct only for as long as a redaction list stays ahead of every secret-shaped
field Clerk ever adds. Reporting a difference and failing is nearly all the
value at none of that risk.

## Claims must come from `public_metadata`

Clerk exposes both `public_metadata` and `unsafe_metadata` as claim shortcodes,
and only one is safe. `unsafe_metadata` is writable by the signed-in user from
the browser, so a permission sourced from it lets any account grant itself
`admin` or `fleet:control` and then present a perfectly valid,
correctly-signed token carrying it — one that every downstream verifier accepts,
because the token genuinely is authentic. `validate.mjs` rejects any JWT template
whose claims reference it.

## Known gaps

- **Merged is not applied.** Nothing enforces that a merged change reaches
  Clerk. `npm run drift` detects the gap; only habit closes it. This is the
  price of holding no credential, and it is the gap most likely to bite.
- **Applying depends on a human being logged in.** By design — but it means
  nothing self-heals, and an urgent auth change needs someone at a keyboard with
  a live session.
- **Pull requests cannot show a live diff.** Accepted, in exchange for a
  credential-free job on a public repository.
- **Only declared fields are watched.** The drift check compares what this
  repository declares, so a setting nobody has written down here can change
  without anyone noticing.
- **The apply session is broad.** A `clerk auth login` session can do anything
  the account can, including delete applications. It is short-lived, keychain-held
  and human-initiated rather than stored in CI — which is the improvement — but
  it is not a scoped credential.
