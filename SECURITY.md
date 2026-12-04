# Security Policy

KeyGate is a self-hosted AI API pool gateway that stores encrypted upstream API keys
and exposes them to OpenAI-compatible clients. Security is taken seriously.

## Reporting a Vulnerability

**Do not open a public GitHub issue for security problems.**

Please report privately instead:

1. Use GitHub's **private vulnerability reporting** (the repository's
   **Security → Report a vulnerability** page), or
2. Open a **security advisory** against this repository, or
3. Contact the maintainers directly if you already have a trusted channel.

You will get an acknowledgement within **3 business days**. Critical issues are
treated with priority and are handled privately until a fix is shipped.

### What a good report includes

- A minimal, reproducible test case (commands + expected vs. actual output).
- The affected version(s), commit, or Docker image tag.
- The configuration involved (e.g. `KEYGATE_MASTER_KEY`, `CORS_ORIGINS`,
  `KEYGATE_REQUIRE_AUTH`) and whether it reproduced in a default setup.
- Your assessment of impact (remote unauthenticated? data exposure? DoS?) and any
  proposed fix, if you have one.
- **Bonus**: A branch or patch fixing the issue (greatly appreciated, but not
  required to file the report).

### Secure Submission Guidelines

- **Never include** `KEYGATE_MASTER_KEY`, `KEYGATE_ADMIN_TOKEN`, or any full
  upstream API keys in your report, logs, screenshots, or commit messages.
- When reproducing, prefer throwaway keys and a temporary database
  (`KEYGATE_DB_PATH` pointing somewhere outside `data/`).
- Include the exact request-target shape that triggers the issue (raw socket,
  percent-encoded, absolute-form, etc.), since the router normalizes paths
  differently from path guards.
- If the issue is in a provider spec, include the YAML and steps to reproduce
  via the Live Spec Tester.

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `main` (development) | Yes — bug fixes against latest source |
| Latest tagged release | Yes |
| Older releases | No — please upgrade |

## Disclosure Policy

- Validated vulnerabilities are fixed on `main` before any public disclosure.
- Once a fix is released, the issue is documented in the release notes and, when
  applicable, disclosed via a public security advisory with credit if requested.
- Security-critical bugs are assigned a CVE ID where feasible (coordinated with
  the maintainers).

## Scope

### In scope:

- The KeyGate server (`backend/`), including all `/v1` and `/api/*` routes.
- The management UI (`frontend/`) and its token handling.
- The Docker images produced by `docker-compose.yml` / `Dockerfile`.
- Request path normalization and guard comparison logic.
- Pre-authentication body buffering checks.
- Passthrough path confinement and pool scoping.
- Outbound egress policy for provider fetches (`KEYGATE_EGRESS_POLICY`).
- Admin identity (`KEYGATE_ADMIN_TOKENS`) and the append-only admin audit trail.
- Opt-in token lifecycle (`KEYGATE_TOKEN_LIFECYCLE_ENABLED`): database-backed admin tokens,
  rotation, expiry and revocation for admin and gateway tokens.
- Client-supplied trace-id validation.
- Response security headers and CSP.
- Dependency supply-chain (npm packages, GitHub Actions).

### Out of scope:

- Software and services KeyGate merely proxies to (OpenAI, Anthropic, Groq, …).
- Environments where the server is deployed without following the documented
  environment-security guidance (e.g. missing `KEYGATE_MASTER_KEY`/`KEYGATE_ADMIN_TOKEN`).
- Client-side applications using KeyGate with proper authentication.
- Third-party integrations that KeyGate merely forwards requests to.

## Data Protection Notes

- Upstream API keys are encrypted at rest with **AES-256-GCM** and are never
  logged or returned in full by the Management API (only masked prefixes/suffixes,
  e.g. `sk-pro...8f9c`).
- The master key (`KEYGATE_MASTER_KEY`) and admin token (`KEYGATE_ADMIN_TOKEN`)
  are the crown jewels — never include them in a report, logs, screenshots, or
  commits.
- When reproducing, prefer throwaway keys and a temporary database
  (`KEYGATE_DB_PATH` pointing somewhere outside `data/`).
