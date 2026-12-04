import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CONFIG } from '../config.js';
import { CURRENT_KEY_VERSION } from '../crypto.js';
import { SCHEMA_SQL } from './schema.js';
import { backupBaseName, defaultBackupDir, lastBackupInfo, snapshotBeforeMigration } from './backup.js';
import { CURRENT_SCHEMA_VERSION, runMigrations } from './migrations.js';
import type { 
  ApiKeyRecord, 
  ModelAliasRecord, 
  GatewayKeyRecord, 
  RequestLogRecord,
  ModelPricingRecord,
  StickyRouteRecord,
  ChatHistoryRecord,
  AdminAuditRecord,
  AdminTokenRecord
} from '../types/index.js';

interface ProviderRow {
  id: string;
  name: string;
  description: string | null;
  preset: string;
  spec_yaml: string;
  is_active: number;
}

interface StatsRow {
  totalRequests?: number;
  successRequests?: number;
  errorRequests?: number;
  avgLatencyMs?: number;
  totalPromptTokens?: number;
  totalCompletionTokens?: number;
}

let dbInstance: Database.Database | null = null;

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;

  // DECISION: Automatically ensure the directory for SQLite exists before instantiating better-sqlite3.
  const dir = path.dirname(CONFIG.dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Snapshot an existing database before anything can change it. A fresh file has nothing to
  // protect; a database already on the current version has no pending migration.
  const existed = fs.existsSync(CONFIG.dbPath) && fs.statSync(CONFIG.dbPath).size > 0;
  dbInstance = new Database(CONFIG.dbPath);
  dbInstance.pragma('busy_timeout = 5000');
  const schemaVersion = dbInstance.pragma('user_version', { simple: true }) as number;
  if (existed && schemaVersion < CURRENT_SCHEMA_VERSION && CONFIG.backup.requiredBeforeMigrate) {
    const info = lastBackupInfo(defaultBackupDir(CONFIG.dbPath), backupBaseName(CONFIG.dbPath));
    const maxAgeMs = CONFIG.backup.requiredWithinHours * 60 * 60 * 1000;
    if (info.ageMs === null || info.ageMs > maxAgeMs) {
      dbInstance.close();
      dbInstance = null;
      throw new Error(
        `[Backup] Refusing to migrate: no backup newer than ${CONFIG.backup.requiredWithinHours}h found (last: ${info.path ?? 'none'}).`
      );
    }
  }
  if (existed && schemaVersion < CURRENT_SCHEMA_VERSION) {
    try {
      const snapshot = snapshotBeforeMigration(dbInstance, CONFIG.dbPath);
      console.log(`[Backup] Pre-migration snapshot written to ${snapshot}`);
    } catch (err) {
      dbInstance.close();
      dbInstance = null;
      throw new Error(
        `Pre-migration snapshot failed, refusing to migrate: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  dbInstance.exec(SCHEMA_SQL);
  runMigrations(dbInstance);

  return dbInstance;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

// ----------------- PROVIDER REPOSITORY -----------------
export const ProviderRepo = {
  create(provider: { id: string; name: string; description?: string; preset?: string; spec_yaml: string }): void {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO providers (id, name, description, preset, spec_yaml, is_active, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        preset = excluded.preset,
        spec_yaml = excluded.spec_yaml,
        updated_at = datetime('now')
    `);
    stmt.run(provider.id, provider.name, provider.description || null, provider.preset || 'custom', provider.spec_yaml);
  },

  getAll(): ProviderRow[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM providers ORDER BY name ASC`).all() as ProviderRow[];
  },

  getById(id: string): ProviderRow | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM providers WHERE id = ?`).get(id);
    return (row as ProviderRow | undefined) || null;
  },

  delete(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM providers WHERE id = ?`).run(id);
    return res.changes > 0;
  },

  toggleActive(id: string, isActive: boolean): void {
    const db = getDb();
    db.prepare(`UPDATE providers SET is_active = ?, updated_at = datetime('now') WHERE id = ?`).run(isActive ? 1 : 0, id);
  }
};

// ----------------- API KEY REPOSITORY -----------------
export const ApiKeyRepo = {
  create(key: {
    id: string;
    provider_id: string;
    key_name: string;
    encrypted_key: string;
    iv: string;
    tag: string;
    key_prefix: string;
    key_suffix: string;
    rpm_cap?: number;
    tpm_cap?: number;
    daily_budget_cap?: number;
  }): void {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO api_keys (
        id, provider_id, key_name, encrypted_key, iv, tag, key_prefix, key_suffix,
        rpm_cap, tpm_cap, daily_budget_cap, key_version, is_active, circuit_state, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'CLOSED', datetime('now'))
    `);
    stmt.run(
      key.id,
      key.provider_id,
      key.key_name,
      key.encrypted_key,
      key.iv,
      key.tag,
      key.key_prefix,
      key.key_suffix,
      key.rpm_cap || 0,
      key.tpm_cap || 0,
      key.daily_budget_cap || 0,
      CURRENT_KEY_VERSION
    );
  },

  getAll(): ApiKeyRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM api_keys ORDER BY created_at DESC`).all() as ApiKeyRecord[];
  },

  getByProvider(providerId: string): ApiKeyRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM api_keys WHERE provider_id = ? ORDER BY created_at DESC`).all(providerId) as ApiKeyRecord[];
  },

  getById(id: string): ApiKeyRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM api_keys WHERE id = ?`).get(id);
    return (row as ApiKeyRecord) || null;
  },

  updateCircuitState(id: string, state: string, cooldownUntil: number, consecutiveFailures: number, lastError?: string, disabledReason?: string): void {
    const db = getDb();
    db.prepare(`
      UPDATE api_keys 
      SET circuit_state = ?, cooldown_until = ?, consecutive_failures = ?, 
          last_error = coalesce(?, last_error), disabled_reason = coalesce(?, disabled_reason),
          updated_at = datetime('now')
      WHERE id = ?
    `).run(state, cooldownUntil, consecutiveFailures, lastError || null, disabledReason || null, id);
  },

  toggleActive(id: string, isActive: boolean, disabledReason?: string): void {
    const db = getDb();
    db.prepare(`
      UPDATE api_keys 
      SET is_active = ?, disabled_reason = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(isActive ? 1 : 0, disabledReason || null, id);
  },

  updateCaps(id: string, rpm_cap: number, tpm_cap: number, daily_budget_cap: number): void {
    const db = getDb();
    db.prepare(`
      UPDATE api_keys 
      SET rpm_cap = ?, tpm_cap = ?, daily_budget_cap = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(rpm_cap, tpm_cap, daily_budget_cap, id);
  },

  delete(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM api_keys WHERE id = ?`).run(id);
    return res.changes > 0;
  },

  // Lifetime cumulative spend for this key. The daily budget gate reads
  // RequestLogRepo.getSpendByKeyToday() instead, so day rollover needs no reset job.
  addDailyUsage(id: string, amount: number): void {
    if (!(amount > 0)) return;
    const db = getDb();
    db.prepare(`UPDATE api_keys SET daily_usage = daily_usage + ?, updated_at = datetime('now') WHERE id = ?`)
      .run(amount, id);
  }
};

