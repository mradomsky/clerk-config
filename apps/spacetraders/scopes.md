# spacetraders — permission vocabulary

Two scopes, split on **reversibility**. Delivered in the `scope` claim by
session-token customisation (`session.claims` in `dev.json`), sourced from
`public_metadata`.

| Scope | Grants | Blast radius |
|---|---|---|
| `fleet:control` | arm, pause, abort, replan, knob writes | reversible |
| `agent:reset` | `POST /auth/v1/register` (Reset Agent), `POST /auth/v1/agent-token` (Restore Token) | **irreversible / credential-bearing** |

## Why two

`agent:reset` is fenced separately because it is the only thing in the system
that can destroy a fleet. Registering a new agent against a live universe either
collides with the operator's own call sign or abandons a working fleet and
restarts at 175,000 credits. That is the same instinct that keeps `alert` knobs
away from the AI supervisor: the irreversible lever gets its own fence.

With one human holding both, the split is documentation rather than access
control today. It costs one line, and it is the seam a guest operator would use
— someone who may watch and tune but not re-register the agent.

## Why there is no `dashboard:view`

Every `GET` on spacetraders is public and anonymous visitors carry **no token at
all**, so such a scope could never be evaluated. A scope nothing checks is worse
than no scope: it reads as a control in the claim and in the docs while doing
nothing.

## Where the binding lives

Not here. Which user holds which scope is applied by command:

```bash
clerk api /users/<user_id> -X PATCH \
  -d '{"public_metadata":{"scope":"fleet:control agent:reset"}}' --dry-run
```

Verified locally against the PEM public key, networklessly — see
`spacetraders/meta/docs/design/auth-design.md`, decisions 2 and 10.
