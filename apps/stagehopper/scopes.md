# stagehopper — permission vocabulary

One scope: **`admin`**. Deliberately blunter than spacetraders.

| Scope | Grants |
|---|---|
| `admin` | the 9 `/admin/*` routes — festivals, rooms, users, timetable import |

## Why only one

The middle tier is "any signed-in user", and the API Gateway authorizer's mere
presence already proves that. A second scope would name a distinction the route
table does not make. spacetraders splits `fleet:control` from `agent:reset`
because it has an irreversible operation to fence; this app has none.

`GET /rooms/{roomId}/selections` stays fully public — a room id is a capability
URL, and requiring a session to read one would break sharing it.

## Delivered by a JWT template, not session claims

The opposite of spacetraders, for a stated reason. API Gateway's JWT authorizer
validates `aud`, and Clerk's default session token carries no `aud` at all — its
claims are `azp, exp, fva, iat, iss, jti, nbf, sid, sub, v, pla, fea, sts`
(verified empirically while building
[stagehopper#97](https://github.com/mradomsky/stagehopper/pull/97)). So a
template is required here, not merely preferred, and the client must request it
by name.

The claim is matched at the gateway with `authorization_scopes = ["admin"]`, so
a non-admin never reaches the Lambda.

## Where the binding lives

Not here — same treatment `ADMIN_EMAILS` received before this migration:

```bash
clerk api /users/<user_id> -X PATCH -d '{"public_metadata":{"scope":"admin"}}' --dry-run
```
