import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { CONFIG } from '../src/config.js';
import { ApiKeyRepo, GatewayKeyRepo, ModelAliasRepo, ProviderRepo } from '../src/db/index.js';
import { listPreMigrationSnapshots } from '../src/db/backup.js';
import { encryptSecret, generateGatewayToken } from '../src/crypto.js';
import { rotateMasterKey } from '../src/reencrypt.js';

const ADMIN_TOKEN = process.env.KEYGATE_ADMIN_TOKEN as string;
// DELETE requests carry no body, so sending a JSON content-type makes Fastify reject them.
const deleteHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` };

function snapshotCount(): number {
  return listPreMigrationSnapshots(CONFIG.dbPath).length;
}

function newestSnapshotPath(): string {
  const snapshots = listPreMigrationSnapshots(CONFIG.dbPath);
  return path.join(path.dirname(CONFIG.dbPath), snapshots[snapshots.length - 1]!);
}

function snapshotHasRow(file: string, table: string, id: string): boolean {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return Boolean(db.prepare(`SELECT 1 FROM "${table}" WHERE id = ?`).get(id));
  } finally {
    db.close();
  }
}

describe('destructive admin operations keep a rollback snapshot', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    if (app) await app.close();
    // The global test setup removes the database file, not the snapshots next to it.
    for (const name of listPreMigrationSnapshots(CONFIG.dbPath)) {
      fs.rmSync(path.join(path.dirname(CONFIG.dbPath), name), { force: true });
    }
  });

  it('snapshots a provider before deleting it', async () => {
    ProviderRepo.create({ id: 'snap-provider', name: 'Snap Provider', spec_yaml: 'name: snap' });
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/providers/snap-provider',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    // snapshotBeforeMigration keeps the newest three, so the count can cap instead of grow.
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(ProviderRepo.getById('snap-provider')).toBeNull();
    expect(snapshotHasRow(newestSnapshotPath(), 'providers', 'snap-provider')).toBe(true);
  });

  it('snapshots an alias before deleting it', async () => {
    ModelAliasRepo.upsert({
      id: 'snap-alias',
      alias_name: 'snap-alias',
      strategy: 'weighted-by-health',
      targets_json: '[]',
    });
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/aliases/snap-alias',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(ModelAliasRepo.getById('snap-alias')).toBeNull();
    expect(snapshotHasRow(newestSnapshotPath(), 'model_aliases', 'snap-alias')).toBe(true);
  });

  it('snapshots a gateway key before deleting it', async () => {
    const token = generateGatewayToken('kg-snap');
    GatewayKeyRepo.create({
      id: 'snap-gateway-key',
      name: 'Snap gateway key',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
    });
    const before = snapshotCount();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/gateway-keys/snap-gateway-key',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(GatewayKeyRepo.getById('snap-gateway-key')).toBeNull();
    expect(snapshotHasRow(newestSnapshotPath(), 'gateway_keys', 'snap-gateway-key')).toBe(true);
  });

  it('does not snapshot a delete that matches no row', async () => {
    const before = snapshotCount();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/providers/does-not-exist',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: false });
    expect(snapshotCount()).toBe(before);
  });

  it('snapshots before a master-key rotation', () => {
    ProviderRepo.create({ id: 'snap-rotation-provider', name: 'Rotation Provider', spec_yaml: 'name: rotation' });
    const sealed = encryptSecret('sk-rotation-test');
    ApiKeyRepo.create({
      id: 'snap-rotation-key',
      provider_id: 'snap-rotation-provider',
      key_name: 'rotation key',
      encrypted_key: sealed.encrypted,
      iv: sealed.iv,
      tag: sealed.tag,
      key_prefix: 'sk-rota',
      key_suffix: 'test',
    });
    const before = snapshotCount();

    const result = rotateMasterKey();

    expect(fs.existsSync(result.snapshot)).toBe(true);
    expect(snapshotCount()).toBe(Math.min(before + 1, 3));
    expect(result.examined).toBeGreaterThanOrEqual(1);
    expect(snapshotHasRow(result.snapshot, 'api_keys', 'snap-rotation-key')).toBe(true);
  });
});
