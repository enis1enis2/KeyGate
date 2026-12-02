-- FROZEN FIXTURE — do not edit to match the current schema.
--
-- Verbatim DDL from the initial commit (d406796:backend/src/db/schema.ts), before migrations.ts
-- existed. Check it with:
--   git show d406796:backend/src/db/schema.ts
--
-- It is deliberately the *oldest* schema, not a convenient mixture: no model_aliases
-- description/endpoint_kind/budget/search/classifier/tiers columns, no request_logs
-- endpoint/cost/pool_name, no api_keys key_version, no chat_history, model_pricing or
-- sticky_routes table, and no idx_api_keys_provider_id index. Opening it therefore exercises every
-- path getDb() takes on an old install: additive ALTER TABLE for the columns, and CREATE TABLE /
-- CREATE INDEX for the objects that did not exist yet.
--
-- If a column is added to schema.ts, add a matching ensureColumn() to migrations.ts. Editing this
-- file would hide exactly the regression the accompanying test exists to catch.

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  preset TEXT DEFAULT 'custom',
  spec_yaml TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  key_name TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_suffix TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  rpm_cap INTEGER NOT NULL DEFAULT 0,
  tpm_cap INTEGER NOT NULL DEFAULT 0,
  daily_budget_cap REAL NOT NULL DEFAULT 0,
  current_rpm INTEGER NOT NULL DEFAULT 0,
  current_tpm INTEGER NOT NULL DEFAULT 0,
  daily_usage REAL NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_state TEXT NOT NULL DEFAULT 'CLOSED',
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS model_aliases (
  id TEXT PRIMARY KEY,
  alias_name TEXT NOT NULL UNIQUE,
  strategy TEXT NOT NULL DEFAULT 'weighted-by-health',
  targets_json TEXT NOT NULL DEFAULT '[]',
  hedging_enabled INTEGER NOT NULL DEFAULT 0,
  hedged_delay_ms INTEGER NOT NULL DEFAULT 500,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gateway_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  token_suffix TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  rpm_limit INTEGER NOT NULL DEFAULT 0,
  tpm_limit INTEGER NOT NULL DEFAULT 0,
  allowed_aliases_json TEXT NOT NULL DEFAULT '["*"]',
  expires_at INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS request_logs (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  gateway_key_id TEXT,
  alias_name TEXT,
  provider_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  error_type TEXT,
  latency_ms INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  is_stream INTEGER NOT NULL DEFAULT 0,
  is_hedged INTEGER NOT NULL DEFAULT 0,
  request_snippet TEXT,
  response_snippet TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_request_logs_key_id ON request_logs(key_id);
CREATE INDEX IF NOT EXISTS idx_request_logs_status ON request_logs(status);
CREATE INDEX IF NOT EXISTS idx_request_logs_provider_id ON request_logs(provider_id);
