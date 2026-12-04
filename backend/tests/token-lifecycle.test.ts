import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CONFIG } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { AdminAuditRepo, AdminTokenRepo, GatewayKeyRepo } from '../src/db/index.js';
import { hashToken } from '../src/crypto.js';

const ADMIN = CONFIG.adminToken;
const adminHeaders = { authorization: `Bearer ${ADMIN}` };

describe('token lifecycle enabled', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    CONFIG.tokenLifecycle.enabled = true;
    CONFIG.tokenLifecycle.defaultTtlDays = 30;
    // Simulate a row seeded by an older build, which gave env identities a TTL. The first
    // authenticated request seeds markers and must clear this deadline (D-11).
    AdminTokenRepo.create({
      id: 'legacy-env-owner',
      actor: 'owner',
      token_hash: hashToken(ADMIN),
      token_prefix: ADMIN.slice(0, 8),
      token_suffix: ADMIN.slice(-4),
      expires_at: Date.now() + 7 * 86_400_000,
    });
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('seeds env admin identities into the managed list', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin-tokens', headers: adminHeaders });
    expect(res.statusCode).toBe(200);

    const rows = res.json() as Array<{
      actor: string;
      is_active: boolean;
      token_hash?: string;
      expires_at: number | null;
    }>;
    const owner = rows.find((row) => row.actor === 'owner');
    expect(owner?.is_active).toBe(true);
    // Env identities are recovery credentials and never expire; only minted tokens get a TTL.
    expect(owner?.expires_at).toBeNull();
    expect(owner?.token_hash).toBeUndefined();
  });

  it('refuses to create a second live token for an existing actor', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { actor: 'owner' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('creates, uses, rotates, expires and revokes an admin token', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { actor: 'ci', expires_in_days: 2 },
    });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as { id: string; token: string; expires_at: number | null };
    expect(createdBody.token).toMatch(/^kg-admin_/);
    expect(createdBody.expires_at).toBeGreaterThan(Date.now());

    const asCi = { authorization: `Bearer ${createdBody.token}` };
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: asCi })).statusCode).toBe(200);

    // Another actor's credential may not be rotated by default: that would break attribution.
    const crossActor = await app.inject({
      method: 'POST',
      url: `/api/admin-tokens/${createdBody.id}/rotate`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: {},
    });
    expect(crossActor.statusCode).toBe(403);

    const rotated = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens/self/rotate',
      headers: { ...asCi, 'content-type': 'application/json' },
      payload: {},
    });
    expect(rotated.statusCode).toBe(200);
    const rotatedBody = rotated.json() as { token: string };
    expect(rotatedBody.token).not.toBe(createdBody.token);

    // The audit row names the credential, not just the actor that owns it.
    const auditRow = AdminAuditRepo.getRecent(200).find(
      (entry) => entry.path === '/api/admin-tokens/self/rotate' && entry.actor === 'ci'
    );
    expect(auditRow?.admin_token_id).toBe(createdBody.id);

    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: asCi })).statusCode).toBe(401);
    const asRotated = { authorization: `Bearer ${rotatedBody.token}` };
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: asRotated })).statusCode).toBe(200);

    AdminTokenRepo.setExpiry(createdBody.id, Date.now() - 1000);
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: asRotated })).statusCode).toBe(401);
  });

  it('revokes an admin token so it cannot authenticate again', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { actor: 'ops' },
    });
    expect(created.statusCode).toBe(200);
    const { id, token } = created.json() as { id: string; token: string };

    const revoked = await app.inject({
      method: 'POST',
      url: `/api/admin-tokens/${id}/revoke`,
      headers: adminHeaders,
    });
    expect(revoked.statusCode).toBe(200);

    const res = await app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rotates a gateway key, invalidating the previous bearer token', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { name: 'rotate-me' },
    });
    expect(created.statusCode).toBe(200);
    const { id, token: first } = created.json() as { id: string; token: string };

    const listed = await app.inject({ method: 'GET', url: '/api/gateway-keys', headers: adminHeaders });
    const row = (listed.json() as Array<{ id: string; expires_at: number | null }>).find((key) => key.id === id);
    expect(row?.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const firstAuth = { authorization: `Bearer ${first}` };
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: firstAuth })).statusCode).toBe(200);

    const rotated = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${id}/rotate`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { expires_in_days: 1 },
    });
    expect(rotated.statusCode).toBe(200);
    const { token: second } = rotated.json() as { token: string };
    const secondAuth = { authorization: `Bearer ${second}` };

    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: firstAuth })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: secondAuth })).statusCode).toBe(200);
  });

  it('bulk rotates selected gateway keys and reports the ones it skipped', async () => {
    const create = async (name: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/gateway-keys',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        payload: { name },
      });
      expect(res.statusCode).toBe(200);
      return res.json() as { id: string; token: string };
    };

    const first = await create('bulk-a');
    const second = await create('bulk-b');
    const revoked = await create('bulk-c');
    await app.inject({ method: 'POST', url: `/api/gateway-keys/${revoked.id}/revoke`, headers: adminHeaders });

    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys/bulk-rotate',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { ids: [first.id, second.id, revoked.id, 'missing-key'], expires_in_days: 3 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      rotated: Array<{ id: string; token: string; expires_at: number | null }>;
      skipped: string[];
    };

    expect(body.rotated).toHaveLength(2);
    expect(body.rotated.map((entry) => entry.id).sort()).toEqual([first.id, second.id].sort());
    expect(body.skipped).toEqual([revoked.id, 'missing-key']);
    for (const entry of body.rotated) {
      expect(entry.token).toMatch(/^kg-live_/);
      expect(entry.expires_at).toBeGreaterThan(Date.now() + 2 * 86_400_000);
    }

    const firstAuth = { authorization: `Bearer ${first.token}` };
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: firstAuth })).statusCode).toBe(401);
    const replacement = body.rotated.find((entry) => entry.id === first.id)!.token;
    expect(
      (await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${replacement}` } })).statusCode
    ).toBe(200);
  });

  it('rotates the admin token making the request without a restart', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { actor: 'self-rotate' },
    });
    expect(created.statusCode).toBe(200);
    const { token: before } = created.json() as { token: string };

    const rotated = await app.inject({
      method: 'POST',
      url: '/api/admin-tokens/self/rotate',
      headers: { authorization: `Bearer ${before}`, 'content-type': 'application/json' },
      payload: {},
    });
    expect(rotated.statusCode).toBe(200);
    const { token: after } = rotated.json() as { token: string };
    expect(after).not.toBe(before);

    // Same process, no restart: the store rejects the old value and accepts the new one.
    expect(
      (await app.inject({ method: 'GET', url: '/api/audit', headers: { authorization: `Bearer ${before}` } })).statusCode
    ).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/audit', headers: { authorization: `Bearer ${after}` } })).statusCode
    ).toBe(200);
  });

  it('expires and revokes gateway keys through the lifecycle API', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/gateway-keys',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { name: 'expire-me', expires_in_days: 1 },
    });
    const { id, token } = created.json() as { id: string; token: string };
    const auth = { authorization: `Bearer ${token}` };

    const cleared = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${id}/expiry`,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      payload: { expires_in_days: 0 },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as { expires_at: number | null }).expires_at).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: auth })).statusCode).toBe(200);

    GatewayKeyRepo.setExpiry(id, Date.now() - 1000);
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers: auth })).statusCode).toBe(401);

    const revoked = await app.inject({
      method: 'POST',
      url: `/api/gateway-keys/${id}/revoke`,
      headers: adminHeaders,
    });
    expect(revoked.statusCode).toBe(200);
  });
});
