import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { runMigrations } from '../src/db/migrations.js';

// The one path that can destroy an operator's data in place: getDb() upgrades whatever SQLite file is
// already on disk (SCHEMA_SQL for missing objects, runMigrations for added columns). Every other test
// starts from a fresh schema, so none of them would notice a column added to schema.ts without a
// matching ensureColumn() in migrations.ts. The fixture is the schema of the first release, not a
// hand-assembled subset, so the upgrade is the hardest one a real install can present.
const FIXTURES = path.join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures');
const LEGACY_SCHEMA_SQL = fs.readFileSync(path.join(FIXTURES, 'legacy-schema-v0.sql'), 'utf8');

type Db = Database.Database;
type Row = Record<string, unknown>;

const LEGACY_TABLES = ['providers', 'api_keys', 'model_aliases', 'gateway_keys', 'request_logs'];

function columnNames(db: Db, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((column) => column.name);
}

function objectNames(db: Db, type: 'table' | 'index'): string[] {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all(type) as Array<{ name: string }>;
  return rows.map((entry) => entry.name);
}

function all(db: Db, sql: string, ...params: unknown[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function get(db: Db, sql: string, ...params: unknown[]): Row {
  return db.prepare(sql).get(...params) as Row;
}

/** Opens the first-release schema and writes one realistic row per table it had. */
function openLegacyDatabase(): Db {
  const db = new Database(':memory:');
  db.exec(LEGACY_SCHEMA_SQL);

  db.prepare(`INSERT INTO providers (id, name, description, spec_yaml) VALUES (@id, @name, @description, @spec_yaml)`).run({
    id: 'openai-compatible',
    name: 'OpenAI compatible',
    description: 'written by the first release',
    spec_yaml: 'name: openai-compatible\nbase_url: https://api.example.test/v1\n',
  });

  db.prepare(`
    INSERT INTO api_keys (
      id, provider_id, key_name, encrypted_key, iv, tag, key_prefix, key_suffix,
      rpm_cap, tpm_cap, daily_budget_cap, consecutive_failures, circuit_state, last_error
    ) VALUES (@id, @provider_id, @key_name, @encrypted_key, @iv, @tag, @key_prefix, @key_suffix,
      @rpm_cap, @tpm_cap, @daily_budget_cap, @consecutive_failures, @circuit_state, @last_error)
  `).run({
    id: 'key-legacy',
    provider_id: 'openai-compatible',
    key_name: 'primary',
    encrypted_key: 'deadbeefdeadbeef',
    iv: '00112233445566778899aabb',
    tag: 'ffeeddccbbaa99887766554433221100',
    key_prefix: 'sk-live-abc',
    key_suffix: 'wxyz',
    rpm_cap: 60,
    tpm_cap: 90000,
    daily_budget_cap: 5.5,
    consecutive_failures: 2,
    circuit_state: 'OPEN',
    last_error: 'upstream 429',
  });

  db.prepare(`
    INSERT INTO model_aliases (id, alias_name, strategy, targets_json, hedging_enabled, hedged_delay_ms, timeout_ms)
    VALUES (@id, @alias_name, @strategy, @targets_json, @hedging_enabled, @hedged_delay_ms, @timeout_ms)
  `).run({
    id: 'alias-legacy',
    alias_name: 'fast',
    strategy: 'round-robin',
    targets_json: '[{"provider_id":"openai-compatible","model":"gpt-4o-mini"}]',
    hedging_enabled: 1,
    hedged_delay_ms: 750,
    timeout_ms: 45000,
  });

  db.prepare(`
    INSERT INTO gateway_keys (id, name, token_hash, token_prefix, token_suffix, allowed_aliases_json, expires_at)
    VALUES (@id, @name, @token_hash, @token_prefix, @token_suffix, @allowed_aliases_json, @expires_at)
  `).run({
    id: 'gw-legacy',
    name: 'n8n workflow',
    token_hash: 'c0ffee'.repeat(10) + 'c0ff',
    token_prefix: 'kg-live-abc',
    token_suffix: '1234',
    allowed_aliases_json: '["fast"]',
    expires_at: 1798761600000,
  });

  const insertLog = db.prepare(`
    INSERT INTO request_logs (
      id, trace_id, gateway_key_id, alias_name, provider_id, key_id, model, status, status_code,
      error_type, latency_ms, prompt_tokens, completion_tokens, request_snippet, response_snippet
    ) VALUES (@id, @trace_id, @gateway_key_id, @alias_name, @provider_id, @key_id, @model, @status,
      @status_code, @error_type, @latency_ms, @prompt_tokens, @completion_tokens,
      @request_snippet, @response_snippet)
  `);
  insertLog.run({
    id: 'log-success',
    trace_id: 'legacy-trace-0001',
    gateway_key_id: 'gw-legacy',
    alias_name: 'fast',
    provider_id: 'openai-compatible',
    key_id: 'key-legacy',
    model: 'gpt-4o-mini',
    status: 'success',
    status_code: 200,
    error_type: null,
    latency_ms: 642,
    prompt_tokens: 128,
    completion_tokens: 256,
    request_snippet: '{"messages":[]}',
    response_snippet: '{"choices":[]}',
  });
  insertLog.run({
    id: 'log-error',
    trace_id: 'legacy-trace-0002',
    gateway_key_id: null,
    alias_name: null,
    provider_id: 'openai-compatible',
    key_id: 'key-legacy',
    model: 'gpt-4o-mini',
    status: 'error',
    status_code: 429,
    error_type: 'rate_limit',
    latency_ms: 31,
    prompt_tokens: 0,
    completion_tokens: 0,
    request_snippet: null,
    response_snippet: null,
  });

  return db;
}

/** What getDb() does on every start. */
function upgrade(db: Db): void {
  db.exec(SCHEMA_SQL);
  runMigrations(db);
}

function schemaOf(db: Db): { tables: string[]; columns: Record<string, string[]>; indexes: string[] } {
  const tables = objectNames(db, 'table');
  return {
    tables,
    columns: Object.fromEntries(tables.map((table) => [table, columnNames(db, table).sort()])),
    indexes: objectNames(db, 'index'),
  };
}

describe('migrations on a first-release database', () => {
  let db: Db;

  beforeEach(() => {
    db = openLegacyDatabase();
  });

  afterEach(() => {
    db.close();
  });

  it('preserves every row and value written by the old build', () => {
    // Compare all rows of every pre-existing table column-for-column. ALTER TABLE must neither drop a
    // row nor rewrite an existing value, including the encrypted key material and old timestamps.
    const legacyColumns = Object.fromEntries(
      LEGACY_TABLES.map((table) => [table, columnNames(db, table)]),
    );
    const before = Object.fromEntries(
      LEGACY_TABLES.map((table) => [table, all(db, `SELECT * FROM ${table} ORDER BY rowid`)]),
    );

    upgrade(db);

    for (const table of LEGACY_TABLES) {
      const after = all(db, `SELECT ${legacyColumns[table].join(', ')} FROM ${table} ORDER BY rowid`);
      expect(after, `rows of ${table}`).toEqual(before[table]);
    }
  });

  it('backfills the added columns with their defaults on every existing row', () => {
    upgrade(db);

    // Each entry is a column whose default decides behaviour: key generation drives re-encryption,
    // endpoint and cost drive logging and spend, the caps gate budgets, tiers/search drive routing.
    const expectedDefaults: Array<[string, string, unknown]> = [
      ['api_keys', 'key_version', 1],
      ['model_aliases', 'endpoint_kind', 'chat'],
      ['model_aliases', 'daily_token_cap', 0],
      ['model_aliases', 'daily_spend_cap', 0],
      ['model_aliases', 'search_enabled', 0],
      ['model_aliases', 'search_provider', 'duckduckgo'],
      ['model_aliases', 'search_max_results', 3],
      ['model_aliases', 'search_max_rounds', 3],
      ['model_aliases', 'search_off_notice', 0],
      ['model_aliases', 'tiers_json', '[]'],
      ['request_logs', 'endpoint', 'chat'],
      ['request_logs', 'cost', 0],
      ['request_logs', 'pool_name', null],
    ];

    for (const [table, column, value] of expectedDefaults) {
      const distinct = all(db, `SELECT DISTINCT ${column} AS value FROM ${table}`).map((r) => r.value);
      expect(distinct, `${table}.${column}`).toEqual([value]);
    }
  });

  it('ends up with the same schema as a freshly created database', () => {
    // The regression guard: a column added to schema.ts without a matching ensureColumn() upgrades
    // fresh installs but silently skips existing ones. Comparing objects as well as columns also
    // covers the tables and indexes that did not exist in the first release.
    upgrade(db);
    const upgraded = schemaOf(db);

    const fresh = new Database(':memory:');
    try {
      upgrade(fresh);
      // Equality covers the tables and indexes the first release never had (chat_history,
      // model_pricing, sticky_routes, idx_api_keys_provider_id, idx_chat_history_trace_id).
      expect(upgraded).toEqual(schemaOf(fresh));
    } finally {
      fresh.close();
    }
  });

  it('changes nothing when the database is opened again', () => {
    upgrade(db);
    const before = { schema: schemaOf(db), counts: LEGACY_TABLES.map((t) => get(db, `SELECT COUNT(*) AS n FROM ${t}`).n) };

    expect(() => upgrade(db)).not.toThrow();

    expect(schemaOf(db)).toEqual(before.schema);
    expect(LEGACY_TABLES.map((t) => get(db, `SELECT COUNT(*) AS n FROM ${t}`).n)).toEqual(before.counts);
  });
});