// ----------------- MODEL ALIAS REPOSITORY -----------------
export const ModelAliasRepo = {
  upsert(alias: {
    id: string;
    alias_name: string;
    strategy: string;
    targets_json: string;
    description?: string | null;
    endpoint_kind?: string;
    daily_token_cap?: number;
    daily_spend_cap?: number;
    hedging_enabled?: boolean;
    hedged_delay_ms?: number;
    timeout_ms?: number;
    is_active?: boolean;
    search_enabled?: boolean;
    search_provider?: string;
    search_max_results?: number;
    search_max_rounds?: number;
    search_off_notice?: boolean;
    classifier_provider_id?: string | null;
    classifier_model?: string | null;
    tiers_json?: string;
  }): void {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO model_aliases (
        id, alias_name, strategy, targets_json, description, endpoint_kind,
        daily_token_cap, daily_spend_cap, hedging_enabled, hedged_delay_ms, timeout_ms, is_active,
        search_enabled, search_provider, search_max_results, search_max_rounds, search_off_notice,
        classifier_provider_id, classifier_model, tiers_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(alias_name) DO UPDATE SET
        strategy = excluded.strategy,
        targets_json = excluded.targets_json,
        description = excluded.description,
        endpoint_kind = excluded.endpoint_kind,
        daily_token_cap = excluded.daily_token_cap,
        daily_spend_cap = excluded.daily_spend_cap,
        hedging_enabled = excluded.hedging_enabled,
        hedged_delay_ms = excluded.hedged_delay_ms,
        timeout_ms = excluded.timeout_ms,
        is_active = excluded.is_active,
        search_enabled = excluded.search_enabled,
        search_provider = excluded.search_provider,
        search_max_results = excluded.search_max_results,
        search_max_rounds = excluded.search_max_rounds,
        search_off_notice = excluded.search_off_notice,
        classifier_provider_id = excluded.classifier_provider_id,
        classifier_model = excluded.classifier_model,
        tiers_json = excluded.tiers_json,
        updated_at = datetime('now')
    `);
    stmt.run(
      alias.id,
      alias.alias_name,
      alias.strategy,
      alias.targets_json,
      alias.description || null,
      alias.endpoint_kind || 'chat',
      alias.daily_token_cap || 0,
      alias.daily_spend_cap || 0,
      alias.hedging_enabled ? 1 : 0,
      alias.hedged_delay_ms || 500,
      alias.timeout_ms || 30000,
      alias.is_active !== false ? 1 : 0,
      alias.search_enabled ? 1 : 0,
      alias.search_provider || 'duckduckgo',
      alias.search_max_results || 3,
      alias.search_max_rounds || 3,
      alias.search_off_notice ? 1 : 0,
      alias.classifier_provider_id || null,
      alias.classifier_model || null,
      alias.tiers_json || '[]'
    );
  },

  getAll(): ModelAliasRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM model_aliases ORDER BY alias_name ASC`).all() as ModelAliasRecord[];
  },

  getByName(name: string): ModelAliasRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM model_aliases WHERE alias_name = ? AND is_active = 1`).get(name);
    return (row as ModelAliasRecord) || null;
  },

  getById(id: string): ModelAliasRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM model_aliases WHERE id = ?`).get(id);
    return (row as ModelAliasRecord) || null;
  },

  delete(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM model_aliases WHERE id = ?`).run(id);
    return res.changes > 0;
  }
};

// ----------------- GATEWAY KEY REPOSITORY -----------------
export const GatewayKeyRepo = {
  create(key: {
    id: string;
    name: string;
    token_hash: string;
    token_prefix: string;
    token_suffix: string;
    rpm_limit?: number;
    tpm_limit?: number;
    allowed_aliases_json?: string;
    expires_at?: number | null;
  }): void {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO gateway_keys (
        id, name, token_hash, token_prefix, token_suffix, is_active,
        rpm_limit, tpm_limit, allowed_aliases_json, expires_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        token_hash = excluded.token_hash,
        token_prefix = excluded.token_prefix,
        token_suffix = excluded.token_suffix,
        is_active = 1,
        updated_at = datetime('now')
    `);
    stmt.run(
      key.id,
      key.name,
      key.token_hash,
      key.token_prefix,
      key.token_suffix,
      key.rpm_limit || 0,
      key.tpm_limit || 0,
      key.allowed_aliases_json || '["*"]',
      key.expires_at || null
    );
  },

  getAll(): GatewayKeyRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM gateway_keys ORDER BY created_at DESC`).all() as GatewayKeyRecord[];
  },

  getByHash(hash: string): GatewayKeyRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM gateway_keys WHERE token_hash = ? AND is_active = 1`).get(hash);
    return (row as GatewayKeyRecord) || null;
  },

  getById(id: string): GatewayKeyRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM gateway_keys WHERE id = ?`).get(id);
    return (row as GatewayKeyRecord) || null;
  },

  // Rotation replaces the hash in place so scopes, limits and history stay attached to the key.
  rotate(
    id: string,
    token: { token_hash: string; token_prefix: string; token_suffix: string; expires_at: number | null }
  ): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE gateway_keys
      SET token_hash = ?, token_prefix = ?, token_suffix = ?, expires_at = ?, updated_at = datetime('now')
      WHERE id = ? AND is_active = 1
    `).run(token.token_hash, token.token_prefix, token.token_suffix, token.expires_at, id);
    return res.changes > 0;
  },

  // Applies every rotation or none: a partial bulk rotation would leave callers unsure which
  // credentials were replaced, so the whole batch runs in one transaction.
  rotateMany(
    items: Array<{
      id: string;
      token_hash: string;
      token_prefix: string;
      token_suffix: string;
      expires_at: number | null;
    }>
  ): string[] {
    const db = getDb();
    const stmt = db.prepare(`
      UPDATE gateway_keys
      SET token_hash = ?, token_prefix = ?, token_suffix = ?, expires_at = ?, updated_at = datetime('now')
      WHERE id = ? AND is_active = 1
    `);
    const rotateAll = db.transaction((rows: typeof items) => {
      const rotated: string[] = [];
      for (const row of rows) {
        const res = stmt.run(row.token_hash, row.token_prefix, row.token_suffix, row.expires_at, row.id);
        if (res.changes > 0) rotated.push(row.id);
      }
      return rotated;
    });
    return rotateAll(items);
  },

  setExpiry(id: string, expiresAt: number | null): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE gateway_keys SET expires_at = ?, updated_at = datetime('now') WHERE id = ? AND is_active = 1
    `).run(expiresAt, id);
    return res.changes > 0;
  },

  revoke(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`UPDATE gateway_keys SET is_active = 0, updated_at = datetime('now') WHERE id = ?`).run(id);
    return res.changes > 0;
  },

  delete(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM gateway_keys WHERE id = ?`).run(id);
    return res.changes > 0;
  }
};

