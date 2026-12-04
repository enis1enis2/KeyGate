<div align="center">

<img src=".github/social-preview.jpg" alt="KeyGate — self-hosted AI API gateway" width="100%">

<h1>KeyGate</h1>

<p><strong>One OpenAI-compatible API in front of every provider key you own.</strong></p>

<p>Pool provider keys, route around failures, meter usage and enforce budgets — self-hosted as a single Node.js service with SQLite.</p>

<p>Proudly Made in Türkiye</p>

<p>
  <a href="https://github.com/KeyGateOrg/KeyGate/actions/workflows/ci.yml"><img src="https://github.com/KeyGateOrg/KeyGate/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/KeyGateOrg/KeyGate/releases/latest"><img src="https://img.shields.io/github/v/release/KeyGateOrg/KeyGate" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/KeyGateOrg/KeyGate" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white" alt="Node.js 22 or newer">
  <a href="Dockerfile"><img src="https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white" alt="Docker ready"></a>
</p>

<p>
  <a href="https://keygateorg.github.io/KeyGate/">Live demo</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#api-reference">API</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#development">Development</a> ·
  <a href="README.tr.md">Türkçe</a>
</p>

</div>

## Overview

Every AI provider gives you another key, another quota, and another way to fail. KeyGate puts a
single OpenAI-compatible endpoint in front of all of them. Provider keys become **pools**, pools
become **model names your clients already send**, and unhealthy keys are routed around
automatically.

It is one Fastify service with an embedded SQLite database — no Redis, no Postgres, no sidecar,
no external queue. Point the official OpenAI SDK, LangChain, Open WebUI, LlamaIndex, n8n or any
custom agent at the gateway's base URL and it works unchanged.

## Features

| Capability | What it does |
| :--- | :--- |
| **One API, every surface** | `/v1/chat/completions`, `/v1/responses`, `/v1/completions`, `/v1/embeddings`, `/v1/moderations`, `/v1/images/*`, `/v1/audio/*`, `/v1/files`, `/v1/batches`, `/v1/models` and a generic `/v1/passthrough/{provider}/*` route share one pipeline. |
| **Pools and routing** | A pool is the model name clients send. Give it a target chain and a strategy: `weighted-by-health`, `round-robin` or `priority`. |
| **Health-aware failover** | A rolling window per upstream key tracks p50/p95 latency and success rate. Failing keys get exponential backoff, upstream `Retry-After` is honoured, and auth/quota failures trigger long cooldowns. |
| **Metering and budgets** | Per-million-token pricing turns usage into cost. Daily caps apply per pool and per gateway key, and over-budget keys are dropped from routing before an upstream call is made. |
| **Declarative providers** | Providers are YAML/JSON data — endpoints, auth headers, JSONata/Handlebars mappings, streaming chunk translation and error classification — not bespoke code. |
| **Secrets at rest** | Upstream keys are encrypted with AES-256-GCM under a master key from the environment. Raw keys are never logged or returned in full. |
| **Management console** | A React UI with a fixed left rail (Overview / Configure / Access / Observe) for providers, pools, keys, pricing, request traces and live health. Includes a cURL-to-spec wizard and a test runner that shows the mapped request and response. |
| **Observability** | Prometheus metrics at `/metrics`, filterable request traces with cost, trace IDs propagated through the pipeline, and a redacted `/healthz` probe. |
| **Hardened by default** | Admin/data-plane authentication, strict CSP and security headers, rate limiting, upload limits, traversal-safe passthrough and scoped model routing. |

## How it works

```text
OpenAI SDK · LangChain · Open WebUI · n8n · curl
                       │
                       │  POST /v1/chat/completions
                       │  Authorization: Bearer kg-live-…
                       ▼
┌────────────────────────────── KeyGate ─────────────────────────────┐
│  1. Authenticate the gateway key — pool scope, rpm/tpm, budget     │
│  2. Resolve the model name → pool → target chain                   │
│  3. Pick a healthy upstream key (weighted / round-robin / priority)│
│  4. Map the request with JSONata or Handlebars                     │
│  5. Call the upstream, stream the response back, meter usage       │
│  6. On 429/5xx: retry the next key, back off, open the circuit     │
└────────────────────────────────────────────────────────────────────┘
                       │
                       ▼
        OpenAI · Groq · Mistral · Together · DeepSeek · Anthropic · …
```

