import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { CONFIG } from '../src/config.js';
import { buildServer } from '../src/server.js';
import {
  AdminTokenRepo,
  ApiKeyRepo,
  ChatHistoryRepo,
  GatewayKeyRepo,
  PricingRepo,
  ProviderRepo,
  getDb,
} from '../src/db/index.js';
import { listPreMigrationSnapshots } from '../src/db/backup.js';
import { encryptSecret, hashToken } from '../src/crypto.js';

const adminHeaders = { authorization: `Bearer ${CONFIG.adminToken}` };
const ids = {
  provider: 'snap-cred-provider',
  apiKey: 'snap-cred-api-key',
  gatewayRevoke: 'snap-cred-gateway-revoke',
  gatewayRotate: 'snap-cred-gateway-rotate',
  gatewayBulkA: 'snap-cred-gateway-bulk-a',
  gatewayBulkB: 'snap-cred-gateway-bulk-b',
  adminRevoke: 'snap-cred-admin-revoke',
  adminRotate: 'snap-cred-admin-rotate',
  adminSelf: 'snap-cred-admin-self',
  pricing: 'snap-cred-pricing',
  historySingle: 'snap-cred-history-single',
  historyPoolA: 'snap-cred-history-pool-a',
  historyPoolB: 'snap-cred-history-pool-b',
  historyClear: 'snap-cred-history-clear',
};

function snapshotCount(): number {
  return listPreMigrationSnapshots(CONFIG.dbPath).length;
}

function newestSnapshot(): string {
  const snapshots = listPreMigrationSnapshots(CONFIG.dbPath);
  return path.join(path.dirname(CONFIG.dbPath), snapshots[snapshots.length - 1]!);
}

function snapshotValue(
  file: string,
  table: string,
  id: string,
  column: string
): string | number | null {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare(`SELECT "${column}" AS value FROM "${table}" WHERE id = ?`)
      .get(id) as { value: string | number | null } | undefined;
    return row?.value ?? null;
  } finally {
    db.close();
  }
}

function gatewayKey(id: string, name: string, rawToken: string): void {
  GatewayKeyRepo.create({
    id,
    name,
    token_hash: hashToken(rawToken),
    token_prefix: rawToken.slice(0, 8),
    token_suffix: rawToken.slice(-4),
    expires_at: null,
  });
}

function adminToken(id: string, actor: string, rawToken: string): void {
  AdminTokenRepo.create({
    id,
    actor,
    token_hash: hashToken(rawToken),
    token_prefix: rawToken.slice(0, 8),
    token_suffix: rawToken.slice(-4),
    expires_at: null,
  });
}

function history(id: string, pool: string): void {
  ChatHistoryRepo.add({
    id,
    trace_id: `trace-${id}`,
    pool_name: pool,
    provider_id: 'test-provider',
    key_id: 'test-key',
    model: 'test-model',
    role: 'user',
    content: 'snapshot me',
  });
}