- Gateways running without `KEYGATE_REQUIRE_AUTH=true` or without an admin token
  are development-only configurations; production deployments must have both set.

## Outbound Egress Policy (SSRF)

Every outbound provider fetch — the chat proxy, the failover router,
`/v1/passthrough` and the Quick-Add scanner / Live Spec Tester — is checked
against `KEYGATE_EGRESS_POLICY` by `backend/src/engine/egress.ts` before the
request leaves the process.

| Value | What it does |
| :--- | :--- |
| `any` (default) | Allows any `http`/`https` host. Localhost and LAN providers (Ollama, LM Studio, llama.cpp, vLLM) are supported deployments, so blocking private space by default would break them. Non-HTTP(S) schemes are still refused. |
| `no-private` | Refuses loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`), link-local (`169.254/16`, `fe80::/10`), multicast, unique-local (`fc00::/7`), other reserved IPv4 space (`0/8`, `192.0.0/24`, `198.18/15`, `240/4`), `localhost` and `*.localhost`, and the cloud metadata names (`metadata`, `metadata.google.internal`, `instance-data`, `instance-data.ec2.internal`). IPv4-mapped IPv6 literals are judged as the IPv4 they carry, so `::ffff:127.0.0.1` cannot sidestep the IPv4 table. |
| `allowlist` | Only hosts named in `KEYGATE_EGRESS_ALLOWLIST` may be reached. Entries are `host`, `host:port` or `*.suffix` (subdomains of the suffix, not the suffix itself); an entry without a port matches the scheme's implicit 80/443. |

An unrecognised value — or `allowlist` with an empty list — is a **boot failure**,
not a silent fallback, so a typo cannot quietly widen or narrow egress.
`/v1/passthrough` answers a refused target with `403` and code `egress_blocked`;
the other call sites surface the refusal through their existing network-error
handling. Refusal messages name the host and the setting, never the full URL
(which may carry a provider key in its query string).

Redirects are validated hop by hop **for every egress policy, including the default `any`**.
On a cross-origin hop every request header except `Accept`, `Accept-Encoding`, `Accept-Language`,
`User-Agent` and `Range` is dropped — a denylist of well-known credential names is not enough
because the provider auth header name is configurable (`auth.name`). A redirect that would
preserve a request body across origins is refused outright: bodies can carry the provider key
(`auth.type: body`) and cannot be sanitized safely. Same-origin redirects keep their headers and
body.

**This is a policy check, not a resolver.** It judges the literal host in the
URL: a name that resolves to a private address is not caught here, and DNS
rebinding is out of scope by design. If the target set must be closed against
rebinding, pair `allowlist` with an egress firewall that resolves.

For deployments with untrusted admin accounts or an exposed `/v1/passthrough`,
set `KEYGATE_EGRESS_POLICY=no-private` (or `allowlist` for a fixed provider set)
and list any local provider explicitly.

## Admin Identity and Audit Trail

`/api/*` and `/metrics` accept the shared `KEYGATE_ADMIN_TOKEN` (recorded as `owner`) plus any
named tokens in `KEYGATE_ADMIN_TOKENS` (`name:token`, comma-separated). Each token is compared in
constant time against every configured identity, and a malformed, duplicate or placeholder entry
stops the boot instead of being ignored — a silently dropped entry would look like working
per-person credentials while every action still collapsed onto one actor.

Every mutating `/api/*` request — `POST`, `PUT`, `PATCH`, `DELETE` — writes one row to the
append-only `admin_audit` table with the resolved actor, the normalized path the router actually
served, the method, the response status and the client IP. Rejected attempts are included and
recorded as `unauthenticated`, which is what makes the trail useful after an incident. Reads are
not recorded, and request bodies are never stored because they can contain upstream API keys.
`GET /api/audit` returns the newest entries (optionally filtered by actor) and the console's
**Audit Trail** tab reads it; nothing in the application updates or deletes a row.

## Token Lifecycle (opt-in)

`KEYGATE_TOKEN_LIFECYCLE_ENABLED=true` bounds the lifetime and blast radius of a leaked admin or
gateway token. It is off by default, so an upgrade changes no existing behaviour: admin auth stays
purely environment-backed and the lifecycle endpoints answer `403`.

When enabled, admin identities are seeded into the `admin_tokens` table on first use and that table
becomes the source of truth, so a revoked or expired token stops authenticating even though it is
still present in the process environment. `/api/admin-tokens` lists tokens (hash, prefix/suffix and
metadata only — never the secret), issues new ones, and supports rotate, revoke and expiry. Rotation
replaces the hash in place and the previous token is rejected immediately.

Gateway keys gain `POST /api/gateway-keys/:id/rotate` and `POST /api/gateway-keys/:id/expiry`.
Rotation keeps the key id, scopes, limits and usage history; only the bearer secret changes. New
keys and rotations default to `KEYGATE_TOKEN_TTL_DAYS` (30), and `expires_in_days: 0` means no
expiry. Revocation remains available whether or not the feature is enabled.

A crash-safe recovery path exists for an expired admin token: set a new `KEYGATE_ADMIN_TOKEN` and
restart (its hash is seeded automatically), or disable the lifecycle flag to return to env-only
auth. The first-boot gateway token printed to the container log is still sensitive; rotate or
delete it after setup.

## Security Audit History

This project underwent a security audit following the Cloudflare
`security-audit-skill` methodology (recon → coverage-led hunting → adversarial
validation with bounded local fixtures). All findings were confirmed with
regression tests and verified against `npm test` (225/225), typecheck, and lint.

### Key findings and fixes (all with regression tests)

1. **Management guard normalization** — Path guards now use
   `normalizedPathname()` so percent-encoded (`/%61pi/keys`) and absolute-form
   (`GET http://host/api/keys`) targets are normalized before comparison against
   the router's view. **Audit fix**: Guards compared raw URLs while the router
   percent-decodes/accepts absolute-form, letting anonymous callers reach admin
   data and Prometheus metrics.

2. **Pre-auth data plane** — Gateway bearer token is verified for `/v1/*` in an
   `onRequest` hook *before* Fastify parses or buffers any request body,
   preventing unauthenticated callers from driving upload buffering. **Audit
   fix**: Token was checked after body parsing; now it's the first hook.

3. **Passthrough path confinement** — `/v1/passthrough/:provider/*` resolves its
   wildcard against the provider `base_url` with `new URL()`, rejects dot segments
   (literal or percent-encoded, `/` or `\\`) and verifies origin + base-path
   prefix, preventing escape to other endpoints on the provider host with the
   operator's credential attached — then applies the egress policy described
   above to the final URL. **Audit fix**: `..` and `%2e%2e` escaped the base path in 3/5 tested
   variants.

4. **Passthrough pool scope** — Keys restricted to specific pools via
   `allowed_aliases_json` now get 403 `model_not_allowed` outside their pools;
   previously passthrough skipped this check entirely. **Audit fix**: A key
   scoped to pool A could reach provider B via passthrough.

5. **Unknown model names 404** — `resolveTargets()` reports `unresolved` →
   `404 model_not_found` instead of silently routing via first-active-provider,
   which would bypass pool daily caps, strategy and timeout. **Audit fix**:
   Unknown models silently rode the fallback before.

6. **Client trace-id validation** — `x-trace-id` accepted when matching
   `^[A-Za-z0-9._:-]{8,64}$`; `finalizeUsage()` scoped by
   `gateway_key_id IS ?` so one key's stream cannot rewrite another's metering
   rows. **Audit fix**: Arbitrary client trace-ids were used as the metering key.

7. **Response security headers** — `X-Content-Type-Options: nosniff`,
   `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
   `Permissions-Policy`, and a verified CSP
   (`script-src 'self'`, `frame-ancestors 'none'`, …) added to every response.
   **Audit fix**: No headers were previously sent; now verified against the
   production bundle.

8. **Web-search cache** — Bounded by TTL + 256-entry cap (query cardinality is
   attacker-influenceable); oldest-first eviction. **Audit fix**: Unbounded Map
   grew without limit.

9. **Health probe redaction** — `/healthz` no longer echoes driver error text to
   anonymous callers. **Audit fix**: Driver error text was leaked in the response
   body.

10. **CI integrity** — Actions pinned to full commit SHAs with
    `permissions: contents: read`; unused `zod` dependency removed.
    **Audit fix**: CI used mutable-action SHAs; now pinned.

11. **Hop-by-hop header strip** — Passthrough no longer relays
    `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`,
    `te`, `trailer`, `transfer-encoding`, `upgrade` headers upstream.
    **Audit fix**: These headers were forwarded, risking response framing confusion.

## Dependency Maintenance

- Regular `npm audit` runs on both `backend/` and `frontend/`.
- Dependabot alerts are reviewed and dependencies updated per the project's
  release cycle.
- Critical/security patches are released promptly; non-critical updates land in
  the next minor release.
- CI runs `npm audit --omit=dev --audit-level=high` in both workspaces; the full audit (including
  dev dependencies) is run locally before a release rather than by `npm audit fix` in CI.

### Recent Dependency Fixes

| Package | Vulnerability | Severity | Fix |
| :--- | :--- | :--- | :--- |
| `@vitest/mocker` | GHSA-qxg6-89mg-rqv8 (code injection via unauthenticated manual mock registration) | moderate | Updated to `^4.1.12` |
| `@vitest/mocker` | GHSA-xp26-3454-mjwp (Windows backslash traversal bypass) | moderate | Updated to `^4.1.12` |

(critical and high severity vulnerabilities are blocked from merging via `npm audit`
in CI)

## Contributing Security Fixes

1. Report vulnerabilities privately via GitHub's private reporting as described
   above.
2. For non-critical fixes, submit a pull request against `main` with appropriate
   tests.
3. Ensure `npm audit` passes cleanly after your changes.
4. Update `SECURITY.md` if the fix changes the security posture or adds new
   guidance.
5. Follow the existing code conventions: `oxlint`, `typescript/no-explicit-any:
   "error"` in oxlint config, and `vitest` test isolation (temp DB, no production
   data writes).

## Emergency Procedure if Credentials Are Exposed

If `KEYGATE_MASTER_KEY` or `KEYGATE_ADMIN_TOKEN` is accidentally committed,
exposed in a log, or otherwise compromised:

1. **Immediately rotate** the compromised credential.
2. **Re-encrypt** stored upstream keys using the two-key rotation procedure below.
3. **Publish a security advisory** (via GitHub) describing what happened, what
   was rotated, and any mitigations.
4. **Update this policy** with the lessons learned, so the same class of error
   cannot recur.

## Rotating the master key

Rotating `KEYGATE_MASTER_KEY` is a two-key operation so the gateway stays online:

1. Generate a replacement with `openssl rand -hex 32`.
2. Set `KEYGATE_MASTER_KEY` to the new value and `KEYGATE_MASTER_KEY_PREVIOUS` to the old one,
   then restart KeyGate. Old rows keep decrypting because both keys are tried.
3. Re-encrypt stored keys with `cd backend && npm run reencrypt` (or
   `docker compose exec keygate node dist/reencrypt.js`).
4. Remove `KEYGATE_MASTER_KEY_PREVIOUS` and restart.

The re-encryption script is idempotent, never prints plaintext or ciphertext, verifies each row
against the current key, and reports any row it cannot decrypt.

## Prompt and completion history

Per-pool prompt/completion history is **on by default** for single-user installs. On a shared
deployment set `HISTORY_ENABLED=false` to stop writing it; the setting takes effect on restart.
Request logs (status, latency, token counts, cost) are separate and are still retained for the
configured `METRICS_RETENTION_DAYS`.


## Verification

After any security-related change, the following must pass:

- `npm run typecheck` in `backend/` — 0 errors
- `npm run lint` in `backend/` and `frontend/` — 0 warnings
- `npm test` in `backend/` and `frontend/` — all tests green (234 backend, 123 frontend at `d702b25`)
- `npm audit` in `backend/` and `frontend/` — 0 vulnerabilities
- A targeted smoke test of the affected surface (e.g., the management guard,
  passthrough confinement, or the pre-auth hook)