## Quick start

### Docker Compose (recommended)

```bash
git clone https://github.com/KeyGateOrg/KeyGate.git
cd KeyGate

cp .env.example .env
# Generate the two required secrets and put them in .env:
#   KEYGATE_MASTER_KEY=$(openssl rand -hex 32)
#   KEYGATE_ADMIN_TOKEN=$(openssl rand -hex 32)

docker compose up -d --build
```

Open [http://localhost:3000](http://localhost:3000), paste the admin token, then add a provider,
create a pool and issue a gateway key. The first boot prints a starter gateway token to the
container log.

| Service | URL |
| :--- | :--- |
| Management UI | `http://localhost:3000` |
| OpenAI-compatible API | `http://localhost:3000/v1` |
| Health probe | `http://localhost:3000/healthz` |
| Prometheus metrics | `http://localhost:3000/metrics` |

> [!IMPORTANT]
> The image runs as the unprivileged `node` user (uid 1000). On Linux, create the bind-mounted
> data directory with matching ownership before the first start:
> `mkdir -p data && sudo chown -R 1000:1000 data`.
>
> `KEYGATE_MASTER_KEY` and `KEYGATE_ADMIN_TOKEN` are mandatory when `NODE_ENV=production`.
> KeyGate refuses to boot with a missing, too-short or placeholder-looking secret.

Then call it like any OpenAI endpoint:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer kg-live-..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "default",
    "messages": [{ "role": "user", "content": "Hello from KeyGate" }]
  }'