// ----------------- ADMIN TOKEN REPOSITORY -----------------
export const AdminTokenRepo = {
  // Seeds an env identity without ever resurrecting a rotated or revoked credential.
  //
  // The seed marker records the env hash last seen for the actor. If the env value is unchanged,
  // a restart does nothing: rotation replaced the row's hash, and inserting the env hash again
  // would make the rotated-away token authenticate. A changed env value (new hash) is still
  // seeded, preserving the documented "set a new KEYGATE_ADMIN_TOKEN and restart" recovery.
  seedIfMissing(entry: {
    actor: string;
    token_hash: string;
    token_prefix: string;
    token_suffix: string;
    expires_at: number | null;
  }): void {
    const db = getDb();
    const seed = db
      .prepare(`SELECT token_hash FROM admin_identity_seeds WHERE actor = ?`)
      .get(entry.actor) as { token_hash: string } | undefined;

    if (seed?.token_hash === entry.token_hash) return;

    db.transaction(() => {
      db.prepare(`
        INSERT INTO admin_identity_seeds (actor, token_hash) VALUES (?, ?)
        ON CONFLICT(actor) DO UPDATE SET token_hash = excluded.token_hash, updated_at = datetime('now')
      `).run(entry.actor, entry.token_hash);

      // First run after an upgrade: an existing row for this actor means it was rotated (or
      // revoked) before the marker existed. Record the marker but do not add a second row.
      if (!seed && db.prepare(`SELECT 1 FROM admin_tokens WHERE actor = ?`).get(entry.actor)) return;

      db.prepare(`
        INSERT INTO admin_tokens (id, actor, token_hash, token_prefix, token_suffix, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(token_hash) DO NOTHING
      `).run(crypto.randomUUID(), entry.actor, entry.token_hash, entry.token_prefix, entry.token_suffix, entry.expires_at);
    })();
  },

  create(entry: {
    id: string;
    actor: string;
    token_hash: string;
    token_prefix: string;
    token_suffix: string;
    expires_at: number | null;
  }): void {
    const db = getDb();
    db.prepare(`
      INSERT INTO admin_tokens (id, actor, token_hash, token_prefix, token_suffix, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(entry.id, entry.actor, entry.token_hash, entry.token_prefix, entry.token_suffix, entry.expires_at);
  },

  getAll(): AdminTokenRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM admin_tokens ORDER BY created_at DESC`).all() as AdminTokenRecord[];
  },

  getById(id: string): AdminTokenRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM admin_tokens WHERE id = ?`).get(id);
    return (row as AdminTokenRecord) || null;
  },

  getByHash(hash: string): AdminTokenRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM admin_tokens WHERE token_hash = ? AND is_active = 1`).get(hash);
    return (row as AdminTokenRecord) || null;
  },

  rotate(
    id: string,
    token: { token_hash: string; token_prefix: string; token_suffix: string; expires_at: number | null }
  ): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE admin_tokens
      SET token_hash = ?, token_prefix = ?, token_suffix = ?, expires_at = ?, updated_at = datetime('now')
      WHERE id = ? AND is_active = 1
    `).run(token.token_hash, token.token_prefix, token.token_suffix, token.expires_at, id);
    return res.changes > 0;
  },

  setExpiry(id: string, expiresAt: number | null): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE admin_tokens SET expires_at = ?, updated_at = datetime('now') WHERE id = ? AND is_active = 1
    `).run(expiresAt, id);
    return res.changes > 0;
  },

  revoke(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE admin_tokens SET is_active = 0, updated_at = datetime('now') WHERE id = ?
    `).run(id);
    return res.changes > 0;
  },
};

// ----------------- REQUEST LOGS REPOSITORY -----------------
export const RequestLogRepo = {
  insert(log: RequestLogRecord): void {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO request_logs (
        id, trace_id, gateway_key_id, alias_name, provider_id, key_id, model,
        status, status_code, error_type, latency_ms, prompt_tokens, completion_tokens,
        is_stream, is_hedged, request_snippet, response_snippet,
        endpoint, cost, pool_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      log.id,
      log.trace_id,
      log.gateway_key_id || null,
      log.alias_name || null,
      log.provider_id,
      log.key_id,
      log.model,
      log.status,
      log.status_code,
      log.error_type || null,
      log.latency_ms,
      log.prompt_tokens,
      log.completion_tokens,
      log.is_stream,
      log.is_hedged,
      log.request_snippet || null,
      log.response_snippet || null,
      log.endpoint || 'chat',
      log.cost || 0,
      log.pool_name || null
    );
  },

  // Streaming responses finish after the router has already written its log row,
  // so real usage/cost is backfilled here once the upstream stream is drained.
  // DECISION: The update is scoped to the requesting gateway key: trace ids can be
  // client-supplied, so a shared trace id must never rewrite another key's metering rows.
  finalizeUsage(
    traceId: string,
    promptTokens: number,
    completionTokens: number,
    cost: number,
    gatewayKeyId: string | null = null
  ): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE request_logs
      SET prompt_tokens = ?, completion_tokens = ?, cost = ?
      WHERE trace_id = ? AND gateway_key_id IS ?
    `).run(promptTokens, completionTokens, cost, traceId, gatewayKeyId);
    return res.changes > 0;
  },

  finalizeUsageById(
    id: string,
    promptTokens: number,
    completionTokens: number,
    cost: number
  ): boolean {
    const db = getDb();
    const res = db.prepare(`
      UPDATE request_logs
      SET prompt_tokens = ?, completion_tokens = ?, cost = ?
      WHERE id = ?
    `).run(promptTokens, completionTokens, cost, id);
    return res.changes > 0;
  },

  getSpendByKeyToday(keyId: string): number {
    const db = getDb();
    const row = db.prepare(`
      SELECT COALESCE(SUM(cost), 0) AS spend
      FROM request_logs
      WHERE key_id = ? AND created_at >= datetime('now', 'start of day')
    `).get(keyId) as { spend?: number } | undefined;
    return row?.spend || 0;
  },

  getUsageTodayByPool(aliasName: string): { tokens: number; spend: number } {
    const db = getDb();
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
        COALESCE(SUM(cost), 0) AS spend
      FROM request_logs
      WHERE alias_name = ? AND created_at >= datetime('now', 'start of day')
    `).get(aliasName) as { tokens?: number; spend?: number } | undefined;
    return { tokens: row?.tokens || 0, spend: row?.spend || 0 };
  },

  getUsageTodayByGatewayKey(gatewayKeyId: string): { tokens: number; spend: number; requests: number } {
    const db = getDb();
    const row = db.prepare(`
      SELECT
        COUNT(*) AS requests,
        COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
        COALESCE(SUM(cost), 0) AS spend
      FROM request_logs
      WHERE gateway_key_id = ? AND created_at >= datetime('now', 'start of day')
    `).get(gatewayKeyId) as { requests?: number; tokens?: number; spend?: number } | undefined;
    return { requests: row?.requests || 0, tokens: row?.tokens || 0, spend: row?.spend || 0 };
  },

  getSpendTodayTotal(): number {
    const db = getDb();
    const row = db.prepare(`
      SELECT COALESCE(SUM(cost), 0) AS spend
      FROM request_logs
      WHERE created_at >= datetime('now', 'start of day')
    `).get() as { spend?: number } | undefined;
    return row?.spend || 0;
  },

  getPoolUsageTodayAll(): Array<{ pool: string; tokens: number; spend: number; requests: number }> {
    const db = getDb();
    return db.prepare(`
      SELECT
        COALESCE(alias_name, model) AS pool,
        COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
        COALESCE(SUM(cost), 0) AS spend,
        COUNT(*) AS requests
      FROM request_logs
      WHERE created_at >= datetime('now', 'start of day')
        AND COALESCE(alias_name, model, '') != ''
      GROUP BY COALESCE(alias_name, model)
      ORDER BY spend DESC
    `).all() as Array<{ pool: string; tokens: number; spend: number; requests: number }>;
  },

  getRecent(limit: number = 100, filters?: { status?: string; provider_id?: string; model?: string; endpoint?: string }): RequestLogRecord[] {
    const db = getDb();
    let query = `SELECT * FROM request_logs WHERE 1=1`;
    const params: Array<string | number> = [];

    if (filters?.status) {
      query += ` AND status = ?`;
      params.push(filters.status);
    }
    if (filters?.provider_id) {
      query += ` AND provider_id = ?`;
      params.push(filters.provider_id);
    }
    if (filters?.model) {
      query += ` AND model LIKE ?`;
      params.push(`%${filters.model}%`);
    }
    if (filters?.endpoint) {
      query += ` AND endpoint = ?`;
      params.push(filters.endpoint);
    }

    query += ` ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    return db.prepare(query).all(...params) as RequestLogRecord[];
  },

  // DECISION: Automatically prune logs older than 30 days to honor the 30-day retention constraint.
  purgeOldLogs(retentionDays: number = 30): number {
    const db = getDb();
    const res = db.prepare(`
      DELETE FROM request_logs 
      WHERE created_at < datetime('now', '-' || ? || ' days')
    `).run(retentionDays);
    return res.changes;
  },

  getStatsSummary(): {
    totalRequests: number;
    successRequests: number;
    errorRequests: number;
    avgLatencyMs: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
  } {
    const db = getDb();
    const row = db.prepare(`
      SELECT 
        COUNT(*) as totalRequests,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successRequests,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errorRequests,
        AVG(latency_ms) as avgLatencyMs,
        SUM(prompt_tokens) as totalPromptTokens,
        SUM(completion_tokens) as totalCompletionTokens
      FROM request_logs
      WHERE created_at >= datetime('now', '-24 hours')
    `).get() as StatsRow | undefined;

    return {
      totalRequests: row?.totalRequests || 0,
      successRequests: row?.successRequests || 0,
      errorRequests: row?.errorRequests || 0,
      avgLatencyMs: Math.round(row?.avgLatencyMs || 0),
      totalPromptTokens: row?.totalPromptTokens || 0,
      totalCompletionTokens: row?.totalCompletionTokens || 0,
    };
  }
};

