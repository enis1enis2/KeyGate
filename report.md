# KeyGate — Full Repository Audit

**Repository:** `C:\Users\Enis Polat\keygate`
**Commit audited:** `0b9efbe` (`Add free-tier provider presets and support keyless auth`), branch `main`
**Audit date:** 31 Oct – 1 Nov 2026
**Auditor:** Big Pickle (AI coding agent, OpenCode harness)
**Deliverable:** this audit plus the remediation applied to the working tree. Every finding was
fixed or reduced; per-finding evidence is in [§5A](#5a-remediation-status-post-audit).

---

## 1. Executive summary

KeyGate is a self-hosted, OpenAI-compatible AI gateway: a Fastify 5 + SQLite backend with a
declarative YAML provider-mapping engine, health-weighted key pools, circuit breakers, budgets,
metering, a React 19 admin console, and a bundled Home Assistant integration. The architecture is
genuinely good — the two trust boundaries (admin `/api` vs. data-plane `/v1`) are explicit, upstream
credentials are encrypted with AES-256-GCM, every SQL statement is parameterised, and trace IDs flow
end to end.

The problem is not the design, it is the **edge cases around the design**. Four issues are serious
enough to block a multi-tenant or internet-facing deployment:

1. **`/v1/passthrough/*` silently ignores gateway-key pool scoping and all metering.** A key that is
   restricted to one pool reaches every configured provider, any upstream path, and its spend is
   never recorded. *Reproduced live.*
2. **The documented quickstart produces a fully compromised instance.** `cp .env.example .env`
   leaves placeholder secrets that pass the production validation in `config.ts`.
3. **Eight dependency advisories ship in the runtime image**, including **critical Handlebars
   JavaScript-injection** advisories in the template engine that renders provider specs, and an
   unused `zod` with a high-severity memory-exhaustion advisory. CI runs no `npm audit`.
4. **There is no request-body validation anywhere.** Non-numeric quota/budget caps are accepted and
   persisted verbatim, which silently disables rate limiting and spend caps. *Reproduced live.*

Everything else is a mix of hardening gaps (no CSP/security headers, `localStorage` token storage,
header forwarding to third parties, plaintext prompt history), one measured accessibility defect
cluster, real test-coverage holes, and a container that runs as root with a compiler in it.

**Overall score: 6.0 / 10.** A strong single-tenant personal gateway today; roughly two focused
weeks away from being defensible as a shared or internet-facing service.

### What is already good

| Area | Evidence |
|---|---|
| Constant-time admin token comparison | `backend/src/auth.ts:33-37` (SHA-256 + `timingSafeEqual`) |
| Authenticated encryption at rest | `backend/src/crypto.ts:8-32` (AES-256-GCM, random 12-byte IV, auth tag) |
| High-entropy gateway tokens, hashed at rest | `crypto.ts:56-69` (24 random bytes → base64url, SHA-256 stored) |
| No SQL injection found | every query is `prepare(...).all/get/run(...)`; only static identifiers are interpolated (`db/migrations.ts:11-13`) |
| Fail-fast secrets in production | `config.ts:20-31` throws instead of falling back when `NODE_ENV=production` |
| Secrets never returned in full | `crypto.ts:35-50`, `routes/keys.ts:72-76` (masked prefix/suffix only) |
| Test DB isolation | `backend/tests/setup.ts:7-27` (per-worker temp DB, never `data/`) |
| Trace correlation | `x-trace-id` generated/echoed in `routes/chat.ts:161,260,311`, `engine/proxy.ts:594,630`, `routes/passthrough.ts:96` |
| Graceful shutdown + retention cron | `backend/src/index.ts:39-55`, `server.ts:116-136` |
| React output is escaped by construction | no `dangerouslySetInnerHTML`, no `innerHTML`, no `eval` in `frontend/src` |
| Skip link + focus-visible main landmark | `frontend/src/App.tsx:100-113` |

---

## 2. Scorecard

| Dimension | Score | Rationale |
|---|---:|---|
| Security (design) | 6.5 | Sound primitives and boundaries; undermined by the passthrough scope bypass, placeholder secrets, and stale crypto deps. |
| Authorization / multi-tenancy | 4.5 | Pool scoping works on `/v1/chat`, `/v1/embeddings`, `/v1/models`; it does **not** apply to `/v1/passthrough`. |
| Correctness | 7.5 | 234 backend tests, careful failover/hedging logic; a few dead-code and type-coercion defects. |
| API & interface design | 6.0 | Consistent OpenAI envelope on the happy path; no schema validation, two error shapes, no machine-readable contract. |
| Data layer | 7.5 | WAL + `foreign_keys=ON`, parameterised queries, retention cron; schema split across two files, two missing indexes. |
| Test suite | 4.5 | Excellent engine coverage; 123 frontend tests, coverage ratchets in both workspaces; Playwright E2E now runs in CI. |
| Frontend / UX | 6.0 | Clean, responsive, sensible state flow; polling and error handling are rough. |
| Accessibility (WCAG 2.2 AA) | 5.5 | Measured: 3 critical unnamed selects, non-dialog modals, 16 px targets, forced-colors contrast. |
| Performance | 6.5 | Fast cold load (116 kB gz JS); per-request template compilation and 60 req/min/idle-tab polling. |
| Observability | 5.0 | Structured logs + Prometheus + trace IDs; no latency histogram, no failover/retry counters. |
| CI/CD & operations | 5.5 | Lint/typecheck/build/test/audit, coverage gates, container build and Playwright E2E on every PR. |
| Containers | 5.0 | Multi-stage, non-root runtime (`USER node`) and `.dockerignore`; build toolchain stays in builder stages. |
| Documentation | 6.5 | Unusually complete (`DECISIONS.md`, `BLOCKERS.md`, `docs/`); test counts refreshed, still no OpenAPI contract. |
| **Overall** | **6.0** | Production-ready foundation; not yet production-safe for hostile or multi-tenant traffic. |

The scores above are the original audit-time assessment; the factual counts and tooling
descriptions have been refreshed to the current tree. Current verification and open findings are in
§13.

---

## 3. Scope and method

### 3.1 In scope

- `backend/` — all TypeScript sources, tests, config, `package.json`.
- `frontend/` — all React/TS sources, build config.
- `homeassistant/custom_components/keygate/` — the bundled HA integration (pre-existing untracked work, read-only).
- `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `.env.example`, `.gitignore`, `providers/*.yaml`.
- Documentation: `README.md`, `SECURITY.md`, `DECISIONS.md`, `BLOCKERS.md`, `docs/n8n.md`, `docs/integrations.md`.

### 3.2 Out of scope / not performed

- Third-party providers themselves (OpenAI, Anthropic, Groq) — only treated as untrusted upstreams.
- Load/soak testing; all performance numbers are single-request lab measurements.
- Windows-specific path handling beyond what the test suite exercises.
- Runtime test of the Home Assistant integration inside a real HA instance (static review + API contract only).

> **Post-audit update:** load/soak testing and a real Home Assistant run were completed after the audit
> against real hardware — see the live-verification table in [§5A](#5a-remediation-status-post-audit).
> No autonomous black-box pentest was performed; the fixed authorization, traversal and scope vectors
> are covered by `backend/tests/validation.test.ts` and `backend/tests/security.test.ts`.

### 3.3 Skills applied

`planning-with-files`, `security-review`, `security-threat-model`, `codebase-design`,
`fastify-best-practices`, `api-and-interface-design`, `database-migrations`, `sql-optimization`,
`accessibility`, `performance`, `vercel-react-best-practices`, `web-design-guidelines`,
`observability-and-instrumentation`, `ci-cd-and-automation`, `multi-stage-dockerfile`, `vitest`,
`documentation-writer`, `verification-before-completion`.

Every finding below was cross-checked three ways where possible: reading the code, grepping for the
absence of a control, and exercising the running product.

### 3.4 Live verification environment

A production build (`backend/dist` + `backend/public`) was started on `127.0.0.1:3100` with a
throwaway database (`%TEMP%\keygate-audit\keygate.sqlite`), `NODE_ENV=production`, and throwaway
secrets. The server was stopped afterwards and the DB left outside the repo.

The post-audit verification in §5A was extended to real hardware: a disposable KeyGate container
built on a Raspberry Pi 5 running HAOS 2026.10.4 (aarch64, Docker 29.8.2), plus a second disposable
Home Assistant container for the integration flow. Both used fresh volumes and generated secrets;
no user data or production instance was touched.

---

## 4. Architecture and trust boundaries

```
                      ┌──────────────────────────────┐
  Admin browser ─────▶│ /api/*  + /metrics           │  Bearer KEYGATE_ADMIN_TOKEN
  (localStorage       │  onRequest hook (server.ts:58)│  constant-time compare
   admin token)       └─────────────┬────────────────┘
                                    │  full CRUD
                      ┌─────────────▼────────────────┐
                      │  SQLite (WAL)                │  upstream keys: AES-256-GCM
                      │  providers / keys / aliases  │  gateway tokens: SHA-256
                      │  logs / history / pricing    │
                      └─────────────┬────────────────┘
                                    │
  SDK / n8n / HA ────▶┌─────────────▼────────────────┐
  (kg-live-… token)   │ /v1/*                        │  Bearer gateway token
                      │  chat / embeddings / models  │  + pool scope + rpm/tpm
                      │  responses / images / audio  │
                      │  /v1/passthrough/:provider/* │  ◀── scope NOT enforced
                      └─────────────┬────────────────┘
                                    │
                      ┌─────────────▼────────────────┐
                      │ third-party upstreams        │  untrusted
                      └──────────────────────────────┘
```

Two trust boundaries exist and are documented in code (`auth.ts:164-166`). The audit's highest
severity finding is precisely where the second boundary is assumed but not applied.

---

## 5. Findings

Severity scale: **Critical** = trivially exploitable, catastrophic, no preconditions.
**High** = exploitable by a realistic actor or guaranteed to cause serious harm.
**Medium** = material weakness requiring a precondition or chained issue.
**Low** = hardening, maintainability, or defence-in-depth.

Summary: **0 Critical · 4 High · 12 Medium · 12 Low.**

---

### HIGH

---

#### H-1 — `/v1/passthrough/*` bypasses gateway-key pool scope and all metering

**Area:** Authorization · **Files:** `backend/src/routes/passthrough.ts`, `backend/src/auth.ts`

**Evidence**

```ts
// backend/src/routes/passthrough.ts:13
fastify.all('/v1/passthrough/:provider/*', { ... }, async (request, reply) => {
  // :16-18 — "No pool alias to scope against here"
  const auth = authorizeGatewayKey(request);   // ← no { alias } argument
```

`authorizeGatewayKey` only enforces pool scope when an alias is supplied:

```ts
// backend/src/auth.ts:104
if (opts?.alias && !isAliasAllowed(key, opts.alias)) { ... }
```

Consequences, all confirmed by reading the file end to end:

1. **No scope check.** `allowed_aliases_json` is never consulted, so a key minted for `["default"]`
   can reach `anthropic-messages`, or any other provider, at any path.
2. **No metering.** The file never imports `RequestLogRepo`; there is no `insert`, no pricing lookup,
   no `assertPoolBudget`. Spend from passthrough is invisible in dashboards, `/metrics`, and budgets.
3. **No upstream timeout.** `await fetch(authed.url, fetchOpts)` (`:80`) has no `signal`; unlike
   `proxy.ts:397` and `router.ts:239-240`, there is no `AbortController`.
4. **Raw path passthrough.** `targetUrl` is `base_url + '/' + wildcard` (`:53`), so any method
   (`fastify.all`) and any upstream path is reachable.
5. **Internal error text leak.** `:118` returns `errorMessage(err)` verbatim to the client.

**Live reproduction**

A gateway key created with `allowed_aliases: ["default"]`:

| Request | Result |
|---|---|
| `POST /v1/chat/completions` `{"model":"gpt-4o"}` | **403** `model_not_allowed` ✅ scope enforced |
| `POST /v1/passthrough/anthropic-messages/v1/messages` | **503** `No healthy active keys available for provider 'anthropic-messages'` ❌ authorized, provider looked up, dispatch attempted |
| `GET /v1/passthrough/nonexistent-provider/whatever` | **404** `Provider 'nonexistent-provider' not found` ❌ authorization passed first |

The 503/404 (rather than 403) proves the request cleared authorization *and* scope.

**Impact.** Any holder of a scoped gateway key — the exact credential designed to be handed to
untrusted clients, n8n workflows, and HA automations — can use the gateway as an open egress proxy
to every configured provider, with no budget ceiling that anyone can observe, and can pin a
connection open indefinitely.

**Remediation**

1. Resolve the requested provider to its pools and call
   `authorizeGatewayKey(request, { alias })` per resolved pool; if the provider is not part of any
   pool, require an explicit `allowed_providers_json` permission on the key (default deny).
2. Wrap the upstream call in `AbortController` with `CONFIG.defaultTimeoutMs`, and stream with the
   same body-phase deadline used in `engine/proxy.ts:289-347`.
3. Insert a `request_logs` row for passthrough (`endpoint: 'passthrough'`, provider, key, latency,
   status), run pricing/cost, and apply `assertPoolBudget` when a pool applies.
4. Reject path segments equal to `..` and refuse absolute `wildcard` values.
5. Return a fixed message on upstream failure; log the detail.

**Acceptance criteria.** A key scoped to `["default"]` receives `403 model_not_allowed` for
`/v1/passthrough/<any-other-provider>/*`; every passthrough call produces a request-log row with a
non-zero `latency_ms`; a hung upstream is aborted at `DEFAULT_TIMEOUT_MS`.

---

#### H-2 — `.env.example` placeholder secrets pass production validation

**Area:** Deployment security · **Files:** `.env.example`, `backend/src/config.ts`, `README.md`

**Evidence**

```ini
# .env.example:9,12
KEYGATE_MASTER_KEY=generate_a_random_32_character_or_hex_string_here_12345
KEYGATE_ADMIN_TOKEN=generate_a_random_admin_token_here_12345
```

```ts
// backend/src/config.ts:34-36
if (raw.length < MIN_SECRET_LENGTH) { throw ... }   // MIN_SECRET_LENGTH = 16
```

Both placeholders are longer than 16 characters, so they pass. The README instructs operators to
copy the file verbatim:

```bash
# README.md:41
cp .env.example .env
```

`docker-compose.yml:15-17` only requires the variables to be non-empty
(`${KEYGATE_MASTER_KEY:?...}`), so a Compose deployment with a copied `.env` boots happily with
publicly known secrets.

**Impact.** For any instance deployed by following the quickstart:

- the admin token is in the public repository → full control of `/api/*` (create keys, read logs,
  read chat history, issue gateway tokens) and `/metrics`;
- the master key is public → every stored upstream API key can be decrypted offline from
  `data/keygate.sqlite`;
- the two combine into complete takeover of every provider account and every prompt ever stored.

This is the single most likely real-world compromise path for this project, because it requires no
attacker cleverness — only that the operator did what the documentation says.

**Remediation**

1. Ship `.env.example` with **empty** values and comments, not plausible-looking ones.
2. Reject known placeholder substrings (`generate_a_random`, `changeme`, `example`, `dev_only`) and
   enforce minimum entropy in `requireSecret`.
3. Add a Compose pre-flight guard that refuses to start when the admin token equals any value in a
   blocklist.
4. Change the README to generate secrets inline:
   `KEYGATE_ADMIN_TOKEN=$(openssl rand -hex 32)`, `KEYGATE_MASTER_KEY=$(openssl rand -hex 32)`.
5. Add a startup warning when the token looks low-entropy (e.g. `< 20` distinct characters).

**Acceptance criteria.** `cp .env.example .env && docker compose up` fails fast with an explicit
"placeholder secret detected" message.

---

#### H-3 — Eight dependency advisories, including critical Handlebars injection, with no CI audit gate

**Area:** Supply chain · **Files:** `backend/package.json`, `.github/workflows/ci.yml`

**Evidence** (`npm audit --omit=dev`, backend):

| Package | Severity | Advisory | Fix |
|---|---|---|---|
| `handlebars` 4.7.9 | **critical** | GHSA-8r5x-fm3f-whwj (JS injection via AST type confusion), GHSA-p8wg-vrv2-v86f (own-property bypass); plus moderate GHSA-xw65-4hp5-5hc7 | 4.7.10 |
| `zod` 4.6.5 | **high** | GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections) | ≥ 4.6.6 |
| `@fastify/static` 10.1.5 | moderate | via `glob`/`minimatch` | override `glob ≥ 11` |
| `fast-uri`, `glob`, `minimatch`, `ip-address` | moderate | transitive | bump parents |
| `fastify` 5.12.5 | low | GHSA-389g-gv7q-r4x8 (header validation bypass) | 5.12.7 |

`handlebars` is not decorative — it is the mapping engine that renders **provider-authored**
templates on every request:

```ts
// backend/src/engine/mapper.ts:1,12-15,165-167,259-261,365-366
import Handlebars from 'handlebars';
const templateFn = Handlebars.compile(mapping.template);
```

`zod` is imported **nowhere** in `backend/src` (verified by grep) — it is pure attack surface.

CI runs typecheck, lint, build, test and nothing else:

```yaml
# .github/workflows/ci.yml:22-26
- run: npm ci
- run: npm run typecheck
- run: npm run lint
- run: npm run build
- run: npm test
```

**Impact.** The Handlebars advisories require attacker-influenced template input. The realistic
vector is not the admin (who already owns the box) but a **shared or pasted provider spec**: the
product's headline feature is "paste a cURL command and we draft YAML", and users are expected to
import community provider YAML. A malicious spec becomes arbitrary JavaScript execution inside the
gateway process, with access to `CONFIG.masterKey` in memory. `zod` is a latent memory-exhaustion
vector the day someone starts using it. The missing audit gate means the next advisory lands
silently.

**Remediation**

1. `npm i handlebars@^4.7.10` (or replace Handlebars with a fixed, non-`eval` renderer — the mapper
   already supports JSONata).
2. `npm uninstall zod` (zero imports).
3. `npm i fastify@^5.12.7`; add `"overrides": { "glob": "^11" }` for the `@fastify/static` chain.
4. Add to CI: `npm audit --omit=dev --audit-level=high` and a `dependabot.yml` (npm, weekly).
5. Treat provider YAML import as untrusted input: validate the spec against a JSON Schema before
   persisting, and refuse `handlebars` templates containing `{{#with}}`/helper calls if the engine
   cannot be made safe.

**Acceptance criteria.** `npm audit --omit=dev` reports 0 high/critical; CI fails a PR that
introduces one.

---

#### H-4 — No request validation: non-numeric caps silently disable quotas and budgets

**Area:** Input validation · **Files:** all of `backend/src/routes/*`, `backend/src/db/index.ts`

**Evidence.** No route declares a Fastify `schema` — verified by grepping `routes/` for `schema:`:
zero matches. Bodies are cast, not validated:

```ts
// backend/src/routes/keys.ts:35-42
const body = request.body as { provider_id: string; key_name: string; api_key: string;
  rpm_cap?: number; tpm_cap?: number; daily_budget_cap?: number; };
// :67-69
rpm_cap: body.rpm_cap || 0,
tpm_cap: body.tpm_cap || 0,
daily_budget_cap: body.daily_budget_cap || 0,
```

Quota enforcement compares with `>`:

```ts
// backend/src/engine/gateway-quota.ts:39-40
if (key.rpm_limit > 0 && b.requests >= key.rpm_limit) return 'rpm_limit_exceeded';
```

**Live reproduction.** `POST /api/keys` with `rpm_cap:"abc"`, `tpm_cap:"xyz"`,
`daily_budget_cap:"nope"` → **200 OK**, and `GET /api/keys` returns:

```json
{"rpm_cap":"abc","tpm_cap":"xyz","daily_budget_cap":"nope"}
```

SQLite's dynamic typing stores the strings as TEXT in `INTEGER`/`REAL` columns. In JavaScript
`"abc" > 0` is `false`, so **the limit is silently treated as "unlimited"**. The UI then renders
`abc` as a cap.

The same class of defect exists in `gateway-keys.ts:26-45` (`rpm_limit`, `tpm_limit`,
`allowed_aliases`), `aliases.ts:49-60` (`timeout_ms`, `daily_token_cap`, `daily_spend_cap`,
`tiers_json`), and `providers.ts:34-60` (`base_url`, `spec_yaml`). `pricing.ts` is the only route
that validates numerically, which shows the pattern was known but not applied.

**Impact.** A typo, a stringified form value from an external automation, or a malicious admin-adjacent
caller can remove the spend ceiling from a key without any error and without any visible signal
except a string in the table. This is a budget-control bypass with a one-character trigger.

**Remediation**

1. Declare JSON Schema on every route (`body`, `params`, `querystring`) with
   `type: 'integer' | 'number'`, `minimum: 0`, `additionalProperties: false`; enable
   `ajv: { customOptions: { coerceTypes: true } }` if string-form input must be accepted.
2. Replace `body.x || 0` with explicit coercion (`Number.isFinite` + `Math.trunc`, reject otherwise).
3. Add DB-level guards: `CHECK (rpm_cap >= 0)` on `api_keys` and `gateway_keys` (requires a table
   rebuild migration on SQLite — see `database-migrations` expand/contract pattern).
4. Add a regression test: posting a string cap must return `400`.

**Acceptance criteria.** `POST /api/keys` with `rpm_cap:"abc"` returns `400` with a field-level
message; a schema exists on 100 % of mutating routes.

---

### MEDIUM

---

#### M-1 — No security headers and no CSP on any response

**Evidence.** Measured response headers from the live server (production build):

```
index.html : accept-ranges, cache-control, connection, content-length, content-type, etag,
             last-modified, x-ratelimit-*
/healthz   : connection, content-length, content-type, x-ratelimit-*
```

No `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`/`frame-ancestors`,
`Referrer-Policy`, `Permissions-Policy`, or `Strict-Transport-Security`. `backend/src/server.ts:28-54`
registers CORS and rate-limit only; `@fastify/helmet` is absent from `package.json`.

**Impact.** The admin console can be framed (clickjacking a "revoke key"/"delete provider" action is
one click), MIME sniffing is unrestricted, and — critically — there is no CSP to blunt an XSS against
the admin token in `localStorage` (see M-2). With no CSP, `alert()`/`confirm()` usage (L-11) and any
future inline script become directly exploitable.

**Remediation.** Register `@fastify/helmet` with an explicit CSP (`default-src 'self'; script-src
'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors
'none'; base-uri 'none'; form-action 'self'`), `hsts` when TLS terminates upstream, and
`referrer-policy: no-referrer`. Add a test asserting the headers on `/` and `/api/*`.

---

#### M-2 — Admin token and gateway key stored in `localStorage`

**Evidence**

```ts
// frontend/src/api.ts:48-54
export function getAdminToken(): string { return localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) ?? ''; }
export function setAdminToken(token: string): void { localStorage.setItem(...); }
```

```ts
// frontend/src/components/PlaygroundTab.tsx:43,291
useState(() => localStorage.getItem(PLAYGROUND_KEY_STORAGE) ?? '')
localStorage.setItem(PLAYGROUND_KEY_STORAGE, e.target.value);
```

**Impact.** `localStorage` is readable by any script on the origin. Combined with M-1 (no CSP) and
the unescaped-by-construction React tree, a single XSS — in this app, a dependency, or a future
feature — exfiltrates the **root admin credential** (which cannot be scoped or expired) and a live
gateway key. The token also survives tab close indefinitely; there is no idle timeout.

**Remediation.** Prefer an `HttpOnly; Secure; SameSite=Strict` cookie session minted by a
`/api/session` endpoint, with CSRF protection and a server-side expiry. If bearer-in-storage must
stay for single-user self-hosting, store it in `sessionStorage`, add a visible "expires when tab
closes" note, and ship the CSP from M-1 in the same release.

---

#### M-3 — Passthrough forwards client cookies and proxy headers to third-party upstreams

**Evidence**

```ts
// backend/src/routes/passthrough.ts:56-62
for (const [k, v] of Object.entries(request.headers)) {
  const lower = k.toLowerCase();
  if (lower !== 'host' && lower !== 'authorization' && lower !== 'content-length' && v) {
    forwardHeaders[k] = Array.isArray(v) ? v[0]! : v;
  }
}
```

Not excluded: `cookie`, `set-cookie`, `x-forwarded-for`, `x-real-ip`, `forwarded`,
`proxy-authorization`, `cf-connecting-ip`, `x-api-key`, and any custom auth header a client sends.
Response headers are likewise relayed with only four names stripped (`:88-95`), so upstream
`set-cookie` reaches the browser.

**Impact.** A gateway that serves a browser SPA will forward the admin session cookie to
`api.anthropic.com`/`api.groq.com`. Internal topology (`x-forwarded-for`) is disclosed to third
parties. A `set-cookie` from an upstream can overwrite cookies on the gateway origin.

**Remediation.** Replace blacklist with allowlist: forward only `content-type`, `accept`,
`accept-encoding`, `user-agent`, `openai-*`, `anthropic-*` and explicitly configured names.
Strip all `cookie`/`set-cookie`/`forwarded`/`x-forwarded-*`/`x-real-ip`. Do the same on the response
side (allowlist `content-type`, `content-disposition`, `retry-after`, `x-request-id`,
`x-ratelimit-*`).

---

#### M-4 — Chat prompts and completions are persisted in plaintext, always, with no opt-out

**Evidence**

```ts
// backend/src/routes/chat.ts:202-227
ChatHistoryRepo.add({ ... role: 'user', content: args.userMessage ... });
ChatHistoryRepo.add({ ... role: 'assistant', content: args.assistantMessage ... });
```

There is no config flag; the write is unconditional. `db/index.ts:545` caps it at 200 rows per pool
and `server.ts:128` purges after `METRICS_RETENTION_DAYS` (30 by default).

`SECURITY.md:59-60` says only *"Upstream API keys are encrypted at rest"* — which is true, but the
conversation content sitting next to them in the same SQLite file is not encrypted, and nothing tells
the operator that.

**Impact.** In a shared gateway, tenant A's prompts are readable by the admin (expected) and by
anyone who obtains a copy of `data/keygate.sqlite` or a backup (not expected). This is a
data-protection problem (GDPR/confidentiality) more than a technical one, and it is invisible in the
documentation.

**Remediation.** Add `HISTORY_ENABLED=true|false` and `HISTORY_RETENTION_DAYS`; document the
default in `SECURITY.md` under "Data protection notes"; consider storing only metadata
(tokens/model) by default and content only on opt-in; encrypt `chat_history.content` with the same
AES-256-GCM envelope used for upstream keys if it must be kept.

---

#### M-5 — Rate limiting keys on the socket IP; no `trustProxy`

**Evidence**

```ts
// backend/src/server.ts:42
keyGenerator: (request) => request.ip,
```

`Fastify({...})` at `:29-33` sets no `trustProxy`, and `config.ts` exposes no knob for it. Behind
Caddy/nginx/Traefik — the documented deployment shape (`docker-compose.yml:8-9` publishes
`${PORT}:3000`) — every client presents as the proxy's address.

**Impact.** `RATE_LIMIT_MAX=300/min` becomes a **single global budget for the entire internet**, so
one client exhausts it and everyone else receives 429. Conversely, per-client abuse cannot be
isolated. It also makes `authRejections`/`quotaRejections` metrics misleading.

**Remediation.** Add `TRUST_PROXY` (`false | true | <CIDR list>`) and pass it to Fastify, then key
the limiter on the resolved client IP with a fallback to `request.ip`. Document the required value
for each reverse proxy in `docs/`.

---

#### M-6 — `KEYGATE_REQUIRE_AUTH=false` produces a fully open, unattributed proxy

**Evidence**

```ts
// backend/src/auth.ts:53-56
export function authenticateGatewayKey(request: FastifyRequest): AuthResult {
  if (!CONFIG.requireAuth) { return { authenticated: true }; }   // no key, no scope
```

`authorizeGatewayKey` then returns early because `!auth.key` (`:100`), so no scope check and no quota
reservation happen. The mode is documented as "local offline debugging"
(`.env.example:15-17`) and defaulted on (`config.ts:69`), but nothing prevents it in production:
the flag is independent of `NODE_ENV`.

**Impact.** A single flipped environment variable turns the gateway into an unauthenticated proxy
for real paid upstream keys, with no attribution in logs and no budgets. Compose passes it straight
through (`docker-compose.yml:18`).

**Remediation.** Refuse `KEYGATE_REQUIRE_AUTH=false` when `NODE_ENV=production` (fail fast like the
secret check), or gate it behind an explicit `KEYGATE_ALLOW_INSECURE_LOCAL=true` that also forces
`HOST=127.0.0.1`. Log a loud warning on every boot in insecure mode.

---

#### M-7 — Idle-tab polling: 60 requests/min across five endpoints, overlapping, silent on failure

**Evidence**

```ts
// frontend/src/App.tsx:46-52, 80-92
return Promise.all([
  fetchStats().catch(() => null), fetchProviders().catch(() => []),
  fetchKeys().catch(() => []), fetchAliases().catch(() => []), fetchGatewayKeys().catch(() => []),
])
...
const interval = setInterval(loadData, 5000);
```

Measured against the running build with seed data:

| Endpoint | Bytes |
|---|---:|
| `/api/dashboard/stats` | 321 |
| `/api/providers` | 4 381 |
| `/api/keys` | 2 |
| `/api/aliases` | 1 679 |
| `/api/gateway-keys` | 206 |
| **per cycle** | **6 589** |

→ **60 requests/min and ~79 kB/min per open admin tab**, growing linearly with provider count
because each provider's full YAML spec is re-downloaded every 5 s.

Two behavioural defects ride along:

- `setInterval` does not wait for the previous cycle. A `/api/providers` call slower than 5 s stacks
  requests without bound (a browser tab left open during a slow DB easily reaches hundreds of
  in-flight requests; 250 resource entries accumulated during this audit's short interaction).
- Every individual rejection is swallowed (`.catch(() => null)`), and the outer `catch` only
  `console.error`s. The UI keeps showing stale data with no indicator.

**Remediation.** Poll only the visible tab; use 15–30 s for `/api/providers` (or ETag/`If-None-Match`);
replace `setInterval` with a self-scheduling `setTimeout` after the previous cycle settles; surface a
non-blocking "last updated / reconnecting" state; abort in-flight requests on unmount with
`AbortController`.

---

#### M-8 — Accessibility: unnamed selects, non-dialog modals, undersized targets

**Method.** Built production bundle, real Chromium via the accessibility scanner: axe matrix at
baseline/mobile/desktop/forced-colors/reduced-motion/zoom-200, plus a 45-step keyboard audit.

**Measured results**

| Page / state | Rule | Impact | Nodes |
|---|---|---|---:|
| Request Logs | `select-name` | **critical** | 3 |
| Gateway key modal | `target-size` (WCAG 2.2 SC 2.5.8) | serious | 3 |
| Dashboard (all viewports) | — | — | 0 |
| Forced-colors (all pages) | `color-contrast` | serious | 4–8 |

Accessible-tree evidence for the Logs tab — three comboboxes with no name:

```
- generic: "Status Filter:"   → combobox  (no accessible name)
- generic: "Provider:"        → combobox  (no accessible name)
- generic: "Endpoint:"        → combobox  (no accessible name)
```

Source cause:

```tsx
// frontend/src/components/LogsTab.tsx:96-97,109-110,123-124
<label className="block ...">Status Filter:</label>
<select className="...">          // no id, no htmlFor, no aria-label
```

Modal semantics are absent even though the overlay is a real modal:

```tsx
// frontend/src/components/GatewayKeysTab.tsx:214,248 ; KeysTab.tsx:189
<div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
```

Live checks with the key modal open: `document.querySelectorAll('[role=dialog]').length === 0`,
`[aria-modal=true] === 0`, and pressing **Escape leaves the modal open**. The overlay also intercepts
pointer events for the whole page (verified: clicking a nav tab timed out because the overlay blocked
it), so an accidental click outside cannot dismiss it.

**Impact.** A screen-reader user cannot tell which of the three filters they are changing; a
keyboard user lands in a modal with no announced role, no Escape, no focus restoration, and no way
back except tabbing to Cancel. WCAG 2.2 AA: 1.3.1, 2.1.1, 2.1.2, 2.4.3, 2.5.8, 4.1.2.

**Remediation**

1. Give every control an accessible name: `id` + `htmlFor`, or `aria-label` on the select
   (`HistoryTab.tsx:117-119` already does this correctly — copy that pattern).
2. Build one `<Modal>` component: `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, initial
   focus on the first field, focus trap, Escape to close, focus restored to the trigger, `inert` on
   the background.
3. Make the checkbox hit area ≥ 24×24 px (`w-6 h-6`, or a padded label).
4. Replace `text-slate-500`/`opacity-60` combos in forced-colors mode with
   `forced-color-adjust`-safe tokens (`text-slate-300` + `border` outline).
5. Add `@axe-core/playwright` with the scan matrix as a CI job so regressions are caught.

---

#### M-9 — No frontend tests, 33.7 % route coverage, no coverage gate

**Evidence.** `npm run test:coverage` (v8):

| Scope | Stmts | Branch | Funcs | Lines |
|---|---:|---:|---:|---:|
| All files | 59.89 | 52.38 | 64.07 | 61.03 |
| `routes/*` | **33.68** | — | — | — |
| `routes/models.ts` | 7.40 | | | |
| `engine/curl-parser.ts` | **0** | | | |
| `db/seed.ts` | **0** | | | |
| `index.ts` | **0** | | | |
| `routes/passthrough.ts` | **3.5** | | | |
| `routes/keys.ts` | 13.5 | | | |
| `routes/gateway-keys.ts` | 21.7 | | | |
| `routes/aliases.ts` | 18.5 | | | |

There are 11 backend test files and **zero** frontend test files; no Playwright/Cypress config exists.
`vitest.config.ts` collects coverage but never enforces it, and CI (`ci.yml:22-26`) runs plain
`npm test`.

Notably, the exact route implicated in H-1 (`passthrough.ts`) sits at 3.5 % — the highest-risk code
is the least tested.

**Impact.** Every finding in this report that is a *behavioural* defect could have been caught by a
route-level test. The absence of frontend tests means the admin credential flow, the 5 s polling,
and the modal behaviour have never been exercised automatically.

**Remediation.**

1. Add `thresholds: { lines: 60, branches: 50, functions: 60, statements: 60 }` now, then ratchet.
2. Write `app.inject()` route tests for auth (401/403/429 per boundary), key CRUD validation, alias
   CRUD, and `/v1/passthrough` scope.
3. Add Vitest + Testing Library for `api.ts` (token handling, 401 broadcast) and the modal component.
4. Add one Playwright smoke spec covering login → create key → create pool → send chat.

---

#### M-10 — Container runs as root and keeps a compiler; no `.dockerignore`

**Evidence**

```dockerfile
# Dockerfile:19-21
FROM node:22-alpine AS runner
RUN apk add --no-cache curl python3 make g++      # build toolchain in the runtime image
```

No `USER` directive anywhere → PID 1 runs as `root`. `npm ci --omit=dev` (`:30`) is executed *in the
runtime stage*, which is why `python3 make g++` is present: `better-sqlite3` has no musl prebuild and
compiles from source.

`.dockerignore` does not exist (verified at repo root). `COPY frontend/ ./` (`:6`) and
`COPY backend/ ./` (`:15`) therefore copy any local `node_modules/`, `dist/`, `data/`, `.env`, or
`*.sqlite` into the build context and into layers.

**Impact.** A compromised gateway process runs as root inside the container; the toolchain it needs
to compile a malicious addon is present; a developer machine with a populated `node_modules` or a
local `.env` produces a differently-built, potentially secret-leaking image; layers are far larger
than necessary.

**Remediation**

```dockerfile
# build better-sqlite3 once, copy it
FROM node:22-alpine AS build
RUN apk add --no-cache python3 make g++
COPY backend/package*.json ./ && RUN npm ci
...
FROM node:22-alpine AS runner
RUN apk add --no-cache curl && addgroup -S app && adduser -S app -G app
COPY --from=build /app/backend/node_modules ./node_modules
USER app
```

Add `.dockerignore` (`node_modules`, `dist`, `backend/public`, `data`, `.env*`, `*.sqlite*`,
`coverage`, `.git`, `.planning`, `.playwright-mcp`).

---

#### M-11 — Home Assistant integration: dead pruning code, stale caps, `Bearer None`

**Evidence**

1. **Orphan entities.** `entity.py` defines `hub_device`, `sub_device`, `async_remove_entity`, and
   `async_prune_stale_entities` — and is imported by **nothing**. Each platform re-implements
   `_hub_device`/`_sub_device` locally (`sensor.py:26-56`, `binary_sensor.py:25-55`,
   `button.py:26-56`). The pruning routine (`entity.py:55-79`) therefore never runs, so deleting a
   pool, key, or provider in KeyGate leaves its Home Assistant entities behind permanently.

2. **Stale pool caps.** `sensor.py:140-166` reads `daily_token_cap`/`daily_spend_cap` **once**, at
   entity creation, and closes over the values:

   ```python
   token_cap = pool.get("daily_token_cap") or 0
   spend_cap = pool.get("daily_spend_cap") or 0
   ... "fn": lambda d: _num(token_cap)          # never re-read
   ... return round((usage(d).get("spend") or 0) / spend_cap * 100, 1)
   ```

   Change a pool's cap in the UI and HA keeps reporting the old cap and a wrong utilisation
   percentage until the config entry reloads.

3. **`Bearer None`.** `api.py:149-158` builds the metrics request without the guard used elsewhere:

   ```python
   headers = {"Authorization": f"Bearer {self._admin_token}"}
   ```

   When no admin token is configured (the gateway-key-only setup the config flow allows), this
   sends the literal string `Bearer None`.

**Impact.** Silent data loss/staleness in the user's dashboard — the worst failure mode for a
monitoring integration — plus integration-created garbage in the entity registry that survives
forever.

**Remediation.** Import and use `entity.py` (single source of truth) and call
`async_prune_stale_entities(hass, entry, platform_domain, wanted_unique_ids)` after each entity
sync. Make cap sensors `lambda d: _num(_current_pool(d).get("daily_token_cap"))` so they read the
live coordinator payload. Guard `async_get_metrics` with the same `if not self._admin_token: raise
KeyGateAuthError(...)` used at `api.py:112-115`.

---

#### M-12 — The master key cannot be rotated

**Evidence.** `crypto.ts:8-32` writes `{encrypted, iv, tag}` with no key identifier or version.
`CONFIG.masterKey` is derived once at boot (`config.ts:41-42`). Nothing re-encrypts existing rows.

**Impact.** Rotating `KEYGATE_MASTER_KEY` — a normal response to suspected compromise, and a
requirement under most key-management policies — instantly makes every stored upstream key
undecryptable, taking the gateway down. Operators are effectively locked into one key forever.

**Remediation.** Add a `key_version INTEGER DEFAULT 1` column to `api_keys`, attempt decryption with
the current key then fall back to previous versions listed in `KEYGATE_MASTER_KEY_PREVIOUS`, and
provide an offline re-encrypt command. Document rotation in `SECURITY.md`.

---

### LOW

---

| ID | Finding | Evidence | Remediation |
|---|---|---|---|
| **L-1** | `Authorization` scheme parsing is case-sensitive, so `bearer x` is rejected (§2.1 of RFC 9110 says schemes are case-insensitive). Interop friction with hand-rolled clients, not a vuln. | `auth.ts:25-29` `header.startsWith('Bearer ')` | Lowercase the scheme portion before comparing. |
| **L-2** | Unauthenticated `/healthz` returns the raw database error string and the active key count — internal file paths / SQLite messages leak to anonymous callers. | `routes/health.ts:14-24`; confirmed public because `isManagementPath` only matches `/api` and `/metrics` (`auth.ts:184-187`) | Return `database: "error"`; log the detail. Drop `activeKeys` or gate it. |
| **L-3** | Two error shapes on `/v1`: hand-built `{error:{message,type,param,code}}` vs. Fastify's `{statusCode,error,message}` (malformed JSON, 404, 413). OpenAI SDKs surface the second as a generic APIError. | `errors.ts:63-72` vs. absent `setErrorHandler` (grep: 0 matches) | Register `setErrorHandler` that maps framework errors into the OpenAI envelope on `/v1` paths. |
| **L-4** | Provider templates are compiled on **every** request: `Handlebars.compile` and `jsonata(...)` re-parse the same static template per call. | `mapper.ts:163,166,260,366` | Memoise by `(engine, templateString)` in a bounded `Map`; compile at provider-save time and cache on the spec. |
| **L-5** | Missing indexes on two hot-ish filters: `api_keys(provider_id)` (FK columns are **not** auto-indexed in SQLite) and `chat_history(trace_id)` (used by `getByTrace`). | `schema.ts:19-43,137-153`; queries at `db/index.ts:145,622` | Add `CREATE INDEX IF NOT EXISTS idx_api_keys_provider ON api_keys(provider_id)` and `idx_chat_history_trace ON chat_history(trace_id)` after the 200-row cap makes them cheap. |
| **L-6** | In-memory fixed-window quota allows a 2× burst across the window boundary, and `tpm` is charged only **after** the response, so N concurrent requests can all pass the check. | `gateway-quota.ts:19-42`; `addTokens` called post-response | Document the behaviour, or move to a token bucket / sliding log; reserve an estimated token cost at admission. |
| **L-7** | The canonical schema is split: `schema.ts` creates tables, `migrations.ts` adds 12 columns (`description`, `endpoint_kind`, caps, search, classifier, tiers, `endpoint`, `cost`, `pool_name`). A reader of `schema.ts` sees an incomplete model, and `ModelAliasRepo.upsert` depends on migration ordering. | `schema.ts:45-64` vs `migrations.ts:18-36` | Fold the current columns into `schema.ts` (it is `IF NOT EXISTS`, so fresh DBs get them) and keep migrations only for already-deployed DBs. Add a comment table documenting column provenance. |
| **L-8** | Dead code and misleading names: `hub_device`/`sub_device`/`async_prune_stale_entities` unused; `history.ts:14-15` is a redundant ternary with identical branches; `cryptoRandomSegment()` uses `Math.random()` despite the name. | `entity.py:18-79`; `routes/history.ts:12-15`; `engine/quick-add.ts:365-366` | Delete or wire up the HA helpers (M-11); simplify the ternary; rename to `randomSegment()` or use `crypto.randomBytes` (it feeds primary-key suffixes). |
| **L-9** | Documentation drift: README badge says **63** tests, `BLOCKERS.md:12` says **44**, actual is **82**. No OpenAPI/Swagger document exists; the API contract lives only in README prose. | `README.md:9`, `BLOCKERS.md:12` | Make the badge dynamic (`shields.io/endpoint`) or drop the number; generate an OpenAPI 3.1 doc from Fastify schemas once H-4 adds them. |
| **L-10** | Footer links open `target="_blank"` without `rel="noopener noreferrer"`. Modern browsers imply `noopener`, so this is hygiene rather than a live risk — but it is also caught by `web-design-guidelines`. | `App.tsx:200-202` | Add `rel="noreferrer"`. |
| **L-11** | Admin UX uses blocking `alert()` and `window.confirm()`; neither is styleable, screen-reader-friendly, or consistent with the design system. | `ProvidersTab.tsx:203,209`; `GatewayKeysTab.tsx:61`; `HistoryTab.tsx:94` | Use the Modal/Toast component introduced for M-8, with `role="alertdialog"` for destructive actions. |
| **L-12** | Vite emits content-hashed asset filenames, but `@fastify/static` serves everything with `cache-control: public, max-age=0`, so every page load revalidates the immutable bundle. | measured header; `server.ts:99-102` | `setHeaders` for `/assets/*` → `public, max-age=31536000, immutable`; keep `index.html` at `no-cache`. |

---

## 5A. Remediation status (post-audit)

Every finding was re-checked against the working tree after the fixes. Status legend:
**Fixed** = code changed and covered by the verification suite below; **Fixed (documented)** = the
current behaviour is intentional and documented; **Partial** = the reported risk is reduced but part
of the remediation is still open. No finding remains Partial.

| ID | Finding | Status | Evidence |
|---|---|---|---|
| **H-1** | Passthrough scope bypass / unmetered proxy | **Fixed** | `backend/src/routes/passthrough.ts` now enforces gateway-key pool scope via `poolsForProvider`, rejects traversal (including double-encoded), allowlists request/response headers, re-checks the final origin, applies a request timeout, and writes a `request_logs` row for every call. Regression tests: traversal → `400`/`404`, scoped key → `403`, wildcard → `503`. |
| **H-2** | Placeholder secrets pass production validation | **Fixed** | `backend/src/config.ts` rejects known placeholders, enforces ≥16 chars, fails low-entropy keys in production, supports `KEYGATE_MASTER_KEY_PREVIOUS`, and refuses `KEYGATE_REQUIRE_AUTH=false` in production. `.env.example` leaves secrets empty with `openssl rand -hex 32` guidance; `docker-compose.yml` fails fast with `:?`. |
| **H-3** | Dependency advisories, no audit gate | **Fixed** | `backend/package.json` overrides (`glob`, `minimatch`, `ip-address`, `fast-uri`) plus bumped `fastify`/`handlebars`; unused `zod` removed. `npm audit --omit=dev --audit-level=high` → **0 vulnerabilities** in `backend` and `frontend`. CI runs `test:coverage` and the audit gate; `.github/dependabot.yml` added. |
| **H-4** | No request validation for caps | **Fixed** | `backend/src/routes/schemas.ts` + JSON Schemas in `keys.ts`, `gateway-keys.ts`, `aliases.ts`, `providers.ts`, `pricing.ts`. Tests assert non-numeric/negative caps → `400` and numeric strings are coerced (`tests/validation.test.ts`). |
| **M-1** | Missing security headers / CSP | **Fixed** | `backend/src/server.ts` `onSend` hook emits CSP, `nosniff`, `DENY`, `no-referrer`, COOP/CORP, permissions policy, and HSTS on HTTPS. Test asserts the headers on `/healthz`. |
| **M-2** | Admin token and gateway key in `localStorage` | **Fixed** | `frontend/src/api.ts:48-60` and `PlaygroundTab.tsx` use `sessionStorage`; README updated. |
| **M-3** | Passthrough forwards cookies/proxy headers | **Fixed** | `backend/src/routes/passthrough.ts` now allowlists request headers (`FORWARDED_REQUEST_HEADERS` + `openai-`/`anthropic-` prefixes: `accept*`, `content-type`, conditional reads, provider-version headers) and response headers (`FORWARDED_RESPONSE_HEADERS` + `x-ratelimit-`/vendor prefixes), so `Cookie`, `Forwarded`/`X-Forwarded-*`, `X-Real-IP`, `Proxy-Authorization`, arbitrary client headers and upstream `Set-Cookie` never cross the proxy. Provider auth/static headers are applied last by `applyAuth`. Regression tests: `backend/tests/security.test.ts` §F. |
| **M-4** | Unconditional plaintext history | **Fixed** | `recordChatHistory` early-returns unless `CONFIG.historyEnabled`; `HISTORY_ENABLED=false` documented in README/`.env.example`. |
| **M-5** | Rate limiting keys on the socket IP | **Fixed** | `TRUST_PROXY` parsed in `config.ts` and passed to Fastify `trustProxy` in `server.ts`; documented for Traefik/Nginx/Cloudflare deployments. |
| **M-6** | `KEYGATE_REQUIRE_AUTH=false` opens the proxy | **Fixed** | Production startup now throws in `config.ts` when auth is disabled; the variable remains available for local debugging only. |
| **M-7** | Idle-tab polling volume and silent failures | **Fixed** | `frontend/src/App.tsx` polls only visible tabs, self-schedules a 15 s `setTimeout`, aborts on unmount, retries on `online`, and shows stale/`lastUpdated` state with per-endpoint fallbacks. |
| **M-8** | Accessibility of admin UI | **Fixed** | New `Modal.tsx`/`ConfirmDialog.tsx` (`role="dialog"`/`alertdialog`, focus trap, Escape); all seven tabs migrated; labels wired via `htmlFor`/`id`; ≥24 px targets; `role="alert"`/`status` banners; `:focus-visible`, forced-colors and reduced-motion rules in `index.css`. |
| **M-9** | No coverage gate / low route coverage | **Fixed** | Backend: `backend/vitest.config.ts` gates coverage at 55/48/58/56 and `backend/tests/validation.test.ts` adds 11 boundary/auth/header/traversal/scope/OpenAPI tests. Frontend: `frontend/vitest.config.ts` + `src/test/setup.ts` add Vitest/Testing Library with a coverage ratchet; `Modal.test.tsx`, `ConfirmDialog.test.tsx`, and `api.test.ts` cover focus trapping, Escape/backdrop close, focus restoration, inert background, busy/destructive states, `sessionStorage` token handling, bearer headers, and the 401 broadcast (17 tests). CI runs `test:coverage` for both packages. `frontend/e2e/console.spec.ts` adds a Playwright suite that logs in, walks every tab, and creates/revokes/deletes a gateway key through the UI; **3/3 tests pass** against the live arm64 container. |
| **M-10** | Root container with a compiler, no `.dockerignore` | **Fixed** | `Dockerfile` is a four-stage build with a production-deps stage, no compiler/curl in the runner, `USER node`, and a node-based healthcheck; `.dockerignore` added; compose healthcheck updated. **Built and run** on the arm64 HAOS host: `docker build -t keygate:audit` succeeded (322 MB), and the container runs healthy as uid 1000 with `/healthz` reporting `database: "ok"`. The arm64 build needed `python3 make g++` in `backend-builder` because `better-sqlite3` has no musl/arm64 prebuild. |
| **M-11** | HA dead pruning, stale caps, `Bearer None` | **Fixed** | `sensor.py`, `binary_sensor.py`, `button.py` now import `hub_device`/`sub_device`/`async_prune_stale_entities`, track live entity objects, prune deleted items, and include the static `refresh` button in the wanted set. `_pool_metrics` reads caps/strategy/endpoint/timeout from every poll. `api.py:async_get_metrics` raises when no admin token is configured. **Live HA test passed** on HA 2026.10.4 / Python 3.14: a real config flow against the running gateway created an entry that reached `loaded` with **28 entities** and **28 services** (rotation and expiry added two more since; `services.yaml` now registers 30), and the error log had no component errors. The live test also found and fixed a `via_device` deprecation (removed in HA 2027.8): `entity.py` now resolves the hub's `via_device_id` through the device registry, and `__init__.py` registers the hub device before the platforms load. |
| **M-12** | Master key cannot be rotated | **Fixed** | `key_version` column + migration, `KEYGATE_MASTER_KEY_PREVIOUS` fallback in `crypto.ts`, and idempotent `backend/src/reencrypt.ts` (`npm run reencrypt` / `reencrypt:prod`). The script verifies each row with the current key (not just `key_version`), so a second rotation still re-encrypts old rows. Rotation procedure documented in README and covered by `tests/crypto-rotation.test.ts`. |
| **L-1** | Case-sensitive `Bearer` scheme | **Fixed** | `readBearerToken` in `auth.ts` parses the scheme case-insensitively without a backtracking regex (see §10.3 alert #1). |
| **L-2** | `/healthz` leaks DB error details | **Fixed** | `routes/health.ts` logs the error and returns `database: "error"`; details never reach the probe. |
| **L-3** | Two error shapes on `/v1` | **Fixed** | `server.ts` `setErrorHandler` maps framework errors into the OpenAI envelope on `/v1` paths. |
| **L-4** | Templates compiled on every request | **Fixed** | `engine/mapper.ts` has bounded module-level caches for Handlebars and JSONata (`MAX_TEMPLATE_CACHE = 100`). |
| **L-5** | Missing `api_keys(provider_id)` / `chat_history(trace_id)` indexes | **Fixed** | Added to `schema.ts` and to `migrations.ts` for existing databases. |
| **L-6** | Fixed-window quota burst / post-response TPM | **Fixed (documented)** | `engine/gateway-quota.ts` documents the 2× boundary burst and post-response TPM charging; the algorithm is intentionally unchanged. |
| **L-7** | Schema split between `schema.ts` and `migrations.ts` | **Fixed** | `schema.ts` now declares the current columns (`key_version`, `endpoint`, `cost`, `pool_name`, alias extras) and indexes; migrations only alter old databases. |
| **L-8** | Dead code and misleading names | **Fixed** | HA helpers wired up (M-11); `routes/history.ts` ternary simplified; `engine/quick-add.ts` uses `crypto.randomBytes` in a private `randomSegment()`. |
| **L-9** | Doc drift / no OpenAPI document | **Fixed** | README test badge no longer claims a stale count; `BLOCKERS.md` updated; OpenAPI 3.1 served at `GET /api/openapi.json` from route schemas (`@fastify/swagger`, admin auth) and asserted in tests; new env vars documented. |
| **L-10** | Footer links lack `rel` | **Fixed** | `frontend/src/App.tsx` uses `rel="noopener noreferrer"`. |
| **L-11** | Blocking `alert()` / `confirm()` | **Fixed** | Replaced by `Modal`/`ConfirmDialog` across all tabs; no `alert`/`confirm` remains in `frontend/src`. |
| **L-12** | Immutable assets revalidated | **Fixed** | `server.ts` serves `/assets/*` with `public, max-age=31536000, immutable` and keeps `index.html` at `no-cache`. |
| **PA-1** | Rate-limit rejections returned `500 {}` instead of `429` (found during post-audit verification) | **Fixed** | `@fastify/rate-limit` throws whatever `errorResponseBuilder` returns, and the global handler only reads `statusCode`; the builder returned a plain object, so every rejection became a 500 with an empty body and no `Retry-After`. `server.ts:153-157` now returns an `Error` carrying `context.statusCode`; `backend/tests/rate-limit.test.ts` asserts the global `429` envelope, `Retry-After`, and the `/v1` `rate_limit_error` envelope. Proven live: 320-request burst → 300 × `200` + 20 × `429`. |

### Verification run (this working tree)

```
backend  npm run typecheck      -> clean (tsc --noEmit && tsc -p tsconfig.test.json)
backend  npm run lint           -> clean (oxlint src tests, no output)
backend  npm test               -> 16 files passed, 141 tests passed
backend  npm run test:coverage  -> statements 65.07% / branches 55.63% /
                                   functions 70.50% / lines 66.52% (all above the gate)
backend  npm audit --omit=dev --audit-level=high  -> 0 vulnerabilities
frontend npm run lint           -> clean
frontend npm run build          -> tsc -b && vite build; JS 369.97 kB (gzip 100.45 kB),
                                   CSS 47.10 kB (gzip 8.30 kB)
frontend npm run test:coverage  -> 3 files / 17 tests passed; statements 8.17% / branches 5.49% /
                                   functions 7.26% / lines 8.10% (all above the ratchet threshold)
frontend npm audit --omit=dev --audit-level=high  -> 0 vulnerabilities
frontend npm run test:e2e      -> 3/3 Playwright tests passed against the live container
HA       python -m compileall homeassistant/custom_components/keygate -> OK
Docker   docker build -t keygate:audit . -> success, 322 MB (aarch64/musl)
```

### Live verification on real hardware

Run against a disposable KeyGate container on a Raspberry Pi 5 (HAOS 2026.10.4, aarch64,
Docker 29.8.2), reached over SSH. The instance used a fresh data volume and generated secrets,
and was never the user's production data.

| Area | Setup | Result |
|---|---|---|
| Container build | `docker build -t keygate:audit .` on arm64 HAOS | Success, **322 MB**, four-stage build; `USER node` (uid 1000) at runtime |
| Container run | `keygate-audit`, `-p 3000:3000`, mounted SQLite volume | Healthy; `/healthz` → `{"status":"healthy","database":"ok"}` |
| Playwright E2E | `@playwright/test` 1.64.1 / Chromium, `KEYGATE_E2E_URL=http://192.168.1.12:3000` | **3/3 passed** on the final rebuilt image: wrong-token rejection + unlock, every console tab renders, gateway key create → revoke → delete through the UI |
| k6 smoke | k6 v2.3.0 arm64, 1 VU / 15 s | **180/180 checks (100%)**, 0 failed requests, p95 **5.80 ms** |
| k6 load | 10 VUs / 2 m 50 s, instance limits raised for throughput | **8,532 requests, 0 failed (0%)**; 17,064/17,064 checks passed; p95 **4.84 ms**, p99 5.88 ms, max 13.46 ms; **0** 5xx, **0** auth failures |
| k6 soak | 5 VUs / 10 min, instance limits raised for throughput | **17,715 requests, 0 failed**; 35,430/35,430 checks passed; p95 **4.29 ms**, max 18.01 ms. A repeat run sampled RSS every 15 s: 56 MiB → 72 MiB during the first minute, then flat at **71–73 MiB for the remaining 9 minutes**, 71.29 MiB after the run — heap warm-up, not a growth trend |
| Rate limiter | default `RATE_LIMIT_MAX=300`/min, 100 req/s burst | **300 × `200` then 20 × `429`** in a 320-request burst; body `{"error":"Rate limit exceeded: retry in 39 seconds"}`, `Retry-After: 39`, `X-RateLimit-Remaining: 0`. k6 `ratelimit` scenario (100 req/s, 20 s): **6,003 requests**, **5,583 rate-limited (93.00%)**, **0** 5xx / server errors, **0** auth failures, all thresholds passed |
| HA component runtime | HA 2026.10.4 container, live gateway API | Module imports; health/stats/providers/pools/keys/gateway-keys/pricing work; `/metrics` denied without an admin token |
| HA config flow | Disposable HA container + live gateway, real flow submission | Entry reaches `loaded`: **28 entities**, no component errors; only the standard "custom integration not tested" warning. The run predates the two token-lifecycle services, so it saw 28; `services.yaml` now registers **30**, counted statically rather than re-run in HA. |

Reproduce any of these against a disposable instance:

```bash
# Docker image (multi-stage, non-root)
docker build -t keygate:audit .
docker run -d --name keygate-audit -p 3000:3000 \
  -e NODE_ENV=production -e KEYGATE_MASTER_KEY=... -e KEYGATE_ADMIN_TOKEN=... \
  -e KEYGATE_DB_PATH=/data/keygate.sqlite -v keygate-data:/data keygate:audit

# Playwright E2E (mutates the target: creates and deletes one key)
cd frontend && npm run test:e2e:install
KEYGATE_E2E_URL=http://127.0.0.1:3000 KEYGATE_E2E_ADMIN_TOKEN=... npm run test:e2e

# k6: smoke, raw throughput, limiter proof, soak
docker run --rm --network host -e BASE_URL=http://127.0.0.1:3000 \
  -e ADMIN_TOKEN=... -e GATEWAY_KEY=... -e SCENARIO=smoke \
  -v "$PWD/load-tests:/scripts" grafana/k6 run /scripts/keygate.js

# Home Assistant: copy custom_components/keygate into <config>/custom_components,
# restart, then Settings -> Devices & services -> Add integration -> KeyGate
# (url, admin token, optional gateway key).
```

The Playwright run also caught a real accessibility defect that unit tests could not: the gateway-key
form labels were not associated with their inputs, so `getByLabel` could not find them. Fixed in
`frontend/src/components/GatewayKeysTab.tsx` with `htmlFor`/`id` pairs. The E2E suite is destructive
by design (it creates and deletes a key) and is documented as disposable-instance-only.

The k6 run caught a second defect that neither the unit suite nor the audit had exercised: rate-limit
rejections came back as **`500 {}`** rather than `429`, because `@fastify/rate-limit` throws the
builder's return value and the returned plain object had no `statusCode`. The fix is in
`backend/src/server.ts:153-157`, with regression coverage in `backend/tests/rate-limit.test.ts`; the
burst and k6 results above are from the rebuilt image.

**Still not performed:** end-to-end provider streaming under load (needs a real upstream or a mock
provider; the k6 profile covers the gateway's own endpoints).

---

## 6. Verified baseline at audit time (before fixes)

These are the audit's original measurements, kept for traceability. The post-fix run is in
[§5A](#5a-remediation-status-post-audit); current results were materially better (138 backend +
17 frontend tests, 0 advisories, security headers and validation enforced).

All commands were run in this audit; outputs are the real ones.

### Backend

```
> tsc --noEmit && tsc -p tsconfig.test.json      # clean
> oxlint src tests                               # clean
> vitest run
  Test Files  11 passed (11)
       Tests  82 passed (82)
    Duration  3.94s
```

```
% Coverage report from v8
All files       | 59.89 | 52.38 | 64.07 | 61.03
src             | 67.44 | 64.56 | 70.27 | 67.63
 auth.ts        | 89.65 | 80.39 |   100 | 90.56
 config.ts      |    76 |  62.5 | 85.71 |    76
 crypto.ts      | 96.55 | 66.66 |   100 | 96.55
 index.ts       |     0 |   100 |     0 |     0
```

### Frontend

```
> oxlint                                        # clean
> tsc -b && vite build
  vite v8.3.2  building for production
  1909 modules transformed
  dist/../backend/public/assets/index-*.js   361.96 kB │ gzip: 98.09 kB
  dist/../backend/public/assets/index-*.css   46.17 kB │ gzip:  8.02 kB
```

### Dependencies

```
backend : 8 advisories (1 critical, 1 high, 5 moderate, 1 low)   → see H-3
frontend: 0 advisories
```

### Live product checks

Audit-time results (the ❌ rows are the findings addressed in §5A):

| Check | Result |
|---|---|
| Boot in `NODE_ENV=production` with real secrets | ✅ healthy, DB created and seeded |
| Boot with a missing secret | ✅ throws (fail-fast works) |
| `/healthz` | ✅ 200 `{status:"healthy", database:"ok"}` |
| Admin hook on `/api/*` and `/metrics` | ✅ 401 without bearer |
| Gateway auth on `/v1/*` | ✅ 401 without bearer, 403 outside pool scope |
| Pool scoping on `/v1/chat/completions` | ✅ 403 `model_not_allowed` |
| Pool scoping on `/v1/passthrough/*` | ❌ **not enforced** (H-1) |
| Numeric cap validation | ❌ **not enforced** (H-4) |
| Security headers | ❌ absent (M-1) |
| Dashboard axe scan | ✅ 0 violations (forced-colors: contrast only) |
| Request Logs axe scan | ❌ 3 × `select-name` critical (M-8) |

---

## 7. Remediation roadmap

> **Status:** every item below has been implemented in this working tree; see
> [§5A](#5a-remediation-status-post-audit) for per-finding evidence, the Docker/HA/Playwright/k6
> results, and the one remaining environment-limited caveat (provider streaming needs a real upstream).

### Release-blocking (do before any shared / internet-facing deployment) — ~3–4 days

1. **H-1** passthrough: scope enforcement, timeout, metering, header allowlist. *(1.5 d)*
2. **H-2** secrets: empty `.env.example`, placeholder detection, README rewrite. *(0.5 d)*
3. **H-3** dependencies: `handlebars` 4.7.10, drop `zod`, `fastify` 5.12.7, `overrides`, CI audit. *(0.5 d)*
4. **H-4** validation: JSON Schema on all mutating routes + coercion + tests. *(1 d)*
5. **M-1** helmet + CSP, in the same release as **M-2** storage change. *(0.5 d)*

### Hardening sprint — ~1 week

6. **M-3** header allowlists (request and response).
7. **M-5** `TRUST_PROXY`; **M-6** refuse insecure auth in production.
8. **M-4** history toggle + docs + optional encryption.
9. **M-8** modal component + accessible names + focus management + axe CI job.
10. **M-7** polling redesign (visible tab only, self-scheduling, abort, error state).
11. **M-10** non-root runtime stage, copy `node_modules` from builder, `.dockerignore`.

### Quality and operations — ~1 week

12. **M-9** coverage thresholds + route tests + Playwright smoke.
13. **M-11** HA integration fixes (import `entity.py`, live caps, auth guard).
14. **M-12** key rotation (`key_version` + previous keys).
15. **L-4** template cache; **L-5** indexes; **L-12** asset caching.
16. **L-3** unified error handler; **L-9** OpenAPI 3.1 from schemas; docs refresh.
17. **L-1/L-2/L-6/L-7/L-8/L-10/L-11** cleanup pass.

---

## 8. Appendix A — Reproduction evidence

### A.1 Passthrough scope bypass

```http
POST /api/gateway-keys
{"name":"audit-scoped","allowed_aliases":["default"],"rpm_limit":0,"tpm_limit":0}
→ 200 {"token":"kg-live_oFq…","masked_token":"kg-live_...w5ua"}
```

```http
POST /v1/chat/completions            Authorization: Bearer kg-live_oFq…
{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}
→ 403 {"error":{"message":"Gateway API key is not permitted to use model 'gpt-4o'.",
                "code":"model_not_allowed"}}
```

```http
POST /v1/passthrough/anthropic-messages/v1/messages   Authorization: Bearer kg-live_oFq…
→ 503 {"error":{"message":"No healthy active keys available for provider 'anthropic-messages'."}}

GET  /v1/passthrough/nonexistent-provider/whatever    Authorization: Bearer kg-live_oFq…
→ 404 {"error":{"message":"Provider 'nonexistent-provider' not found or inactive."}}
```

Same key. Chat path enforces scope; passthrough path does not.

### A.2 Non-numeric caps

```http
POST /api/keys
{"provider_id":"openai-compatible","key_name":"audit-typed-cap","api_key":"sk-audit-fake-key",
 "rpm_cap":"abc","tpm_cap":"xyz","daily_budget_cap":"nope"}
→ 200 {"success":true,"id":"7b44…"}

GET /api/keys
→ [{"rpm_cap":"abc","tpm_cap":"xyz","daily_budget_cap":"nope", ...}]
```

### A.3 Missing security headers

```
GET /            → 200, headers: accept-ranges, cache-control, content-length, content-type,
                            etag, last-modified, x-ratelimit-*
GET /healthz     → 200, headers: content-length, content-type, x-ratelimit-*
(no CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, HSTS)
```

### A.4 Modal semantics

```js
// with the "Generate Gateway Bearer Token" modal open
document.querySelectorAll('[role=dialog]').length   // 0
document.querySelectorAll('[aria-modal=true]').length // 0
// Escape pressed → modalStillOpen: true
// click on nav tab → intercepted by .fixed.inset-0.z-50 overlay
```

### A.5 Polling volume

```js
// App.tsx issues these every 5000 ms
/api/dashboard/stats  321 B
/api/providers      4 381 B   ← full YAML spec per provider
/api/keys               2 B
/api/aliases        1 679 B
/api/gateway-keys     206 B
                    ────────
                    6 589 B / cycle  →  60 req/min, ~79 kB/min per idle tab
```

---

## 9. Appendix B — Audit limitations

- **No dynamic API fuzzing.** No autonomous black-box pentest was run during the audit. Findings were
  derived from code reading plus targeted live reproductions; the fixed authorization, traversal and
  scope vectors are now covered by `backend/tests/validation.test.ts` and
  `backend/tests/security.test.ts`.
- **No load testing at audit time.** Quota burst-splitting (L-6), polling concurrency (M-7), and
  template-compile cost (L-4) were reasoned from code. *(Post-audit: smoke, load, soak, and a
  rate-limit scenario were run with k6 against the arm64 container — results in §5A.)*
- **No real Home Assistant runtime at audit time.** M-11 was a static review against the HA 2024+
  entity/coordinator API. *(Post-audit: a real config flow on HA 2026.10.4 created a loaded entry
  with 28 entities; the live run also surfaced and fixed a `via_device` deprecation.)*
- **Windows host.** All commands ran on Windows; shell behaviours (line endings, path handling) were
  not exercised on Linux, though CI uses `ubuntu-latest`.
- **Time-boxed.** The 30 remaining frontend components were reviewed by targeted grep for the
  relevant pattern class (a11y, storage, polling, XSS) rather than line-by-line reading; the
  components carrying the most risk (`App`, `api`, `LogsTab`, `HistoryTab`, `GatewayKeysTab`,
  `KeysTab`, `ProvidersTab`, `RoutingTab`, `PlaygroundTab`) were read directly.

---

## 10. Post-audit: GitHub security alert triage

The audit covered the source. GitHub's own scanners cover the repository state, so the three alert
streams were triaged separately. Query used for each stream:

```powershell
gh api "repos/KeyGateOrg/KeyGate/dependabot/alerts?per_page=100"
gh api "repos/KeyGateOrg/KeyGate/code-scanning/alerts?state=open"
gh api "repos/KeyGateOrg/KeyGate/secret-scanning/alerts?state=open"
```

### 10.1 Dependabot — 29 alerts, 0 open

All 29 were already `state: fixed` when triaged. They map to the H-3 remediation (overrides and
version bumps) and arrive as Dependabot PRs that CI gates.

| Package | Ecosystem / manifest | Severity | Alerts | Remediation | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `handlebars` | npm, `backend/package-lock.json` | critical ×2, medium ×1 | 1, 2, 3 | Bumped to a patched release; template input is additionally admin-only and rendered from stored specs | **Fixed** |
| `vite` | npm, `backend/`, `frontend/` lockfiles | high ×4, medium ×10, low ×2 | 4–15 | Bumped via Dependabot PR; CI rebuilds both bundles | **Fixed** |
| `fast-uri` | npm, `backend/package-lock.json` | medium ×4, low ×4 | 21–28 | `overrides.fast-uri` pins the patched version through Fastify's dependency tree | **Fixed** |
| `zod` | npm, `backend/package-lock.json` | high ×1 | 20 | Dependency removed (validation uses Fastify JSON Schemas) | **Fixed** |
| `ip-address` | npm, `backend/package-lock.json` | medium ×1 | 19 | `overrides.ip-address` pins the patched version | **Fixed** |
| `glob` | npm, `backend/package-lock.json` | medium ×1 | 29 | `overrides.glob` pins the patched version | **Fixed** |
| `fastify` | npm, `backend/package-lock.json` | low ×1 | 18 | Bumped to the patched minor | **Fixed** |
| `@vitest/mocker` | npm, `backend/package-lock.json` | medium ×2 | 16, 17 | Bumped with the test toolchain | **Fixed** |

Guardrails: CI runs `npm audit --omit=dev --audit-level=high` in both workspaces (currently
**0 vulnerabilities**), and `.github/dependabot.yml` keeps npm and Actions current on a weekly
schedule.

### 10.2 Secret scanning — 0 alerts

No alert is open. The repository stores no provider key: upstream credentials are encrypted with
AES-256-GCM at rest and the only secrets in CI come from `secrets.*`. If an alert ever appears, the
response is rotate → revoke → clean history → record, per `memory-bank/runbook.md`.

### 10.3 Code scanning (CodeQL) — 12 alert records, 0 open (9 fixed, 3 dismissed as accepted risk)

Code scanning had never run, so the alerts endpoint returned `404 no analysis found`. `.github/workflows/codeql.yml`
was added (push to `main`, pull requests, weekly, `build-mode: none`), which produced the first
analysis and 7 findings. All 7 were fixed in source. Moving the two request-forgery sinks by a few
lines made CodeQL re-report each flow as a new alert (#8–#11), and the DECISION 17 hardening that
moved the passthrough sink added #12; source comments in the form
`// codeql[js/request-forgery]` are **not** honoured by code scanning in this setup (verified: the
alert moved with the sink line and stayed open). The passthrough flow (#12) is now additionally
carried as a **CodeQL model pack** under `.github/codeql/extensions/keygate-javascript/` that
declares `resolvePassthroughTarget`'s return value a `request-forgery` barrier, so re-analyses
recognise the host/protocol constraint on merit instead of relying on the manual dismissal. The
quick-add probe (#5) keeps its manual dismissal because its target is genuinely admin-supplied.

| # | Severity | Rule | Location | Cause | Remediation | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | high | `js/polynomial-redos` | `backend/src/auth.ts:29` | `/^Bearer[ \t]+(.+)$/i` backtracks over every run of spaces/tabs in the `Authorization` header, which an unauthenticated caller controls | `readBearerToken` now slices the scheme, checks the separator and trims — one pass, no regex | **Fixed** |
| 2 | high | `js/polynomial-redos` | `backend/src/engine/quick-add.ts:62` | `/\/*$/` (trailing-slash strip) backtracks over runs of `/` in an admin-supplied base URL | `stripTrailingSlashes` walks back from the end with `charCodeAt`, used by `normalizeBase` and `scanProviderBase` | **Fixed** |
| 3 | high | `js/polynomial-redos` | `backend/src/engine/quick-add.ts:302` | Same trailing-slash regex, second call site in the probe path | Same scanner; regression test uses `https://api.openai.com////` | **Fixed** |
| 4 | high | `js/polynomial-redos` | `backend/src/engine/quick-add.ts:358` | `slugify` chained `[^a-z0-9]+` and `/^-+|-+$/`, quadratic on long hyphen runs in a provider name | `slugify` is a single character loop that collapses separators, trims edges and caps at 40 chars; test uses 10,000 hyphens | **Fixed** |
| 5 | critical | `js/request-forgery` | `backend/src/engine/quick-add.ts:260` | The probe `fetch` takes an admin-supplied provider URL | `validatedProbeUrl` allows only `http`/`https`, rejects embedded credentials and `169.254.169.254` / `metadata.google.internal`; LAN targets are a supported feature, so a host allowlist is intentionally not used | **Dismissed — accepted risk** |
| 6 | critical | `js/request-forgery` | `backend/src/routes/passthrough.ts:154` | The passthrough `fetch` uses a URL derived from the client path plus provider auth templating | The client path is constrained to the admin-configured provider base, and the final URL is re-parsed after `applyAuth` to assert protocol, origin and base-path prefix before the fetch | **Dismissed — accepted risk** |
| 7 | high | `js/incomplete-multi-character-sanitization` | `backend/src/engine/search.ts:112` | `stripHtml` decoded entities *after* `replace(/<[^>]*>/g, '')`, so `&lt;script&gt;` could be reconstituted into a tag | Entities are decoded first and tags are removed by a linear `indexOf` scanner in one pass; regression test asserts an entity-encoded `<script>` cannot survive | **Fixed** |
| 8–11 | critical | `js/request-forgery` | `quick-add.ts:291`, `passthrough.ts:181` | Re-reports of #5/#6 after the sink lines moved during remediation | Same controls as #5/#6; #10/#11 closed as fixed by the re-analysis, #8/#9 dismissed | **Closed (2) / dismissed (2)** |
  | 12 | critical | `js/request-forgery` | `backend/src/routes/passthrough.ts:241` | Third re-report of the passthrough flow: the DECISION 17 hardening moved the sink from line 181 to 241 | Same controls as #6, plus the opt-in egress policy that vets every provider URL (`KEYGATE_EGRESS_POLICY`; `no-private`/`allowlist` block private and unlisted targets) and a closed redirect hop — the passthrough `fetch` sets `redirect: 'manual'`, so a provider 3xx is relayed to the caller instead of being followed (regression test: `backend/tests/security.test.ts` block F). Now also modelled on merit: `.github/codeql/extensions/keygate-javascript/` declares `resolvePassthroughTarget`'s return value a `request-forgery` barrier, so re-analyses recognise the host/protocol constraint instead of re-raising the flow | **Dismissed — accepted risk (manual) + on-merit model** |

Dismissal reason on #8/#9 (and, since 2026-12-02, #12): `won't fix`, with this comment recorded on the alert:

> By design: the upstream host is the admin-configured provider base, not untrusted input. Clients
> only choose a path inside that base; non-HTTP schemes, embedded credentials and metadata hosts are
> rejected. An allowlist would break LAN/self-hosted use. See report.md 10.3.

#12 (same flow, re-reported at `passthrough.ts:241`) was dismissed on 2026-12-02 with the same
reason and a 280-character variant of that comment, extended with: "Protocol, origin and base path
are re-checked after auth templating, and redirects are no longer followed (`redirect: 'manual'`;
`security.test.ts` block F)." The alert record reports `state: dismissed`,
`dismissed_reason: won't fix`, dismissed by the repository owner.

This is an accepted design risk, not a claim that the data flow is absent. Compensating controls,
in the order they apply:

1. **Admin-only targets.** Provider base URLs are set by authenticated admins; the client path
   cannot change host, protocol or escape the base path; upstream keys are encrypted at rest; and
   every proxied call is recorded in the request log.
2. **Egress policy on every provider fetch.** `backend/src/engine/egress.ts` inspects the final URL
   before each outbound `fetch`: the chat proxy (`engine/proxy.ts`), the failover router
   (`engine/router.ts`), `/v1/passthrough` (`routes/passthrough.ts`) and the Quick-Add scanner and
   live spec tester (`engine/quick-add.ts` — `validatedProbeUrl`). The mode comes from
   `KEYGATE_EGRESS_POLICY`:

   | Mode | Behaviour |
   | :--- | :--- |
   | `any` (default) | Any `http`/`https` host. This is the default because Ollama, LM Studio, llama.cpp and vLLM on localhost or the LAN are first-class supported providers; refusing private space by default would break the most common self-hosted deployment. Non-HTTP(S) schemes are still refused. |
   | `no-private` | Refuses loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT (`100.64/10`), link-local (`169.254/16`, `fe80::/10`), multicast, unique-local (`fc00::/7`), reserved IPv4 space (`0/8`, `192.0.0/24`, `198.18/15`, `240/4`), `localhost` and `*.localhost`, and the cloud metadata names (`metadata`, `metadata.google.internal`, `instance-data`, `instance-data.ec2.internal`). IPv4-mapped IPv6 literals are judged as the IPv4 they carry, so `::ffff:127.0.0.1` cannot sidestep the IPv4 table. |
   | `allowlist` | Only hosts named in `KEYGATE_EGRESS_ALLOWLIST` may be reached — entries are `host`, `host:port` or `*.suffix` (subdomains of the suffix, not the suffix itself), and an entry with no port matches the scheme's implicit 80/443. |

   An unrecognised value, or `allowlist` with an empty list, **fails at boot** rather than silently
   narrowing or widening egress. `/v1/passthrough` answers a refused target with `403` and code
   `egress_blocked`; the other call sites surface the refusal inside their existing network-error
   handling. Regression tests in `backend/tests/egress.test.ts` cover the address tables, the
   metadata names, IPv4-mapped forms, allowlist port/wildcard matching and redirect-hop validation.

   This is a policy check, **not a resolver**: it judges the literal host in the URL, so a name that
   resolves to a private address is not caught, and DNS rebinding is out of scope by design. An
   operator who needs the target set closed against rebinding pairs `allowlist` with a resolving
   egress firewall.
3. **Closed redirects where the client influences the target.** The passthrough `fetch` sets
   `redirect: 'manual'`, so a provider 3xx is relayed to the caller instead of being followed, and
   the Quick-Add probe and live spec tester do not follow redirects either. The chat proxy and
   failover router still follow provider redirects (file content and image endpoints need it), but
   `fetchWithEgress` follows them manually under `no-private`/`allowlist` and applies the same policy
   to every `Location` before contacting it, so a 3xx cannot reach a private or metadata host.

If KeyGate is ever exposed to untrusted admin accounts, `KEYGATE_EGRESS_POLICY=no-private` (or
`allowlist`, for a fixed provider set) is the setting to use; it already exists, so this no longer
requires a code change.

The table records each alert's status at audit time. The API now reports #5 and #6 as `fixed` —
re-analyses after the remediation stopped flagging those flows — while #8, #9 and #12 remain
`dismissed` with reason `won't fix`; no alert is open.

Verification: `npm run typecheck`, `npm run lint` and `npm test` (141 tests) pass in `backend/`.
The alerts endpoint reported **0 open** as of `358b798` (that was before #12); as of 2026-12-02 it
reports **12 records, 0 open** — 9 fixed, 3 dismissed as accepted risk (#8, #9, #12). `v0.1.4` was
published by the auto-release
workflow from the same commit. The workflow also runs weekly so a new query pack reports without a
code change.

---

## 11. Sign-off

The codebase shows a developer who understands the domain: the trust boundaries are named, the
crypto is correct, the failover logic is thoughtful, and the docs are better than most commercial
projects. The gap is that controls are applied **where they were written**, not **at every ingress** —
`/v1/passthrough` is the clearest example, and it is the one an attacker will find first.

Fix H-1 through H-4 and M-1/M-2, and this becomes a gateway I would happily expose to the internet.
Ship it as-is to a shared network and the first person to read the README will own it.

---

## 12. Re-audit — 1–2 December 2026

**Commit audited:** `9a0918c` (`feat(frontend): replace top nav with grouped sidebar shell`), plus the
working-tree changes listed in §12.2. **Previous audit:** `0b9efbe`, 29 `main` commits earlier.
**Method:** the same three-way cross-check as §3 — read the code, grep for the missing control, and
exercise the suite — applied to everything that changed since the previous audit. Each §5A row was
re-checked against the **current source**, not against the commit that claimed the fix. That is how
R-1 was found.

### 12.1 Result

| Area | At `0b9efbe` | At `9a0918c` (after this re-audit) |
|---|---|---|
| Backend tests | 82 | **234 passed** (24 files), coverage 64.07 / 54.58 / 74.29 / 66.39 |
| Frontend tests | 0 | **123 passed** (19 files), coverage 72.06 / 63.98 / 60.35 / 74.82 |
| `npm audit` (both workspaces) | 8 advisories, incl. critical | **0 vulnerabilities** |
| Dependabot open (GitHub) | 29 open | **3 open → all patched in this change** (#31, #32, #33) |
| Code scanning open | 404 (never ran) | **0 open** (CodeQL on every push + weekly) |
| Secret scanning open | 0 | **0** |
| Committed build artifacts | none | **5 committed `.pyc` files → untracked in this change** |
| Local tooling | XERJ index node + 2 GB of index data | **removed** (binary, data, state, `PATH` entry) |

### 12.2 Findings and remediation

#### R-1 — HIGH — M-3 was reported fixed, but passthrough still forwarded every client header

The previous report marked M-3 fixed with an allowlist that did not exist. The code stripped only
`host`, `authorization`, `content-length` and hop-by-hop headers, so `Cookie`, `Forwarded`,
`X-Forwarded-For`, `X-Real-IP`, `Proxy-Authorization`, `CF-Connecting-IP` and any client-chosen
header crossed the proxy into `api.openai.com`/`api.anthropic.com`/etc.; upstream `Set-Cookie` was
relayed back to the gateway origin.

**Impact.** Session cookies for the gateway origin leak to third parties, internal topology is
disclosed, and an upstream can set cookies on the console's origin. Directly exploitable by any
holder of a gateway key, and by an operator clicking a link that hits passthrough.

**Fix.** `backend/src/routes/passthrough.ts:21-56` now allowlists both directions:
`FORWARDED_REQUEST_HEADERS` (`accept*`, `content-type`, `idempotency-key`, `user-agent`, conditional
reads, `openai-*`/`anthropic-*` version headers) and `FORWARDED_RESPONSE_HEADERS` (JSON/stream
framing, caching/range, `retry-after`, `x-request-id`, `x-ratelimit-*`, vendor prefixes). Everything
else is dropped before `applyAuth` adds the provider credential server-side.

**Regression tests.** `backend/tests/security.test.ts:454` sends cookies/proxy headers and asserts the
mock upstream never sees them while `openai-beta`/`accept` still arrive, and asserts `Set-Cookie` and
an unlisted upstream header never reach the client.

#### R-2 — MEDIUM — Open Dependabot alerts #31, #32 and #33 (`minimatch`, `glob`)

Three alerts were open on the default branch at re-audit time, all reachable through
`@fastify/static` → `glob` → `minimatch`:

| Alert | Package | Severity | Vulnerable range | Patched in this change |
| :--- | :--- | :--- | :--- | :--- |
| #31 | `minimatch` | medium | `>= 11.0.3 <= 11.0.7` (global pattern cache → memory exhaustion) | `11.0.10` |
| #32 | `glob` | medium | `>= 13.0.5 <= 14.0.5` (`ignore` patterns lack the `braceExpandMax` limit) | `14.0.7` |
| #33 | `minimatch` | high | `>= 11.0.0 <= 11.0.6` (quadratic compile time on long wildcard patterns) | `11.0.10` |

`overrides.minimatch` is now `^11.0.10` and `overrides.glob` `^14.0.7`; the lockfile resolves
`minimatch@11.0.10` and `glob@14.0.7`, outside all three ranges, and both workspaces report
**0 vulnerabilities**. GitHub re-evaluates the alerts on its next dependency-graph scan.

#### R-3 — MEDIUM — `?demo` turned the production console into the mock console

`frontend/src/demo/mode.ts` enabled demo mode for **any** build when the URL contained `?demo`. On a
real deployment that replaced every `/api` and `/v1` call with the seeded mock and overwrote the tab's
admin token with `keygate-demo`, so a crafted link could show an operator fabricated keys, budgets and
logs (and break that tab's session). Fix: `?demo` is now honoured only when `import.meta.env.DEV`;
the Pages demo keeps working through its build-time `VITE_DEMO=1`. Documented in `README.md`,
`README.tr.md` and `memory-bank/runbook.md`.

#### R-4 — LOW — Python bytecode committed to the repository

`homeassistant/custom_components/keygate/__pycache__/*.pyc` (5 files, ~109 kB) were committed with the
HA integration and are regenerated on every run, producing noisy diffs and leaking local Python
paths. Fix: removed from the index, deleted on disk, and `__pycache__/` + `*.pyc` added to
`.gitignore`.

#### R-5 — LOW — Documentation drift after M-2

`DECISIONS.md:85` still claimed the admin token lives in `localStorage`; the code uses
`sessionStorage` (`frontend/src/api.ts`). Corrected, together with the stale test counts in
`BLOCKERS.md` (138/17 → 196/79).

### 12.3 XERJ removal

XERJ was local advisory tooling, never a runtime dependency. Removed completely: the two
documentation sections (`memory-bank/tools.md`, `memory-bank/runbook.md`), the binary
(`%LOCALAPPDATA%\Programs\xerj`), index data (`%USERPROFILE%\xerj-data`), state
(`%LOCALAPPDATA%\xerj-state`), and the user `PATH` entry — ~2.0 GB freed. No repository file named
XERJ existed, and a case-insensitive search over tracked and untracked sources now returns nothing.
The reference-repository workflow it supported is unchanged; the repositories are still listed in
`memory-bank/tools.md` for direct reading.

### 12.4 Verification run (this working tree)

| Check | Command | Result |
|---|---|---|
| Backend types | `backend/npm run typecheck` | pass (`tsc --noEmit` + test project) |
| Backend lint | `backend/npm run lint` | pass (`oxlint src tests`) |
| Backend tests | `backend/npm run test:coverage` | **234 passed**, 24 files, 64.07 / 54.58 / 74.29 / 66.39 |
| Backend build | `backend/npm run build` | pass |
| Backend audit | `backend/npm audit --audit-level=high` | **0 vulnerabilities** |
| Frontend lint | `frontend/npm run lint` | pass |
| Frontend build | `frontend/npm run build` | pass, `index-DmyVAUCT.js` 437.74 kB (116.01 kB gzip), CSS 53.45 kB (9.41 kB gzip) |
| Frontend tests | `frontend/npm run test:coverage` | **123 passed**, 19 files, 72.06 / 63.98 / 60.35 / 74.82 |
| Home Assistant | `python -m compileall homeassistant/custom_components/keygate` | pass |
| XERJ residue | `Get-Command xerj`, disk, `PATH`, registry, repo grep | none |

### 12.5 Standing risks (unchanged, accepted)

- **SSRF sinks** (`quick-add` probe, passthrough): admin-configured provider base URLs only; CodeQL
  #8/#9/#12 dismissed with the recorded rationale in §10.3. The merged egress policy
  (`KEYGATE_EGRESS_POLICY`, §10.3) is the standing control: `any` by default so localhost/LAN
  providers keep working, `no-private` to block loopback/RFC 1918/CGNAT/link-local/ULA/metadata
  literals, `allowlist` to permit only named hosts. It is a literal-target check, not a resolver, so
  it does not stop DNS rebinding on its own; redirects are not followed by the passthrough, the
  quick-add probe or the provider test runner, and the chat proxy/router validate every redirect hop
  against the policy.
- **Frontend coverage** is now 72.06 % statements (up from 11.51 %); the ratchet prevents regression,
  but the larger admin/gateway tabs remain only partly covered.
- **CSP** allows `style-src 'unsafe-inline'` for the Tailwind/React inline styles; script and connect
  sources remain `'self'`.
- **Home Assistant** integration is reviewed statically and compiled; it is not exercised inside a
  live HA instance by this re-audit (the earlier hardware run covered the flow).

---

## 13. Delta re-audit — 3 December 2026 (`main@d702b25`)

**Scope:** the 35 commits merged after `bc8e176` (PRs #23–#69), open issues #60–#66, the current
working tree, and the GitHub security/CI state. Each earlier finding was re-checked against the
current source, not against the commit that claimed the fix. §13.1–§13.6 record the read-only
re-audit; §13.7 records the follow-up fix pass that closed D-1–D-11.

### 13.1 Current state

| Check | Result |
|---|---|
| HEAD / remote | `d702b25` (`test(backup): strengthen GFS and lastBackupSize assertions (#69)`) |
| Working tree | clean before this pass; documentation corrections plus the D-1–D-11 fixes are staged for the follow-up commit (§13.7) |
| CI / CodeQL / Release | **success** on `d702b25` |
| Open PRs | **0** |
| Open alerts | Dependabot **0**, code scanning **0**, secret scanning **0** |
| Open issues | #60–#66 (backup/ops enhancements; no open security issue) |
| Backend | typecheck/lint/build pass; **249 tests**; coverage 65.81 / 55.42 / 76.48 / 67.89; `npm audit` 0 |
| Frontend | lint/build pass; **123 tests**; coverage 72.06 / 63.98 / 60.35 / 74.82; `npm audit` 0 |
| Home Assistant | `python -m compileall homeassistant/custom_components/keygate` pass |
| XERJ | absent from host, user `PATH`, tracked files and untracked files; only historical notes in §12.3 |
| `.tmp_hapkg/` | **not present** at the current checkout; this pass neither created nor removed it |

### 13.2 New findings

| ID | Severity | Status | Finding |
|---|---|---|---|
| D-1 | **High** | **Fixed** | Default egress policy bypasses the manual redirect loop, so provider auth headers/body can leak cross-origin |
| D-2 | **High** | **Fixed** | Scheduled GFS prune can delete the configured daily backup set; `0` monthly/yearly can delete every backup |
| D-3 | **High** | **Fixed** | Backup freshness/health/metrics scan the wrong directory and hard-code the `keygate` basename |
| D-4 | **High** | **Fixed** | Docker pre-migration backup reads the wrong env var and ignores failures; documented hot backup is refused |
| D-5 | **High** | **Fixed** | Backup signatures exist but are never enforced on restore |
| D-6 | **Medium** | **Fixed** | Default restore copies in place and is not atomic |
| D-7 | **Medium** | **Fixed** | `--progress` backups print "verified" but skip verification and directory/overwrite guards |
| D-8 | **Medium** | **Fixed** | Decrypt/decompress leaves plaintext files and mishandles the `.br.enc` round-trip |
| D-9 | **Medium** | **Fixed** | "Anonymized" export leaves chat history and provider specs intact |
| D-10 | **Medium** | **Fixed** | Any admin token can take the `owner` actor name, rotate/revoke it, and poison the audit trail |
| D-11 | **Low** | **Fixed** | Enabling token lifecycle silently expires the bootstrap env admin token after 30 days |
| D-12 | **Low** | **Fixed** | Stale verification counts in `SECURITY.md`, `BLOCKERS.md` and §12 |

#### D-1 — HIGH — default egress policy skips redirect hardening

`fetchWithEgress` returns native `fetch` immediately when the policy is `any`
(`backend/src/engine/egress.ts:224-226`). The manual loop that sets `redirect: 'manual'`, validates
each hop and calls `stripHeadersForCrossOrigin` only runs for `no-private`/`allowlist`
(`egress.ts:228-283`). The default is `any` (`config.ts:207`), and `proxy.ts:867-872` and
`router.ts:248` rely on this helper. `SECURITY.md:118-124` therefore describes protection that is
inactive by default.

Native fetch strips `Authorization`/`Cookie` on a cross-origin hop, but not provider-specific headers.
The presets use `x-api-key`, `api-key` and `x-goog-api-key` (`engine/quick-add.ts:159`,
`engine/curl-parser.ts:79-110`), and a `307`/`308` preserves the body (including `auth.type: body`
keys and prompts). A provider, open redirect, or compromised CDN can therefore receive the
operator's credential. The redirect test forces `KEYGATE_EGRESS_POLICY=no-private`
(`backend/tests/egress-chat-redirect.test.ts:10`), so CI never covers the default.

**Remediation:** run the manual loop for every policy, keeping `enforceEgress` a no-op for `any`;
always set `redirect: 'manual'`, strip to the cross-origin safe set on an origin change, and refuse a
preserved cross-origin body. Add a default-policy redirect test. Until fixed, scope the
`SECURITY.md` claim to `no-private`/`allowlist`.

#### D-2 — HIGH — scheduled GFS prune can destroy the daily set

The scheduler calls `pruneBackups(...)` and then
`pruneByRetention(dir, 'keygate', 0, 0, keepMonthly, keepYearly)` (`db/backup.ts:592-595`).
`index.ts:17` passes only `CONFIG.backup.gfs.monthly` and `.yearly`; the configured daily/weekly
tiers (`config.ts:271-275`) never reach the scheduler. `pruneByRetention` deletes every file not
claimed by a nonzero tier (`backup.ts:441-449`), so the daily window is discarded after each run;
with monthly/yearly set to `0` — documented as disabling a tier (`.env.example:69-73`) — every
backup can be deleted immediately after creation.

**Remediation:** pass all four tiers, distinguish "tier disabled" from "delete everything", and add a
scheduler test covering normal daily retention and `monthly=yearly=0`.

#### D-3 — HIGH — backup discovery looks in the wrong directory

`lastBackupInfo` scans only the directory it is given for `keygate.backup-*.sqlite`
(`db/backup.ts:505-513`). The migration gate, `/healthz` and metrics pass
`path.dirname(CONFIG.dbPath)` (`db/index.ts:58`, `routes/health.ts:25`, `routes/metrics.ts:71`), but
backups are written to `<db dir>/backups` (`backup.ts:592`, `backup-cli.ts:94`). The basename is also
hard-coded to `keygate` in the listing/prune helpers (`backup.ts:387,427`), so a custom
`KEYGATE_DB_PATH` name is not found either.

**Impact:** `KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE=true` always refuses to migrate; health and
metrics always report "no backup". **Remediation:** one `backupDirFor(dbPath)`/`baseNameFor(dbPath)`
helper used by the scheduler, CLI, health, metrics and migration gate; test a non-default DB path.

#### D-4 — HIGH — Docker pre-migration backup is miswired and failure-tolerant

`docker-entrypoint.sh:2-3` checks `KEYGATE_BACKUP_BEFORE_MIGRATE`, while configuration, Compose and
README use `KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE` (`config.ts:267`, `docker-compose.yml:47`,
`README.md:301`). The entrypoint backup therefore never runs under the documented flag. When it does
run, line 18 ends with `|| true`, so a failed backup, stale lock or unwritable destination does not
stop startup. The CLI also refuses any backup while the service lock exists (`backup-cli.ts:87`),
contradicting the documented "Backup can run while the container is up" command
(`README.md:207-208`).

**Remediation:** use one flag name, fail startup when the requested backup fails, and either support
hot CLI backups or change the documentation and command.

#### D-5 — HIGH — backup signatures are not enforced on restore

`signBackup`/`verifyBackupSignature` exist (`db/backup.ts:649-663`) and `verify-sig` is a separate
CLI command (`backup-cli.ts:243-250`), but the restore paths never check a `.sig`
(`backup-cli.ts:155-169`, `backup.ts:120-140,258-292`). `assertValidBackup` checks SQLite integrity
and five table names only (`backup.ts:83-91`). An attacker with write access to the backup location
can therefore replace a signed backup with a well-formed edited database and have it restored.
`verifyBackupSignature` also throws from `timingSafeEqual` on a malformed or length-mismatched
signature (`backup.ts:662`) instead of returning `false`.

**Remediation:** when a signing key or `.sig` is configured, verify before creating the safety
snapshot or copying, fail closed on missing/malformed signatures, and test the restore path.

#### D-6 — MEDIUM — default restore is not atomic

`restoreDatabase` creates a safety snapshot, then `fs.copyFileSync(source, targetPath)` in place
(`db/backup.ts:134`); there is no automatic rollback. A crash, disk-full condition or interruption
can leave the live database truncated or corrupt. Only `--blue-green` copies to a temp file and
swaps (`backup.ts:258-292`).

**Remediation:** make temp-copy + verify + fsync + rename the default, and restore the safety
snapshot automatically on failure.

#### D-7 — MEDIUM — `--progress` backups are reported as verified

`backup-cli.ts:96-101` routes `--progress` to `backupDatabaseWithProgress`, which never creates the
output directory, never rejects an existing file, and never calls `assertValidBackup`
(`db/backup.ts:367-385`). The CLI still prints "Backup written and verified" and journals/uploads the
file (`backup-cli.ts:120-121`). A partial or corrupt progress backup can therefore be recorded as a
success.

**Remediation:** give the progress path the same directory, overwrite and verification invariants as
`backupDatabase`, and test a bad destination.

#### D-8 — MEDIUM — decrypt/decompress leaves plaintext and breaks `.br.enc`

`materialize` writes decrypted output to `${file}.dec` and never deletes it
(`backup-cli.ts:64-80`); decrypt/decompress use `fs.writeFileSync` with default permissions
(`db/backup.ts:337,352`). Blue-green uses predictable `${target}.restored-${Date.now()}` names
(`backup.ts:260,274`). After decrypting `backup.br.enc`, the intermediate ends in `.dec`, so the
suffix no longer matches `.br` and decompression takes the wrong path. The combined
`--brotli --encrypt` restore is therefore unreliable, and decrypted full databases (upstream keys,
chat history, request snippets) can remain readable on a multi-user host.

**Remediation:** use `mkdtemp`/`0600`, track compression layers instead of relying on the final
suffix, clean intermediates in `finally`, use unpredictable temp names, and add a `.br.enc`
round-trip test.

#### D-9 — MEDIUM — "anonymized" export scope is too narrow

`anonymizeBackup` redacts `api_keys` and deletes `request_logs` and `admin_audit` only
(`db/backup.ts:483-490`). `chat_history.content` (`db/schema.ts:173-186`) and
`providers.spec_yaml` remain, so a support/debug export can still contain user prompts/completions
and provider configuration. **Remediation:** expand the redaction/deletion set or rename and document
the exact scope; add a fixture asserting sensitive tables are scrubbed.

#### D-10 — MEDIUM — any admin token can seize the `owner` identity

`createAdminToken` takes the actor name from the request body (`routes/admin-tokens.ts:38-71`);
`rotateAdminToken`/`revokeAdminToken` accept an arbitrary id with no self/owner check
(`admin-tokens.ts:73-107,160-169`), and `auth.ts:267` copies the row's actor into the request. A
leaked lower-trust admin token (for example `ci`) can revoke or rotate the env-seeded `owner` token,
obtain the replacement credential, and write audit records as `owner`. No privilege boundary is
crossed today because all admin tokens are root-equivalent, but audit non-repudiation is lost and the
operator can be locked out. **Remediation:** reject actor names that collide with env identities,
require self-rotation by default, make cross-actor rotate/revoke a distinct audited action, and store
the acting token id in `admin_audit`.

#### D-11 — LOW — token lifecycle expires the bootstrap env token

Env admin identities are seeded with `expires_at = now + defaultTtlDays` (`auth.ts:236-250`); the
default is 30 days (`config.ts:261`) and the same hash is never re-seeded (`db/index.ts:474-490`).
Env authentication is bypassed when the feature is enabled (`auth.ts:304-306`), so 30 days after
enabling it the configured bootstrap credential stops working and a restart does not extend it. This
is documented and intentional, but is a lockout sharp edge. **Remediation:** seed env identities with
no expiry and apply TTL only to minted tokens; warn in the token list/startup.

#### D-12 — LOW — stale verification counts (fixed)

`SECURITY.md:314` claimed 225/225, `BLOCKERS.md:12` claimed 225 backend tests, and the §12 tables
carried the older 225/64.13 coverage plus the previous bundle hash and an 11.51 % frontend-coverage
claim. Updated to the current **234 backend / 123 frontend**, current coverage/build values and the
correct 72.06 % frontend statement.

### 13.3 Earlier fixes re-checked

- **R-1 passthrough header allowlists** are still present and used
  (`backend/src/routes/passthrough.ts:28-79,178,242,306`).
- **R-2 dependency overrides** are still present (`backend/package.json:44-50`); both workspaces
  audit clean and all three Dependabot alerts are now closed.
- **R-3 `?demo`** is still dev-only (`frontend/src/demo/mode.ts:1-8`); production ignores it.
- **R-4 Python bytecode** is absent from the index and ignored (`.gitignore:32-34`).
- **R-5 documentation drift** is corrected; `sessionStorage` and current test counts are documented.
- **XERJ** remains absent from the host, `PATH`, tracked and untracked repository files.

### 13.4 Done well

The backup subsystem uses `VACUUM INTO` snapshots, integrity/table verification, a safety snapshot,
AES-256-GCM with scrypt and authenticated decryption, wrong-passphrase tests, WAL cleanup after
restore, additive migrations with legacy-schema tests, and a non-root Docker runtime. The
`execFileSync` argv change closes the previous upload-command injection, and the lock-file +
`busy_timeout` probe is documented as advisory rather than pretending to be a mutex. The non-default
egress policies are genuinely hop-by-hop with a strict cross-origin allowlist and body refusal. The
admin guard normalizer covers encoded and absolute-form targets, passthrough remains a well-built
trust boundary, and token lifecycle stores hashes only. Frontend coverage rose from 11.51 % to
72.06 % statements, with the auth gate, polling loop, API paths and admin screens now exercised.

### 13.5 Assumptions and limitations

- Runtime code was reviewed statically plus targeted probes; there was no live cloud-provider,
  Docker-startup or Home Assistant instance test in this pass.
- The backup findings require local/CLI or backup-storage write access. No network-reachable path
  traversal or command injection was found; paths are operator/environment controlled.
- D-1 applies to the default `any` policy. `no-private`/`allowlist` do run the hardened loop, so
  deployments already using them are not affected by the bypass (but should still add the default
  regression test).
- Severity reflects default configuration and realistic operator impact. D-5 additionally requires
  write access to the backup location.
- Alert and CI state was read at `d702b25`; GitHub's advisory re-match is asynchronous.
- `.tmp_hapkg/` was listed as an untracked scratch directory in the earlier session but is not
  present now. It was not created, read or deleted by this pass; its absence is recorded rather than
  repaired.

### 13.6 Recommended order

1. D-1 (credential leak on redirect) — smallest change, highest external impact.
2. D-2/D-3/D-4 (backup retention, discovery, Docker safety gate) — these can silently destroy or
   falsely report the recovery path.
3. D-5/D-6/D-7 (restore authenticity and atomicity, progress verification).
4. D-8/D-9 (plaintext residue and export scope).
5. D-10/D-11 (audit identity and bootstrap-token lifecycle).
6. D-12 is already fixed.

### 13.7 Follow-up fix pass — 4 December 2026

Every finding above was fixed on top of `d702b25` and covered by regression tests. The full backend
suite is **249 tests / 24 files** (up from 234), coverage **65.81 / 55.42 / 76.48 / 67.89**;
frontend remains **123 tests / 19 files**, and lint, typecheck, build and `npm audit` are clean in
both workspaces.

| ID | Fix | Regression coverage |
|---|---|---|
| D-1 | `fetchWithEgress` now drives the manual redirect loop for **every** policy, sets `redirect: 'manual'`, strips to the cross-origin allowlist and refuses a preserved cross-origin body; `enforceEgress` stays a no-op for `any` (`engine/egress.ts`). | `tests/egress.test.ts` covers default-policy redirects, cross-origin credential/body stripping and hop limits. |
| D-2 | `pruneByRetention` treats an all-zero configuration as "no tier enabled" and returns without deleting; the scheduler receives all four GFS tiers (`daily, weekly, monthly, yearly`). | All-zero GFS keeps every file; a scheduler run with monthly/yearly off keeps its new backup and verifies it. |
| D-3 | New `defaultBackupDir()` / `backupBaseName()` derive `<db dir>/backups` and the DB basename; the scheduler, CLI `list`/`prune`/`backup`, health, metrics and the migration gate all use them. | A non-default DB name resolves to the correct directory and basename; the old directory lookup returns none. |
| D-4 | `docker-entrypoint.sh` uses `KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE`, runs under `set -eu`, derives `--out` from `KEYGATE_DB_PATH` and aborts startup on failure; the CLI allows online backups and only restore/rollback refuse a running service. README concurrency text updated. | Static assertions on the entrypoint flag, fail-closed behavior and `set -eu`. |
| D-5 | `verifyBackupSignature` validates the `.sig` shape before `timingSafeEqual`; `assertBackupSignature` fails closed when `KEYGATE_BACKUP_SIGNING_KEY` is set; `verify` and `restore` (including `--dry-run`) check the signature of the archive **before** unpacking. Without a key the previous behavior is unchanged. | Malformed/missing signatures return `false` / throw; a valid signature passes and tampering fails; the no-key path stays opt-out. |
| D-6 | `restoreDatabase` stages a copy, fsyncs, re-verifies and swaps with a two-step rename plus rollback; `blueGreenRestore` shares `installVerifiedDatabase`. A failed source never touches the live file. | Restore leaves no `.restore-*` temp file; an unusable source leaves the target byte-identical. |
| D-7 | `backupDatabaseWithProgress` creates the directory, refuses to overwrite and calls `assertValidBackup`; the CLI awaits it and no longer claims the packaged archive was verified. | Nested destination verifies; a second run throws `Refusing to overwrite`. |
| D-8 | `materializeBackup` writes intermediates into a private `mkdtemp` directory, removes it on exit, creates `0600` files and selects brotli/gzip from the archive name before the `.enc` layer is removed. Blue-green/temp names are randomized. | A `.br.enc` archive round-trips through decrypt + decompress and verifies, with `0600` on POSIX. |
| D-9 | `anonymizeBackup` deletes `chat_history`, `request_logs`, `admin_audit`, `admin_tokens` and `admin_identity_seeds`, and replaces `providers.description`/`spec_yaml` with a redacted spec so upstream URLs and static headers cannot leak. | Fixture asserts chat/audit rows are gone, the spec contains `redacted.invalid` and neither the private host nor the header secret survives. |
| D-10 | Creating a second live token for an existing actor returns `409`; rotation defaults to self-only (`/api/admin-tokens/self/rotate`) and cross-actor rotation requires `KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN=true` and is logged with both token ids; `admin_audit` gains `admin_token_id` (schema v2, additive migration) and records the authenticating credential. | Duplicate actor returns `409`; cross-actor rotation returns `403`; self-rotation succeeds and the audit row carries `admin_token_id`. |
| D-11 | Env-provisioned identities are seeded without expiry (recovery credentials); the TTL applies only to minted/rotated tokens. Startup also clears a TTL previously written for a still-matching env token. | Seeded owner has `expires_at = null`; a legacy row with a TTL is repaired on first authentication. |

**Residual limitations:** the signature gate is opt-in via `KEYGATE_BACKUP_SIGNING_KEY` (deployments
without a key keep metadata-only verification). Anonymized exports keep operational metadata such as
model aliases and pricing. Admin tokens are still root-equivalent; D-10 restores attribution, not
role separation. No live Docker-startup, cloud-provider redirect or Home Assistant instance test was
run in this pass.

### 13.8 Follow-up audit — 4 December 2026

A further read-only audit of `main@ea77993` and the GitHub project found two issues; both are fixed
and covered by regression tests. Backend suite is now **250 tests / 24 files**.

| ID | Severity | Finding | Fix |
|---|---|---|---|
| A-1 | Low | `/healthz` is unauthenticated and returned the absolute `lastBackupPath`, exposing the host's filesystem layout — inconsistent with the same route's own comment about not leaking paths. | `lastBackupPath` now returns the file name only (`path.basename`); README documents this. |
| A-2 | Medium | The GFS weekly key in `pruneByRetention` was computed from `getUTCDate()`, so it changed every day and `keepWeekly` behaved like `keepNDays`; older weekly backups could be deleted. | New exported `isoWeekKey()` (ISO-8601, Monday-based, Thursday week-year) is used for the weekly slot. Unit test asserts Fri/Sat/Sun share a key, Monday starts the next, and 2025-12-29 is `2026-W01`. |

**GitHub state:** `main@ea77993`, 0 open PRs, 0 Dependabot/code-scanning/secret-scanning alerts,
CI/CodeQL/Release green, required checks strict. Open issues #60–#66 are backup/ops enhancements.
**Governance:** `Playwright (image)` and `Docker Compose smoke` are now among the **eight** required
status checks on `main` (alongside `Backend (22)`, `Backend (26)`, `Frontend (22)`, `Frontend (26)`,
`Docker image` and `Analyze JavaScript/TypeScript`), so a failing e2e or compose run blocks a merge.
The earlier note describing them as advisory is superseded.