```

## Configuration

The full list, with comments, is in [`.env.example`](.env.example). The settings that matter most:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `KEYGATE_MASTER_KEY` | *required in production* | AES-256-GCM key for upstream keys at rest (min 16 chars) |
| `KEYGATE_MASTER_KEY_PREVIOUS` | — | Comma-separated retired keys, accepted for decryption only during rotation |
| `KEYGATE_ADMIN_TOKEN` | *required in production* | Bearer token for `/api/*` and `/metrics` (recorded in the audit trail as `owner`) |
| `KEYGATE_ADMIN_TOKENS` | — | Optional named admin tokens (`name:token`, comma-separated) so the audit trail can name the actor |
| `KEYGATE_TOKEN_LIFECYCLE_ENABLED` | `false` | Opt-in admin/gateway token rotation, expiry and revocation; admin identities become database-backed |
| `KEYGATE_TOKEN_TTL_DAYS` | `30` | Default lifetime for newly issued or rotated tokens when the lifecycle feature is enabled (`0` = no default expiry); env identities never expire |
| `KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN` | `false` | Break-glass: allow rotating/revoking another actor's admin token (logged with both token ids) |
| `KEYGATE_REQUIRE_AUTH` | `true` | Gateway bearer checks on `/v1/*` (cannot be disabled in production) |
| `KEYGATE_DB_PATH` | `./data/keygate.sqlite` | SQLite database location |
| `TRUST_PROXY` | `false` | `true` or comma-separated proxy addresses/CIDRs, for correct client IPs behind a proxy |
| `CORS_ORIGINS` | *(empty)* | Comma-separated allowed origins; empty means same-origin only |
| `RATE_LIMIT_MAX` | `300` | Global requests per window |
| `RATE_LIMIT_V1_MAX` | `120` | Tighter per-window cap for `/v1/*` |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window length |
| `HISTORY_ENABLED` | `true` | Store per-pool prompt/completion history; set `false` on shared deployments |
| `METRICS_RETENTION_DAYS` | `30` | Request-log and metric retention |
| `MAX_UPLOAD_BYTES` | `67108864` | Maximum multipart upload size (64 MiB) |
| `DEFAULT_TIMEOUT_MS` | `30000` | Default per-request upstream timeout (pools may override) |

### Rotating the master key

Rotation is a two-key operation, so the gateway stays online:

1. Generate a replacement with `openssl rand -hex 32`.
2. Set `KEYGATE_MASTER_KEY` to the new value and `KEYGATE_MASTER_KEY_PREVIOUS` to the old one,
   then restart. Both keys are tried for decryption.
3. Re-encrypt every row: `cd backend && npm run reencrypt`, or
   `docker compose exec keygate node dist/reencrypt.js`.
4. Remove `KEYGATE_MASTER_KEY_PREVIOUS` and restart.

The script is idempotent, skips rows already on the current key, and reports any row it cannot
decrypt without printing secrets.

### Token lifecycle (opt-in)

Set `KEYGATE_TOKEN_LIFECYCLE_ENABLED=true` to bound the lifetime of leaked tokens. It is off by
default, so existing deployments keep their current env-only admin token and no new endpoints
answer.

- Admin env identities are copied into SQLite on first use and can be listed, rotated, expired and
  revoked through `/api/admin-tokens`. Rotation returns a new `kg-admin_…` token once and stops the
  old token immediately. Env identities are recovery credentials, so they never expire; the TTL
  applies to minted and rotated tokens.
- Rotation is self-only by default. Set `KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN=true` for break-glass
  cross-actor rotation; the audit trail records the authenticating admin token id either way.
- Gateway keys gain `POST /api/gateway-keys/:id/rotate` and `POST /api/gateway-keys/:id/expiry`.
  New keys and rotations default to `KEYGATE_TOKEN_TTL_DAYS`; `expires_in_days: 0` means never.
- When the flag is off, admin auth remains env-only and the lifecycle endpoints answer `403`.

- The console flags credentials that expire within 7 days, supports rotating several gateway keys
  in one verified batch, and lets the session rotate its own admin token without a restart.
- If the only admin token has expired, recover by setting a new `KEYGATE_ADMIN_TOKEN` and restarting
  (the new hash is seeded automatically), or disable the lifecycle flag to return to env-only auth.

See [`docs/token-lifecycle.md`](docs/token-lifecycle.md) for the enablement checklist, bulk rotation,
recovery scenarios and rollback caveats (including that env tokens regain validity when the feature
is disabled).

## Backup and restore

KeyGate stores everything in one SQLite file (`KEYGATE_DB_PATH`, `./data/keygate.sqlite` by
default, `/app/data/keygate.sqlite` in Compose). Backups use SQLite's `VACUUM INTO`, so they are
consistent while the gateway keeps running; do not copy the `.sqlite`, `-wal` and `-shm` files by
hand.

```bash
# Write data/backups/keygate.backup-<timestamp>.sqlite and verify it.
cd backend && npm run backup

# Verify any snapshot: PRAGMA integrity_check plus the required tables.
npm run backup:verify -- data/backups/keygate.backup-2026-12-03T10-00-00-000Z-ab12cd.sqlite

# Restore (stop the gateway first). The current database is snapshotted first.
npm run restore -- data/backups/keygate.backup-2026-12-03T10-00-00-000Z-ab12cd.sqlite
```

In Docker, the same commands use the built image and the mounted `./data` directory:

```bash
# Backup can run while the container is up.
docker compose exec keygate node dist/backup-cli.js backup

# Stop writes before restoring, and restart afterwards.
docker compose stop keygate
docker compose run --rm keygate node dist/backup-cli.js restore /app/data/backups/<file>.sqlite
docker compose start keygate
```

A failed verification exits non-zero, and `restore` refuses a file that is not a readable SQLite
database, fails `integrity_check`, or is missing a KeyGate table. Restore leaves the replaced
database as `keygate.pre-restore-<timestamp>.sqlite` next to the live file and removes stale
`-wal`/`-shm` files.

### Automatic pre-migration snapshots

When the gateway opens a database stamped with an older `PRAGMA user_version`, it writes
`keygate.pre-migrate-<timestamp>.sqlite` next to the database **before** applying schema changes
and migrations. If that snapshot cannot be written, startup stops instead of migrating without a
backup. The three newest pre-migration snapshots are kept. Snapshot and restore commands also
work when the service cannot start, because the CLI reads only `KEYGATE_DB_PATH`.

To exercise a restore without touching production, take a backup, run `verify`, restore it onto a
copy of the database in a temporary directory, and start a second instance pointed at that copy
with `KEYGATE_DB_PATH`.

### Backup CLI reference

```bash
cd backend
# Full backup (default) or minimal (drops request_logs for a small config-only snapshot)
npm run backup -- --profile minimal
# Compressed, encrypted, uploaded via a hook command
npm run backup -- --compress --encrypt --upload-cmd "aws s3 cp {} s3://my-bucket/"
# Progress output for large databases
npm run backup -- --progress

# Deep verification: integrity + foreign keys + application invariants
npm run backup:verify -- <file> --deep --check-keys

# Dry-run a restore (no writes)
npm run restore -- <file> --dry-run
# Safer blue-green restore (temp file + atomic swap)
npm run restore -- <file> --blue-green

# Roll back to the newest pre-migration snapshot
npm run restore -- rollback   # or: node dist/backup-cli.js rollback

# List / prune / retention policy
node dist/backup-cli.js list
node dist/backup-cli.js prune --keep 7 --days 30
node dist/backup-cli.js prune --retention daily=7 weekly=4 monthly=12 yearly=3
# Preview what retention would keep/remove and why (no writes)
node dist/backup-cli.js prune --retention daily=7 weekly=4 --dry-run

# Diff two backups (row counts per table)
node dist/backup-cli.js diff a.sqlite b.sqlite

# Anonymized export (scrubs upstream keys, audit logs, request logs)
node dist/backup-cli.js export <src> <dest> --anonymize

# Clone a database (backup -> restore into a new file)
node dist/backup-cli.js clone <src-db> <dest-db>

# Master-key compatibility check
node dist/backup-cli.js check-keys
```

### Scheduled backup operations

- The scheduler persists its state in `<db dir>/backup-state.json` (last attempt/success, next run,
  last verification). On boot it catches up immediately when the last success is older than the
  interval, instead of waiting for a full interval after a restart.
- Every cycle re-verifies the newest `KEYGATE_BACKUP_VERIFY_COUNT` snapshots when due, and alerts on
  `backup-stale` (no success within `KEYGATE_BACKUP_STALE_AFTER_HOURS`), `backup-verification-failed`,
  `backup-capacity`, `backup-size-shrunk` and `backup-failure` through `KEYGATE_BACKUP_ALERT_WEBHOOK`.
- `KEYGATE_BACKUP_IMMUTABLE_DIR` copies each finished backup and its sidecars read-only with
  `COPYFILE_EXCL`. For S3 Object Lock/WORM targets, keep using `--upload-cmd`; the local immutable
  copy is the fallback that host-level deletion cannot silently rewrite.
- `KEYGATE_BACKUP_HEARTBEAT_URL` is pinged after each successful cycle for an external dead-man's
  switch. `/healthz` and `/metrics` expose backup count, total bytes, free space, staleness and the
  last verification result (`keygate_backup_verified`, `keygate_backup_stale`, ...).
- `--encrypt` uses `KEYGATE_BACKUP_ENCRYPTION_KEY` (KG2, dedicated key) when set, otherwise the
  passphrase (KG1). Rotation: set the new key and put the old one in
  `KEYGATE_BACKUP_ENCRYPTION_KEY_PREVIOUS` until old archives are gone.
- For asymmetric signatures, set `KEYGATE_BACKUP_SIGNING_PRIVATE_KEY` only where backups are made and
  distribute `KEYGATE_BACKUP_SIGNING_PUBLIC_KEY` to restore hosts. `npm run backup:verify` then needs
  only the public key; HMAC (`KEYGATE_BACKUP_SIGNING_KEY`) remains supported.

### Advanced operations

- Online (hot) backup without stopping the gateway: `node dist/backup-cli.js backup` already uses `VACUUM INTO`; for a live copy use `backupDatabaseWithProgress` / `onlineBackupDatabase` from `src/db/backup.ts`.
- Brotli compression: `--brotli` (produces `.br`; auto-detected on `--decompress`).
- WAL checkpoint / PITR prep: `node dist/backup-cli.js checkpoint`.
- Restore impact preview: `node dist/backup-cli.js restore-diff <backup>` shows per-table row deltas.
- Integrity attestation: `node dist/backup-cli.js sign <file>` / `verify-sig <file>` (HMAC-SHA256).
- Auto-snapshot before destructive admin actions: provider, alias, upstream-key, gateway-key, admin-token, pricing and chat-history deletes, gateway/admin credential revocations and rotations, plus `npm run reencrypt`, take a rollback snapshot first (`snapshotBeforeDestructive()`; migrations use the same mechanism). Reversible changes such as expiry edits and enable/disable toggles do not.
- Alerting: set `KEYGATE_BACKUP_ALERT_WEBHOOK` to POST a JSON payload on scheduled-backup failure.
- GFS retention: `KEYGATE_BACKUP_GFS_DAILY/WEEKLY/MONTHLY/YEARLY` drive the scheduled prune.
- Capacity metric: `keygate_last_backup_size_bytes` on `/metrics`, `lastBackupSizeBytes` on `/healthz`.
- Restore drill: `npm run restore-drill` restores the newest backup into a scratch database, boots the gateway against it, checks `/healthz` and decrypts every upstream key. Set `KEYGATE_RESTORE_DRILL_INTERVAL_HOURS` to run it in-process.
- Sidecar manifest: every snapshot writes `<file>.manifest.json` with its SHA-256, schema/app version, row counts and master-key fingerprint. `verify` and `restore` fail on checksum mismatch, a newer schema, or a different key; override with `--ignore-manifest`.

### Master-key escrow

Backups are useless without `KEYGATE_MASTER_KEY` (and `KEYGATE_MASTER_KEY_PREVIOUS` during a
rotation). A restore onto a host with a different master key silently leaves undecryptable rows.
Store the master key in a separate secret manager / offline escrow, and run
`node dist/backup-cli.js check-keys` (or `verify --check-keys`) after any restore to confirm every
upstream key decrypts.

### Continuous replication (litestream)

For RPO of seconds instead of hours, run litestream as a sidecar replicating the SQLite WAL to
S3/R2. A commented service is provided in `docker-compose.yml`. Litestream requires no changes to
KeyGate; set `KEYGATE_DB_PATH` to the shared volume and point litestream at the same file.

### Backup freshness as a release gate

Set `KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE=true` and `KEYGATE_BACKUP_REQUIRED_WITHIN_HOURS=24` to
refuse a migration when no backup newer than the threshold exists, forcing a checkpoint before
risky upgrades.

### Automated scheduling

Set `KEYGATE_BACKUP_INTERVAL_HOURS=24` (and optionally `KEYGATE_BACKUP_RETENTION_COUNT`,
`KEYGATE_BACKUP_RETENTION_DAYS`) to enable the in-process scheduler, which writes timestamped
backups and prunes old ones. `lastBackupPath` (file name only) and `lastBackupAgeSeconds` are exposed on
`/healthz`. A systemd/cron timer calling `npm run backup` is equally supported.

### Concurrency safety

`backup` is safe while the gateway is running: it uses SQLite's online backup API (`VACUUM INTO`
for the default path), which produces a transactionally consistent file without stopping writers.
`restore` and `rollback` refuse to run while the service appears to be running. Detection combines
a lock file (`<dbPath>.lock`, written on boot and removed on graceful shutdown) with a
best-effort `busy_timeout` probe that tries to acquire a write lock (`BEGIN IMMEDIATE`)
within ~100ms.

**Limitation:** this is not a reliable mutex. A stale lock file (crash, `kill -9`, container
restart without graceful shutdown) can report a running service even when none is alive; the
probe only detects an active writer, so an idle gateway is not detected, and any other tool
holding a write lock is reported as "running". Treat `true` as "do not restore" and `false` as
"probably safe"; never rely on it for data correctness.

### Environment cloning

A verified backup restored onto a new `KEYGATE_DB_PATH` (followed by `npm run reencrypt` if the
master key differs) is an easy way to seed a staging instance from production.

### Point-in-time recovery (PITR)

For sub-hour RPO, archive the SQLite WAL. Enable WAL mode (default in KeyGate) and copy
`-wal`/`-shm` segments to durable storage on a timer, or run litestream as a sidecar
(see above). Restore by replaying the archived WAL onto a base snapshot. `checkpoint`
forces a WAL checkpoint before archiving.

### Failover runbook (standby)

1. Promote a standby host.
2. Point `KEYGATE_DB_PATH` at the restored database (from litestream or latest backup).
3. Run `node dist/backup-cli.js check-keys` to confirm master-key compatibility.
4. Start the gateway; verify `/healthz` (lastBackupAgeSeconds, activeKeys).
5. Re-point DNS / load balancer.

### Advisory file locks

`isServiceRunning` uses a PID lock file plus a best-effort write-lock probe; see its JSDoc
for limitations. For stronger mutual exclusion, wrap backup/restore invocations in an
external lock (e.g. `flock`) in your cron/systemd unit.

## API reference

### OpenAI-compatible API (`/v1`)

Every route requires `Authorization: Bearer kg-live-...` (unless `KEYGATE_REQUIRE_AUTH=false`)
and is routed through an AI pool.

| Endpoint | Methods | Description |
| :--- | :--- | :--- |
| `/v1/chat/completions` | `POST` | Chat completions — streaming and non-streaming, failover, hedging |
| `/v1/responses` | `POST` | OpenAI Responses API |
| `/v1/completions` | `POST` | Legacy text completions, usage backfilled from SSE |
| `/v1/embeddings` | `POST` | Embeddings with cost metering |
| `/v1/moderations` | `POST` | Content moderation |
| `/v1/images/generations` | `POST` | Image generation (JSON) |
| `/v1/images/edits`, `/v1/images/variations` | `POST` | Multipart image operations, re-serialized per attempt |
| `/v1/audio/transcriptions`, `/v1/audio/translations` | `POST` | Multipart audio to JSON |
| `/v1/audio/speech` | `POST` | Audio synthesis (binary pass-through) |
| `/v1/files`, `/v1/files/{id}`, `/v1/files/{id}/content` | `GET`, `POST` | Upload, list and retrieve files, pinned to the creating upstream account |
| `/v1/batches`, `/v1/batches/{id}`, `/v1/batches/{id}/cancel` | `GET`, `POST` | Batch jobs, pinned to the creating upstream account |
| `/v1/models` | `GET` | Lists the pools this gateway key may use |
| `/v1/passthrough/{provider}/*` | any | Injects the healthiest key into raw requests, confined to the provider base URL and the key's pool scope |

### Management API (`/api`)

All `/api/*` routes and `/metrics` require `Authorization: Bearer <KEYGATE_ADMIN_TOKEN>`. The UI
keeps the token in `sessionStorage` and discards it when the tab closes. The contract is generated
from the route schemas and served as OpenAPI 3.1 at `GET /api/openapi.json`.

Every mutating `/api/*` request (POST, PUT, PATCH, DELETE) is written to an append-only audit trail
with the admin identity that made it — the name from `KEYGATE_ADMIN_TOKENS`, or `owner` for the
legacy single token — plus the normalized path, the status the caller received, and the client IP.
Rejected attempts are recorded as `unauthenticated`. Reads are not recorded and request bodies are
never stored, because they can carry upstream API keys. The console shows it under **Observe →
Audit Trail**.

| Endpoint | Methods | Description |
| :--- | :--- | :--- |
| `/api/providers` | `GET`, `POST` | List and save declarative provider specs |
| `/api/providers/{id}` | `GET` | Read one provider spec |
| `/api/providers/presets` | `GET` | Built-in provider presets |
| `/api/providers/scan` | `POST` | Probe a base URL for models and health |
| `/api/providers/quick-add` | `POST` | Create a provider from a base URL and key |
| `/api/providers/wizard/draft` | `POST` | Draft a provider spec from a cURL command |
| `/api/providers/test` | `POST` | Live test runner showing the mapped request and response |
| `/api/keys` | `GET`, `POST`, `PUT`, `DELETE` | Encrypted upstream keys, health metrics, daily budgets |
| `/api/aliases` | `GET`, `POST`, `DELETE` | Pools: target chain, strategy, endpoint hint, daily caps |
| `/api/pricing` | `GET`, `POST`, `DELETE` | `model_pricing` rows (USD per million tokens) |
| `/api/gateway-keys` | `GET`, `POST` | List and issue client bearer tokens with rpm/tpm limits and pool scope |
| `/api/gateway-keys/{id}` | `DELETE` | Permanently delete a key record |
| `/api/gateway-keys/{id}/revoke` | `POST` | Revoke a key; its bearer token is rejected immediately |
| `/api/gateway-keys/{id}/rotate`, `/expiry` | `POST` | Rotate a key's bearer token or set its expiry (lifecycle enabled) |
| `/api/gateway-keys/bulk-rotate` | `POST` | Rotate up to 100 selected keys atomically; returns each new token once |
| `/api/admin-tokens` | `GET`, `POST` | List or issue database-backed admin tokens (lifecycle enabled) |
| `/api/admin-tokens/{id}/rotate`, `/revoke`, `/expiry` | `POST` | Rotate, revoke or set expiry on an admin token (lifecycle enabled) |
| `/api/admin-tokens/self/rotate` | `POST` | Rotate the token making the request, taking effect immediately without a restart |
| `/api/logs` | `GET` | Filterable request traces with status, provider, model, endpoint and cost |
| `/api/history` | `GET` | Stored prompt/completion history (when `HISTORY_ENABLED=true`) |
| `/api/history/pools` | `GET` | Pools that have stored history |
| `/api/audit` | `GET` | Append-only admin audit trail: actor, method, path, status, client IP |
| `/api/dashboard/stats` | `GET` | KPIs, spend today, per-pool usage and over-budget keys |

## Provider specs

Providers are configuration, not code. Two working examples ship in [`providers/`](providers):

- [`openai-compatible.yaml`](providers/openai-compatible.yaml) — the fast path for Groq, Together,
  DeepSeek, Mistral and any other OpenAI-compatible API.
- [`anthropic-messages.yaml`](providers/anthropic-messages.yaml) — a deliberately non-standard API,
  showing bidirectional JSONata mapping, streaming chunk remapping and custom error types.

Add your own by writing a YAML spec, or paste a cURL command into the **Add Provider** wizard and
let it draft the spec for you.

## Integrations

KeyGate speaks the OpenAI protocol, so any client that accepts a custom base URL works unchanged.

| Client | Guide |
| :--- | :--- |
| OpenAI SDK (Python / Node) | [docs/integrations.md](docs/integrations.md) |
| LangChain | [docs/integrations.md](docs/integrations.md) |
| Open WebUI | [docs/integrations.md](docs/integrations.md) |
| n8n | [docs/n8n.md](docs/n8n.md) and [`n8n-example.json`](n8n-example.json) |
| Home Assistant | [homeassistant/custom_components/keygate](homeassistant/custom_components/keygate/README.md) |
| cURL / any HTTP client | [docs/integrations.md](docs/integrations.md) |

## Development

### Requirements

- Node.js 22 or newer (CI tests 22 and 26; the container image ships 26)
- npm 10 or newer

```bash
# Frontend — builds into backend/public
cd frontend
npm install
npm run build

# Backend — serves the built UI on :3000
cd ../backend
npm install
npm run build
npm start
```

### Checks

```bash
# Backend
cd backend
npm run typecheck   # tsc for src/ and tests/
npm run lint        # oxlint
npm test            # vitest, isolated temp database
npm run test:coverage

# Frontend
cd frontend
npm run lint
npm test            # vitest + Testing Library (jsdom)
npm run build
```

Tests run against a throwaway SQLite database in the OS temp directory, so your local `data/` is
never touched. Both packages gate coverage in `vitest.config.ts`, and CI runs the same checks on
every push and pull request ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

### Demo build

The GitHub Pages site is the real console, not a separate mock-up. A build flag swaps the HTTP
client for a browser-only mock:

```bash
cd frontend
VITE_DEMO=1 VITE_BASE=/KeyGate/ npm run build:demo   # writes frontend/dist
npx serve dist -l 4173                               # http://127.0.0.1:4173/
```

`VITE_DEMO=1` installs a `fetch` interceptor that answers `/api` and `/v1` from seeded memory.
No backend is contacted, every value is fictional, and a reload resets the state. In a normal
build the interceptor is inert; the `?demo` shortcut is honoured only by the Vite dev server
(`npm run dev`), so a deployed console cannot be switched into demo mode by URL. The normal `npm run build` is unchanged and still writes `backend/public`.
Production and the demo share the same shell: a fixed 256 px sidebar on desktop and a modal
drawer below 1024 px.

### End-to-end and load testing

Both suites need a **disposable running instance** — they create data and generate real traffic.

```bash
# Playwright: login, tab navigation, gateway-key create/revoke/delete
cd frontend
npm run test:e2e:install
KEYGATE_E2E_URL=http://127.0.0.1:3000 \
KEYGATE_E2E_ADMIN_TOKEN=... \
npm run test:e2e

# k6: SCENARIO=smoke|load|ratelimit|soak
docker run --rm --network host \
  -e BASE_URL=http://127.0.0.1:3000 \
  -e ADMIN_TOKEN=... -e GATEWAY_KEY=kg-live-... -e SCENARIO=soak \
  -v "$PWD/load-tests:/scripts" grafana/k6 run /scripts/keygate.js
```

`429` is a correct response under load because the gateway rate-limits by design. The k6 script
accepts it; run the `ratelimit` scenario to prove the limiter engages, and raise the limits on a
disposable instance when you want raw throughput numbers. Never point either suite at production.

## Security

- **Encrypted at rest** — AES-256-GCM with unique IVs and authenticated tags; keys are masked as
  `prefix...suffix` and never logged.
- **Admin authentication** — `/api/*` and `/metrics` compare the bearer token with
  `crypto.timingSafeEqual`, on the normalized pathname.
- **Pre-auth data plane** — `/v1/*` bearer tokens are checked in an `onRequest` hook before any
  request body is parsed or buffered.
- **Fail-fast secrets** — production refuses to boot with missing, weak or placeholder secrets.
- **Quotas before dispatch** — rpm/tpm slots, pool caps and key budgets are checked before an
  upstream call; violations answer `429 quota_exhausted` with `Retry-After`.
- **Security headers** — strict CSP, `nosniff`, `DENY`, `no-referrer`, COOP/CORP, permissions
  policy and HSTS in production.
- **Passthrough hardening** — allowlisted headers only, traversal rejection (including encoded
  dots), origin pinning and pool-scope enforcement.
- **Scoped routing** — unknown models answer `404 model_not_found` instead of silently falling
  back to the first provider.
- **Retention** — request traces and metrics are pruned after `METRICS_RETENTION_DAYS`; prompt and
  completion history can be disabled with `HISTORY_ENABLED=false`.

For the full threat model and reporting process, see [`SECURITY.md`](SECURITY.md).

## Documentation

| Document | Contents |
| :--- | :--- |
| [Live demo](https://keygateorg.github.io/KeyGate/) | Real console with an in-browser mock API (`frontend/src/demo/`) — no backend, resets on reload |
| [`memory-bank/`](memory-bank/) | Operating manual: project, workflows, tools, runbook |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Development setup, code conventions, pull-request process |
| [`SECURITY.md`](SECURITY.md) | Security architecture, disclosure policy, key rotation |
| [`DECISIONS.md`](DECISIONS.md) | Architecture and engineering decisions |
| [`docs/integrations.md`](docs/integrations.md) | OpenAI SDK, LangChain, Open WebUI and generic clients |
| [`docs/n8n.md`](docs/n8n.md) | n8n workflow setup |
| [`report.md`](report.md) | Security and quality audit, with remediation status |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Community expectations |

## Contributing

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first, and follow the
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).

Found a security issue? **Do not open a public issue** — follow the reporting process in
[`SECURITY.md`](SECURITY.md).

## License

Released under the [MIT License](LICENSE).
