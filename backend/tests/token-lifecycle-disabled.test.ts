import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CONFIG } from '../src/config.js';
import { buildServer } from '../src/server.js';

const ADMIN = CONFIG.adminToken;
const adminHeaders = { authorization: `Bearer ${ADMIN}` };

describe('token lifecycle disabled by default', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    CONFIG.tokenLifecycle.enabled = false;
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('keeps the existing admin token working', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/audit', headers: adminHeaders });
    expect(res.statusCode).toBe(200);
  });

  it('refuses admin token management endpoints', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { actor: 'ci' },
    });
    expect(created.statusCode).toBe(403);
    expect((created.json() as { error: string }).error).toMatch(/disabled/i);
  });

  it('refuses gateway key rotation and expiry endpoints', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { name: 'disabled-mode-key' },
    });
    expect(created.statusCode).toBe(200);
    const { id, token } = created.json() as { id: string; token: string };

    const listed = await app.inject({ method: 'GET', url: '/api/gateway-keys', headers: adminHeaders });
    const row = (listed.json() as Array<{ id: string; expires_at: number | null }>).find((key) => key.id === id);
    expect(row?.expires_at).toBeNull();

    const rotate = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${id}/rotate`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: {},
    });
    expect(rotate.statusCode).toBe(403);

    const expiry = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${id}/expiry`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { expires_in_days: 1 },
    });
    expect(expiry.statusCode).toBe(403);

    // The existing token and revocation surface are unchanged.
    expect(
      (await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${token}` } }))
        .statusCode
    ).toBe(200);
    expect(
      (await app.inject({ method: 'POST', url: `/api/gateway-keys/${id}/revoke`, headers: adminHeaders }))
        .statusCode
    ).toBe(200);
  });
});
