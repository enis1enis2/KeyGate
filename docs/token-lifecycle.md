# Token lifecycle enablement guide

KeyGate's token lifecycle is opt-in. When it is off, admin authentication uses only the tokens in
the process environment and no rotation endpoints answer. When it is on, admin identities and
gateway keys become database-backed credentials with expiry, rotation and revocation that take
effect on the next request — no restart.

This guide covers enabling it safely, what changes in the console, bulk rotation, and the ways back
in if a credential is lost.

## What changes when you enable it

| Area | Lifecycle off (default) | Lifecycle on |
| :--- | :--- | :--- |
| Admin auth | Compared with `KEYGATE_ADMIN_TOKEN` / `KEYGATE_ADMIN_TOKENS` on every request | Read from SQLite; env identities are seeded on the first authenticated request and never expire |
| Admin rotation/revocation | Unavailable (`403`) | `/api/admin-tokens` and the **Admin Tokens** console tab; rotation defaults to the caller's own token |
| New gateway keys | Never expire unless `expires_in_days` is set | Default to `KEYGATE_TOKEN_TTL_DAYS` |
| Gateway key rotation/expiry | Unavailable (`403`) | Per-key and bulk rotation, expiry editor, revoke |
| Console | No expiry indicators | 7-day expiry badges, page alerts and a dashboard alert |

The environment token is still required to seed the first database row. Keep it until you have
issued and tested a managed replacement.

## Before you enable it

1. **Back up the database.** Stop the gateway and copy `data/keygate.sqlite` (or your
   `KEYGATE_DB_PATH`) with your normal backup tool. The SQLite `-wal`/`-shm` files belong to the
   running process; stop it before copying by hand.
2. **Inventory the clients that hold admin tokens.** At minimum the console browser session, Home
   Assistant, and any script calling `/api/*` or `/metrics` with an admin bearer token.
3. **Decide the default lifetime.** `KEYGATE_TOKEN_TTL_DAYS=30` is a reasonable start. `0` means
   newly issued and rotated credentials never expire, which gives you rotation without a deadline.
4. **Confirm the clock.** Expiry is compared with the gateway's system clock. A container with a
   drifting clock expires and un-expires tokens unexpectedly.

## Enable it

Add to the gateway environment (or `.env` next to `docker-compose.yml`):

```bash
KEYGATE_TOKEN_LIFECYCLE_ENABLED=true
KEYGATE_TOKEN_TTL_DAYS=30
```

Restart the gateway once. That restart is the only one required: everything after it is applied
through the database on the next request.

Verify:

```bash
# Lists the seeded env identities (the response never includes hashes or raw tokens).
curl -s -H "Authorization: Bearer $KEYGATE_ADMIN_TOKEN" \
  http://127.0.0.1:3000/api/admin-tokens

# Rotates the credential used for this request and returns the replacement once.
curl -s -X POST -H "Authorization: Bearer $KEYGATE_ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:3000/api/admin-tokens/self/rotate
```

If the flag is on but the store cannot be read, admin authentication fails closed rather than
falling back to the environment token.

## Working with expiring tokens

- `KEYGATE_TOKEN_TTL_DAYS` applies to credentials you mint or rotate. **Env admin identities never
  expire**, because they are the recovery path if every managed credential is lost.
- Tokens whose expiry is within **7 days** get an amber badge (`Expires in N days`), an alert on
  the **Gateway Keys** and **Admin Tokens** pages, and a dashboard alert for gateway keys.
- `Never` means no expiry. `Expired` means requests with that token are already rejected.
- The console threshold is presentation only; the backend enforces the exact `expires_at`.
- Rotating a different actor's token is refused (`403`) unless
  `KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN=true`. The audit trail records the authenticating token id,
  so a rotated identity stays distinguishable from the original holder.

### Rotate one credential

Use **Rotate** on the row. The old secret stops working immediately, the new one is shown once, and
the key's limits, pool scope, actor and audit history stay attached to the same record.

### Rotate several gateway keys

Select the keys (or use **Select expiring keys** in the alert) and choose **Rotate selected**. The
batch is applied in one transaction: either every active selected key is rotated or none is.
Revoked or unknown ids come back in `skipped` and are left untouched.

```bash
curl -s -X POST -H "Authorization: Bearer $KEYGATE_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"ids":["<id-1>","<id-2>"],"expires_in_days":30}' \
  http://127.0.0.1:3000/api/gateway-keys/bulk-rotate
```

The response carries each replacement token once. Update every client in the same change window;
the previous tokens are invalid as soon as the request returns. Up to 100 keys per request.

### Rotate the token this console is using

**Rotate my token** on the Admin Tokens page calls `POST /api/admin-tokens/self/rotate`, stores the
replacement in this browser session, and shows it once. Other clients using the old value are
rejected until they are updated. No restart and no re-login.

## Recovery

### You still have the environment token, but the managed one is expired or revoked

Set a new `KEYGATE_ADMIN_TOKEN` and restart. A changed env value is seeded as a new active identity,
so the new token works. Restarting with the *same* env value does not resurrect a rotated-away or
revoked credential — that is deliberate.

### You are locked out of the console

1. Set `KEYGATE_TOKEN_LIFECYCLE_ENABLED=false` and restart. Admin auth returns to the environment
   token (`KEYGATE_ADMIN_TOKEN` or an entry in `KEYGATE_ADMIN_TOKENS`).
2. Issue or repair the managed tokens you need, then set the flag back to `true` and restart.
3. While the flag is off, revocations and expiries stored in SQLite are not enforced; treat the
   window as a maintenance window and keep the env token secret.

### You lost the database

Restore your backup, then restart. If the restored database predates the seed marker, the first
start records it without duplicating the env identity. If no usable backup exists, start with an
empty database and the env token; managed tokens and their revocations are gone.

### Home Assistant integration

Home Assistant stores the admin token in its config entry. After rotating, open the integration
options and paste the new token. Bulk rotation does not apply to admin tokens.

## Rollback

Disabling the feature returns admin auth to the environment and stops the lifecycle endpoints
answering. Two consequences matter:

- Env admin tokens become valid again, **including one that was rotated away while the feature was
  on**. Rotate the env value if that token may have leaked.
- Revoked or expired rows in SQLite are ignored while the flag is off, but they are not deleted.
  Re-enabling restores their state.

Gateway keys keep their stored `expires_at` and hashes; disabling the feature does not extend a key
that already expired. Set a new expiry (or rotate) while enabled before switching back.

## API summary

| Endpoint | Purpose |
| :--- | :--- |
| `GET /api/admin-tokens` | List admin tokens (masked; no hashes) |
| `POST /api/admin-tokens` | Issue a token for an actor |
| `POST /api/admin-tokens/self/rotate` | Rotate the credential making the request |
| `POST /api/admin-tokens/{id}/rotate` | Rotate another admin token (needs `KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN=true`) |
| `POST /api/admin-tokens/{id}/expiry` | Set expiry; `0` removes it |
| `POST /api/admin-tokens/{id}/revoke` | Revoke immediately |
| `POST /api/gateway-keys/{id}/rotate` | Rotate one gateway key |
| `POST /api/gateway-keys/bulk-rotate` | Rotate up to 100 gateway keys atomically |
| `POST /api/gateway-keys/{id}/expiry` | Set expiry; `0` removes it |

Every mutation is recorded in the audit trail with the actor that made it.
