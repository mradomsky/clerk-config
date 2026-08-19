# Security model

How this repository is allowed to touch Clerk, and where it is weaker than its
AWS sibling.

## The credential problem, stated plainly

`mradomsky/infrastructure` holds **no long-lived AWS credentials**. Every
workflow authenticates with GitHub OIDC and assumes a role whose trust policy
names the exact repository and ref allowed to assume it. That is the strongest
property that repository has.

**This repository cannot do that.** Clerk offers no OIDC federation, so applying
configuration requires a stored `CLERK_PLATFORM_API_KEY`. Worse, the key is
**unscoped** — the Platform API surface it unlocks includes:

```
DELETE  /platform/applications/{applicationID}    Delete an application
```

So the secret in this repository's Actions settings can delete either Clerk
application and every user in it. There is no read-only variant, no per-resource
scoping, and no short-lived token to prefer instead. That is a real reduction in
posture relative to the sibling repository, and it is not fixable from here — it
is fixable only by Clerk shipping scoped keys or OIDC.

Everything below exists to bound the consequences.

## The pull-request job holds nothing

This repository is public, so anyone can fork it and open a pull request whose
workflow runs code they wrote. `infrastructure` already guards against this —
`plan.yml` refuses forked pull requests, because `terraform plan` executes
provider code inside a job holding account-wide read credentials.

The same reasoning applies here with a worse key, so the answer is stronger:
**`validate.yml` has no Clerk credentials at all.** There is nothing to
exfiltrate, so nothing to guard.

The cost is that a pull request cannot show a real before/after diff. What it
still catches, offline, against Clerk's own committed schema:

- schema violations, unknown fields, malformed JSON
- a secret committed by accident, in any field ending `client_secret`,
  `private_key`, `secret_key`, `api_key` or `password`
- a JWT template whose claims read from `unsafe_metadata`
- a template manifest that disagrees with the files on disk

That is nearly every mistake anyone actually makes. Drift — the one thing it
cannot see — is caught by `drift.yml` on a schedule, on `main`, where the key
already lives.

## Apply is automatic, friction is elsewhere

`apply.yml` runs on merge to `main`. Manual dispatch was considered and
rejected: it produces a merged-but-unapplied window, which is exactly the drift
this repository exists to eliminate.

The deliberate friction sits in three other places:

- the `clerk` GitHub Environment, which can require a reviewer before the job
  starts;
- a `concurrency` group, so two applies cannot interleave against one instance;
- **the lockout guard** in `scripts/apply.mjs`, which refuses
  `sign_up_mode: restricted` on an instance that has no users *and* no allowlist
  identifiers. Applying it there would leave nobody — including the operator —
  able to sign up, with no self-service route back.

Actions are pinned to commit SHAs. Tags are mutable, and `apply.yml` holds a key
that can delete an application, so a hijacked tag would be an application
takeover.

## Secrets

No secret is committed. Production OAuth credentials appear as `${PLACEHOLDER}`
and are rendered from GitHub Actions secrets at apply time.

`render()` in `scripts/lib.mjs` **fails closed**, in three separate ways: an
unresolved variable, a leftover `${`, and a secret field that rendered empty when
the source declared a placeholder. Each exists because the failure mode is
silent and destructive — Clerk accepts `"client_secret": ""` without error and
the provider simply stops working. None of those branches may be softened into a
warning.

`drift.yml` **writes nothing**. An earlier design had it commit a snapshot of
live configuration so the repository would describe full state. That would put
an unattended job with a production credential in the business of pushing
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

- **The Platform API key is unscoped and long-lived.** Bounded, not solved.
  Rotate it if it is ever exposed; there is no lesser credential to fall back to.
- **No approval gate on the key itself.** The GitHub Environment gates the job,
  not the secret. Anyone who can merge to `main` can cause an apply.
- **Pull requests cannot show a live diff.** Accepted, in exchange for a
  credential-free job on a public repository.