// ----------------- CHAT HISTORY REPOSITORY -----------------
// Only message text is retained (never request bodies/headers), so history is safe to render.
const CHAT_HISTORY_CAP_PER_POOL = 200;

export const ChatHistoryRepo = {
  add(entry: {
    id: string;
    trace_id: string;
    pool_name: string;
    provider_id: string;
    key_id: string;
    model: string;
    role: 'user' | 'assistant';
    content: string | null;
    prompt_tokens?: number;
    completion_tokens?: number;
    is_stream?: boolean;
  }): void {
    const db = getDb();
    db.prepare(`
      INSERT INTO chat_history (
        id, trace_id, pool_name, provider_id, key_id, model, role, content,
        prompt_tokens, completion_tokens, is_stream, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.trace_id,
      entry.pool_name,
      entry.provider_id,
      entry.key_id,
      entry.model,
      entry.role,
      entry.content || null,
      entry.prompt_tokens || 0,
      entry.completion_tokens || 0,
      entry.is_stream ? 1 : 0,
      new Date().toISOString()
    );
    this.capPool(entry.pool_name);
  },

  // Keep the most recent N exchanges per pool so a chatty pool cannot grow unbounded.
  capPool(poolName: string, max: number = CHAT_HISTORY_CAP_PER_POOL): void {
    const db = getDb();
    db.prepare(`
      DELETE FROM chat_history
      WHERE pool_name = ? AND id NOT IN (
        SELECT id FROM chat_history
        WHERE pool_name = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
    `).run(poolName, poolName, max);
  },

  getByPool(poolName: string | undefined, limit: number = 100): ChatHistoryRecord[] {
    const db = getDb();
    if (poolName) {
      return db
        .prepare(`SELECT * FROM chat_history WHERE pool_name = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(poolName, limit) as ChatHistoryRecord[];
    }
    return db
      .prepare(`SELECT * FROM chat_history ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(limit) as ChatHistoryRecord[];
  },

  getPools(): Array<{ pool_name: string; count: number }> {
    const db = getDb();
    return db.prepare(`
      SELECT pool_name, COUNT(*) AS count
      FROM chat_history
      GROUP BY pool_name
      ORDER BY pool_name ASC
    `).all() as Array<{ pool_name: string; count: number }>;
  },

  getByTrace(traceId: string): ChatHistoryRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM chat_history WHERE trace_id = ? ORDER BY created_at ASC, role ASC`).all(traceId) as ChatHistoryRecord[];
  },

  getById(id: string): ChatHistoryRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM chat_history WHERE id = ?`).get(id);
    return (row as ChatHistoryRecord) || null;
  },

  deleteById(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM chat_history WHERE id = ?`).run(id);
    return res.changes > 0;
  },

  deleteByPool(poolName: string): number {
    const db = getDb();
    return db.prepare(`DELETE FROM chat_history WHERE pool_name = ?`).run(poolName).changes;
  },

  clearAll(): number {
    const db = getDb();
    return db.prepare(`DELETE FROM chat_history`).run().changes;
  },

  purgeOlderThan(retentionDays: number): number {
    const db = getDb();
    return db.prepare(`DELETE FROM chat_history WHERE created_at < datetime('now', '-' || ? || ' days')`).run(retentionDays).changes;
  }
};

