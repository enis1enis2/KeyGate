import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Simulate a full disk / unwritable snapshot directory for every destructive route in this file.
// The mock must preserve the real helpers used to set up and inspect rows.
vi.mock('../src/db/backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/backup.js')>();
  return {
    ...actual,
    snapshotBeforeDestructive: () => {
      throw new Error('simulated snapshot failure: disk full');
    },
  };
});

import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import {
  AdminTokenRepo,
  ApiKeyRepo,
  ChatHistoryRepo,
  GatewayKeyRepo,
  ModelAliasRepo,
  PricingRepo,
  ProviderRepo,
} from '../src/db/index.js';
import { CONFIG } from '../src/config.js';
import { encryptSecret, generateGatewayToken, hashToken } from '../src/crypto.js';

const deleteHeaders = { authorization: `Bearer ${process.env.KEYGATE_ADMIN_TOKEN as string}` };

describe('destructive deletes fail closed without a snapshot', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    CONFIG.tokenLifecycle.enabled = true;
    app = await buildServer();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('keeps a provider when the pre-delete snapshot fails', async () => {
    ProviderRepo.create({ id: 'fail-closed-provider', name: 'Fail Closed', spec_yaml: 'name: fail-closed' });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/providers/fail-closed-provider',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(ProviderRepo.getById('fail-closed-provider')).not.toBeNull();
  });

  it('keeps an alias when the pre-delete snapshot fails', async () => {
    ModelAliasRepo.upsert({
      id: 'fail-closed-alias',
      alias_name: 'fail-closed-alias',
      strategy: 'weighted-by-health',
      targets_json: '[]',
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/aliases/fail-closed-alias',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(ModelAliasRepo.getById('fail-closed-alias')).not.toBeNull();
  });

  it('keeps a gateway key when the pre-delete snapshot fails', async () => {
    const token = generateGatewayToken('kg-fail');
    GatewayKeyRepo.create({
      id: 'fail-closed-gateway-key',
      name: 'Fail closed gateway key',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/gateway-keys/fail-closed-gateway-key',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(GatewayKeyRepo.getById('fail-closed-gateway-key')).not.toBeNull();
  });

  it('keeps an upstream API key when the pre-delete snapshot fails', async () => {
    ProviderRepo.create({
      id: 'fail-closed-key-provider',
      name: 'Fail Closed Key Provider',
      spec_yaml: 'name: fail-closed-key',
    });
    const sealed = encryptSecret('sk-fail-closed-delete');
    ApiKeyRepo.create({
      id: 'fail-closed-api-key',
      provider_id: 'fail-closed-key-provider',
      key_name: 'fail closed',
      encrypted_key: sealed.encrypted,
      iv: sealed.iv,
      tag: sealed.tag,
      key_prefix: 'sk-fail',
      key_suffix: 'osed',
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/keys/fail-closed-api-key',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(ApiKeyRepo.getById('fail-closed-api-key')?.encrypted_key).toBe(sealed.encrypted);
  });

  it('keeps a gateway key active when the pre-revoke snapshot fails', async () => {
    const token = generateGatewayToken('kg-fail-revoke');
    GatewayKeyRepo.create({
      id: 'fail-closed-gateway-revoke',
      name: 'Fail closed revoke',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys/fail-closed-gateway-revoke/revoke',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(GatewayKeyRepo.getById('fail-closed-gateway-revoke')?.is_active).toBe(1);
  });

  it('keeps a gateway key credential when the pre-rotate snapshot fails', async () => {
    const token = generateGatewayToken('kg-fail-rotate');
    GatewayKeyRepo.create({
      id: 'fail-closed-gateway-rotate',
      name: 'Fail closed rotate',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys/fail-closed-gateway-rotate/rotate',
      headers: { ...deleteHeaders, 'content-type': 'application/json' },
      payload: {},
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(GatewayKeyRepo.getById('fail-closed-gateway-rotate')?.token_hash).toBe(token.tokenHash);
  });

  it('keeps every credential when a bulk rotation has no snapshot', async () => {
    const first = generateGatewayToken('kg-fail-bulk-a');
    const second = generateGatewayToken('kg-fail-bulk-b');
    for (const [id, token] of [
      ['fail-closed-bulk-a', first],
      ['fail-closed-bulk-b', second],
    ] as const) {
      GatewayKeyRepo.create({
        id,
        name: id,
        token_hash: token.tokenHash,
        token_prefix: token.tokenPrefix,
        token_suffix: token.tokenSuffix,
      });
    }

    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys/bulk-rotate',
      headers: { ...deleteHeaders, 'content-type': 'application/json' },
      payload: { ids: ['fail-closed-bulk-a', 'fail-closed-bulk-b'] },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(GatewayKeyRepo.getById('fail-closed-bulk-a')?.token_hash).toBe(first.tokenHash);
    expect(GatewayKeyRepo.getById('fail-closed-bulk-b')?.token_hash).toBe(second.tokenHash);
  });

  it('keeps an admin token active when the pre-revoke snapshot fails', async () => {
    AdminTokenRepo.create({
      id: 'fail-closed-admin-revoke',
      actor: 'fail-revoke',
      token_hash: hashToken('kg-admin_fail_revoke'),
      token_prefix: 'kg-admin',
      token_suffix: 'voke',
      expires_at: null,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens/fail-closed-admin-revoke/revoke',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(AdminTokenRepo.getById('fail-closed-admin-revoke')?.is_active).toBe(1);
  });

  it('keeps an admin credential when the pre-rotate snapshot fails', async () => {
    const oldHash = hashToken('kg-admin_fail_rotate');
    AdminTokenRepo.create({
      id: 'fail-closed-admin-rotate',
      actor: 'fail-rotate',
      token_hash: oldHash,
      token_prefix: 'kg-admin',
      token_suffix: 'tate',
      expires_at: null,
    });
    const previous = CONFIG.tokenLifecycle.allowCrossActorAdmin;
    CONFIG.tokenLifecycle.allowCrossActorAdmin = true;

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin-tokens/fail-closed-admin-rotate/rotate',
        headers: { ...deleteHeaders, 'content-type': 'application/json' },
        payload: {},
      });

      expect(res.statusCode).toBe(500);
      expect(res.json().error).toMatch(/snapshot/i);
      expect(AdminTokenRepo.getById('fail-closed-admin-rotate')?.token_hash).toBe(oldHash);
    } finally {
      CONFIG.tokenLifecycle.allowCrossActorAdmin = previous;
    }
  });

  it('keeps a pricing row when the pre-delete snapshot fails', async () => {
    const id = PricingRepo.upsert({
      id: 'fail-closed-pricing',
      provider_id: 'fail-closed-provider',
      model: 'fail-closed-model',
      input_per_mtok: 1,
      output_per_mtok: 2,
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/pricing/${id}`,
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(PricingRepo.getAll().some((row) => row.id === id)).toBe(true);
  });

  it('keeps a chat-history row when the pre-delete snapshot fails', async () => {
    ChatHistoryRepo.add({
      id: 'fail-closed-history',
      trace_id: 'trace-fail-closed',
      pool_name: 'fail-closed-pool',
      provider_id: 'fail-closed-provider',
      key_id: 'fail-closed-key',
      model: 'fail-closed-model',
      role: 'user',
      content: 'keep me',
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/history/fail-closed-history',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(ChatHistoryRepo.getById('fail-closed-history')?.content).toBe('keep me');
  });

  it('keeps chat history when a pool clear has no snapshot', async () => {
    ChatHistoryRepo.add({
      id: 'fail-closed-pool-history',
      trace_id: 'trace-fail-closed-pool',
      pool_name: 'fail-closed-clear-pool',
      provider_id: 'fail-closed-provider',
      key_id: 'fail-closed-key',
      model: 'fail-closed-model',
      role: 'user',
      content: 'keep pool',
    });

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/history?pool=fail-closed-clear-pool',
      headers: deleteHeaders,
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/snapshot/i);
    expect(ChatHistoryRepo.getByPool('fail-closed-clear-pool', 10)).toHaveLength(1);
  });

});
