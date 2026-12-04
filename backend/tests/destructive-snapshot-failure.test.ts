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
import { GatewayKeyRepo, ModelAliasRepo, ProviderRepo } from '../src/db/index.js';
import { generateGatewayToken } from '../src/crypto.js';

const deleteHeaders = { authorization: `Bearer ${process.env.KEYGATE_ADMIN_TOKEN as string}` };

describe('destructive deletes fail closed without a snapshot', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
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
});