// ----------------- ADMIN AUDIT REPOSITORY -----------------
// Append-only by design: entries are never updated or deleted by the application. Request bodies
// are deliberately not stored — an admin mutation can carry an upstream API key.
export const AdminAuditRepo = {
  record(entry: {
    actor: string;
    adminTokenId?: string;
    method: string;
    path: string;
    statusCode: number;
    clientIp?: string;
  }): void {
    const db = getDb();
    db.prepare(`
      INSERT INTO admin_audit (id, actor, admin_token_id, method, path, status_code, client_ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      entry.actor,
      entry.adminTokenId ?? null,
      entry.method,
      entry.path,
      entry.statusCode,
      entry.clientIp ?? null,
      new Date().toISOString()
    );
  },

  getRecent(limit: number = 100, actor?: string): AdminAuditRecord[] {
    const db = getDb();
    if (actor) {
      return db
        .prepare(`SELECT * FROM admin_audit WHERE actor = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(actor, limit) as AdminAuditRecord[];
    }
    return db
      .prepare(`SELECT * FROM admin_audit ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(limit) as AdminAuditRecord[];
  }
};

// ----------------- MODEL PRICING REPOSITORY -----------------
export const PricingRepo = {
  upsert(row: {
    id?: string;
    provider_id: string;
    model: string;
    input_per_mtok: number;
    output_per_mtok: number;
  }): string {
    const db = getDb();
    const id = row.id || crypto.randomUUID();
    const stmt = db.prepare(`
      INSERT INTO model_pricing (id, provider_id, model, input_per_mtok, output_per_mtok, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(provider_id, model) DO UPDATE SET
        input_per_mtok = excluded.input_per_mtok,
        output_per_mtok = excluded.output_per_mtok,
        updated_at = datetime('now')
    `);
    stmt.run(id, row.provider_id, row.model, row.input_per_mtok, row.output_per_mtok);
    return id;
  },

  getAll(): ModelPricingRecord[] {
    const db = getDb();
    return db.prepare(`SELECT * FROM model_pricing ORDER BY provider_id ASC, model ASC`).all() as ModelPricingRecord[];
  },

  // Resolve the most specific pricing row: exact pair, then provider wildcard,
  // then model wildcard, then the global fallback. Single indexed query per request.
  findBest(providerId: string, model: string): ModelPricingRecord | null {
    const db = getDb();
    const row = db.prepare(`
      SELECT * FROM model_pricing
      WHERE (provider_id = ? AND model = ?)
         OR (provider_id = ? AND model = '*')
         OR (provider_id = '*' AND model = ?)
         OR (provider_id = '*' AND model = '*')
      ORDER BY
        CASE
          WHEN provider_id = ? AND model = ? THEN 0
          WHEN provider_id = ? AND model = '*' THEN 1
          WHEN provider_id = '*' AND model = ? THEN 2
          ELSE 3
        END
      LIMIT 1
    `).get(providerId, model, providerId, model, providerId, model, providerId, model) as
      | ModelPricingRecord
      | undefined;
    return row || null;
  },

  delete(id: string): boolean {
    const db = getDb();
    const res = db.prepare(`DELETE FROM model_pricing WHERE id = ?`).run(id);
    return res.changes > 0;
  }
};

// ----------------- STICKY ROUTE REPOSITORY -----------------
export const StickyRouteRepo = {
  record(route: {
    resource_id: string;
    pool_name: string | null;
    endpoint: string;
    provider_id: string;
    key_id: string;
  }): void {
    const db = getDb();
    db.prepare(`
      INSERT INTO sticky_routes (resource_id, pool_name, endpoint, provider_id, key_id, created_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(resource_id) DO UPDATE SET
        pool_name = excluded.pool_name,
        endpoint = excluded.endpoint,
        provider_id = excluded.provider_id,
        key_id = excluded.key_id
    `).run(route.resource_id, route.pool_name, route.endpoint, route.provider_id, route.key_id);
  },

  get(resourceId: string): StickyRouteRecord | null {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM sticky_routes WHERE resource_id = ?`).get(resourceId);
    return (row as StickyRouteRecord) || null;
  },

  // DECISION: Sticky routes expire with the same retention window as request logs; an expired
  // batch/file simply falls back to normal pool routing and may 404 upstream.
  purgeOlderThan(retentionDays: number = 30): number {
    const db = getDb();
    const res = db.prepare(`
      DELETE FROM sticky_routes WHERE created_at < datetime('now', '-' || ? || ' days')
    `).run(retentionDays);
    return res.changes;
  }
};