describe('credential and data destruction takes a rollback snapshot first', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    CONFIG.tokenLifecycle.enabled = true;
    CONFIG.tokenLifecycle.defaultTtlDays = 30;
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    for (const name of listPreMigrationSnapshots(CONFIG.dbPath)) {
      fs.rmSync(path.join(path.dirname(CONFIG.dbPath), name), { force: true });
    }
  });

  it('snapshots an upstream API key before deleting it', async () => {
    ProviderRepo.create({
      id: ids.provider,
      name: 'Snapshot Credential Provider',
      spec_yaml: 'name: snap-cred',
    });
    const sealed = encryptSecret('sk-snapshot-delete');
    ApiKeyRepo.create({
      id: ids.apiKey,
      provider_id: ids.provider,
      key_name: 'snapshot delete',
      encrypted_key: sealed.encrypted,
      iv: sealed.iv,
      tag: sealed.tag,
      key_prefix: 'sk-snap',
      key_suffix: 'lete',
    });
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/keys/${ids.apiKey}`,
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(ApiKeyRepo.getById(ids.apiKey)).toBeNull();
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'api_keys', ids.apiKey, 'encrypted_key')).toBe(
      sealed.encrypted
    );
  });

  it('snapshots a gateway key before revoking it', async () => {
    gatewayKey(ids.gatewayRevoke, 'revoke me', 'kg-live_snapshot_revoke');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${ids.gatewayRevoke}/revoke`,
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(GatewayKeyRepo.getById(ids.gatewayRevoke)?.is_active).toBe(0);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'gateway_keys', ids.gatewayRevoke, 'is_active')).toBe(1);
  });

  it('snapshots a gateway key before rotating it', async () => {
    const oldHash = hashToken('kg-live_snapshot_rotate');
    gatewayKey(ids.gatewayRotate, 'rotate me', 'kg-live_snapshot_rotate');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${ids.gatewayRotate}/rotate`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { success: boolean; token: string };
    expect(body.success).toBe(true);
    expect(GatewayKeyRepo.getById(ids.gatewayRotate)?.token_hash).not.toBe(oldHash);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'gateway_keys', ids.gatewayRotate, 'token_hash')).toBe(
      oldHash
    );
  });

  it('snapshots once before a bulk gateway-key rotation', async () => {
    const hashA = hashToken('kg-live_snapshot_bulk_a');
    const hashB = hashToken('kg-live_snapshot_bulk_b');
    gatewayKey(ids.gatewayBulkA, 'bulk a', 'kg-live_snapshot_bulk_a');
    gatewayKey(ids.gatewayBulkB, 'bulk b', 'kg-live_snapshot_bulk_b');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys/bulk-rotate',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { ids: [ids.gatewayBulkA, ids.gatewayBulkB, 'missing-key'] },
    });

    expect(res.statusCode).toBe(200);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    const snapshot = newestSnapshot();
    expect(snapshotValue(snapshot, 'gateway_keys', ids.gatewayBulkA, 'token_hash')).toBe(hashA);
    expect(snapshotValue(snapshot, 'gateway_keys', ids.gatewayBulkB, 'token_hash')).toBe(hashB);
  });

  it('snapshots an admin token before revoking it', async () => {
    adminToken(ids.adminRevoke, 'snap-revoke', 'kg-admin_snapshot_revoke');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'POST',
      url: `/api/admin-tokens/${ids.adminRevoke}/revoke`,
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(AdminTokenRepo.getById(ids.adminRevoke)?.is_active).toBe(0);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'admin_tokens', ids.adminRevoke, 'is_active')).toBe(1);
  });

  it('snapshots an admin token before rotating it', async () => {
    const oldHash = hashToken('kg-admin_snapshot_rotate');
    adminToken(ids.adminRotate, 'snap-rotate', 'kg-admin_snapshot_rotate');
    const previous = CONFIG.tokenLifecycle.allowCrossActorAdmin;
    CONFIG.tokenLifecycle.allowCrossActorAdmin = true;
    const before = snapshotCount();

    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/admin-tokens/${ids.adminRotate}/rotate`,
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        payload: {},
      });

      expect(res.statusCode).toBe(200);
      expect(AdminTokenRepo.getById(ids.adminRotate)?.token_hash).not.toBe(oldHash);
      expect(snapshotCount()).toBe(Math.min(before + 1, 3));
      expect(snapshotValue(newestSnapshot(), 'admin_tokens', ids.adminRotate, 'token_hash')).toBe(
        oldHash
      );
    } finally {
      CONFIG.tokenLifecycle.allowCrossActorAdmin = previous;
    }
  });

  it('snapshots before an admin self-rotation', async () => {
    const raw = 'kg-admin_snapshot_self';
    const oldHash = hashToken(raw);
    adminToken(ids.adminSelf, 'snap-self', raw);
    const before = snapshotCount();

    const res = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens/self/rotate',
      headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(AdminTokenRepo.getById(ids.adminSelf)?.token_hash).not.toBe(oldHash);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'admin_tokens', ids.adminSelf, 'token_hash')).toBe(
      oldHash
    );
  });

  it('snapshots pricing before deleting a row', async () => {
    const id = PricingRepo.upsert({
      id: ids.pricing,
      provider_id: 'snap-provider',
      model: 'snap-model',
      input_per_mtok: 1,
      output_per_mtok: 2,
    });
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/pricing/${id}`,
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'model_pricing', id, 'model')).toBe('snap-model');
  });

  it('snapshots a single chat-history row before deleting it', async () => {
    history(ids.historySingle, 'snap-pool');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/history/${ids.historySingle}`,
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'chat_history', ids.historySingle, 'content')).toBe(
      'snapshot me'
    );
  });

  it('snapshots before clearing a chat-history pool', async () => {
    history(ids.historyPoolA, 'snap-clear-pool');
    history(ids.historyPoolB, 'snap-clear-pool');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/history?pool=snap-clear-pool',
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    const snapshot = newestSnapshot();
    expect(snapshotValue(snapshot, 'chat_history', ids.historyPoolA, 'content')).toBe('snapshot me');
    expect(snapshotValue(snapshot, 'chat_history', ids.historyPoolB, 'content')).toBe('snapshot me');
  });

  it('snapshots before clearing all chat history', async () => {
    history(ids.historyClear, 'snap-clear-all');
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/history',
      headers: adminHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(snapshotValue(newestSnapshot(), 'chat_history', ids.historyClear, 'content')).toBe(
      'snapshot me'
    );
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM chat_history').get()).toEqual({ c: 0 });
  });
});
