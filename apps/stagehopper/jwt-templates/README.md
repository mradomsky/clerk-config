# stagehopper — JWT templates

One template: **`apigw`**. It exists because API Gateway's JWT authorizer will
not accept Clerk's session token, and no amount of instance configuration fixes
that — see [../scopes.md](../scopes.md) for the claim-by-claim evidence.

## Why each field is what it is

**`aud: "stagehopper-api"`** — the whole reason this template exists. An
`aws_apigatewayv2_authorizer` requires an `audience` and validates `aud` against
it. The session token has no `aud` claim at all, so a template is the only token
shape the gateway accepts. The value is an opaque agreed string, not a URL, and
must match `var.clerk_audience` in
[infrastructure](https://github.com/mradomsky/infrastructure)
`projects/stagehopper/`. Changing it in one place alone breaks every
authenticated request.

**`scope`** — matched at the gateway by `authorization_scopes = ["admin"]` on
the 11 admin routes. The `|| 'user'` fallback is not decoration: an unset Clerk
shortcode renders as `null`, not as an omitted claim, and a null `scope` is a
claim the gateway then has to reason about. Every token carries a concrete,
non-admin scope instead.

**`name` and `email`** — read by the Lambda for the participant row and the
admin user list. They replace what `resolveGoogleIdentity` used to pull off a
verified Google payload. Both carry `|| ''` for the same null reason, and both
are display data only: nothing is authorized by them, which is why the retired
`email_verified === true` guard did not need a replacement.

**`lifetime: 60`** — Clerk's default, kept. The client calls `getToken()` per
request rather than caching an identity, so a short life costs nothing and
bounds how long a leaked token is worth anything.

**Not declared:** `signing_algorithm` (RS256) and `custom_signing_key` (false)
are Clerk's defaults, and `plan.mjs` compares only the fields declared here.
Declaring them would assert as policy what is really just an unchanged default.

## Keep `../templates.json` in step

The manifest beside this directory lists `apigw` as required, and `validate.mjs`
checks both directions: a manifest naming a template with no file fails, and this
directory existing with no manifest fails too. Adding a template here means adding
its name there in the same commit.

The redundancy is the point. `plan.mjs` deletes any live template this repository
does not declare, so a file deleted by accident would otherwise be a silent
production change; the manifest makes it a validation failure instead.
