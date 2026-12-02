import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CONFIG, DEFAULT_ADMIN_ACTOR, parseAdminIdentities } from '../src/config.js';
import { authenticateAdmin } from '../src/auth.js';
import { isAuditedRequest } from '../src/audit.js';
import { buildServer } from '../src/server.js';
import { AdminAuditRepo } from '../src/db/index.js';

const ADMIN = CONFIG.adminToken;
const NAMED_TOKEN = 'keygate_test_named_admin_token_123456';

function fakeRequest(authorization?: string): FastifyRequest {
  return { headers: authorization ? { authorization } : {} } as unknown as FastifyRequest;
}

describe('admin identities', () => {
  it('records the legacy single token as the owner identity', () => {
    expect(parseAdminIdentities(ADMIN, undefined)).toEqual([
      { name: DEFAULT_ADMIN_ACTOR, token: ADMIN },
    ]);
    expect(parseAdminIdentities(ADMIN, '   ')).toHaveLength(1);
  });

  it('parses named tokens alongside the owner token', () => {
    const identities = parseAdminIdentities(ADMIN, ` ops:${NAMED_TOKEN} , ci:keygate_test_ci_token_1234567890 `);

    expect(identities.map((identity) => identity.name)).toEqual(['owner', 'ops', 'ci']);
    expect(identities[1]).toEqual({ name: 'ops', token: NAMED_TOKEN });
  });

  // Every one of these is a boot failure: a silently ignored entry would look like working
  // per-person credentials while every action still collapsed onto one actor.
  it.each([
    ['missing separator', 'just-a-token'],
    ['empty name', `:${NAMED_TOKEN}`],
    ['empty token', 'ops:'],
    ['invalid name characters', `ops team:${NAMED_TOKEN}`],
    ['token too short', 'ops:short'],
    ['placeholder token', 'ops:generate_a_random_admin_token_here'],
    ['duplicate owner name', `owner:${NAMED_TOKEN}`],
    ['duplicate name', `ops:${NAMED_TOKEN},ops:keygate_test_ops_token_1234567890`],
    ['reused token', `ops:${NAMED_TOKEN},ci:${NAMED_TOKEN}`],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseAdminIdentities(ADMIN, raw)).toThrow(/KEYGATE_ADMIN_TOKENS/);
  });

  it('authenticates a named token and attaches its actor to the request', () => {
    const request = fakeRequest(`Bearer ${NAMED_TOKEN}`);
    CONFIG.adminIdentities.push({ name: 'ops', token: NAMED_TOKEN });

    try {
      const auth = authenticateAdmin(request);

      expect(auth.authenticated).toBe(true);
      expect(auth.actor).toBe('ops');
      expect(request.adminActor).toBe('ops');
    } finally {
      CONFIG.adminIdentities.pop();
    }
  });

  it('leaves the actor unset for an unknown token', () => {
    const request = fakeRequest('Bearer not_a_configured_admin_token');

    const auth = authenticateAdmin(request);

    expect(auth.authenticated).toBe(false);
    expect(auth.denial).toBe('invalid_token');
    expect(request.adminActor).toBeUndefined();
  });
});

describe('admin audit trail', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
    AdminAuditRepo.getRecent(1);
  });

  afterAll(async () => {
    await app.close();
  });

  const authorized = { authorization: `Bearer ${ADMIN}` };
  const auditRows = () => AdminAuditRepo.getRecent(500);

  it('audits only mutating management requests', () => {
    expect(isAuditedRequest('POST', '/api/providers')).toBe(true);
    expect(isAuditedRequest('DELETE', '/api/keys/abc')).toBe(true);
    expect(isAuditedRequest('GET', '/api/providers')).toBe(false);
    expect(isAuditedRequest('POST', '/v1/chat/completions')).toBe(false);
    expect(isAuditedRequest('POST', '/metrics')).toBe(false);
  });

  it('records a mutation with the actor and status that were actually served', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/providers/audit-test-missing-provider',
      headers: authorized,
    });
    expect(res.statusCode).toBeLessThan(500);

    const row = auditRows().find((entry) => entry.path === '/api/providers/audit-test-missing-provider');
    expect(row).toBeDefined();
    expect(row?.actor).toBe('owner');
    expect(row?.method).toBe('DELETE');
    expect(row?.status_code).toBe(res.statusCode);

    const listed = await app.inject({ method: 'GET', url: '/api/audit?actor=owner&limit=10', headers: authorized });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as Array<{ path: string; actor: string }>;
    expect(body.some((entry) => entry.path === '/api/providers/audit-test-missing-provider')).toBe(true);
    expect(body.every((entry) => entry.actor === 'owner')).toBe(true);
  });

  it('records a rejected mutation as unauthenticated', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/providers', payload: {} });
    expect(res.statusCode).toBe(401);

    const row = auditRows().find(
      (entry) => entry.path === '/api/providers' && entry.actor === 'unauthenticated'
    );
    expect(row).toBeDefined();
    expect(row?.status_code).toBe(401);
    expect(row?.method).toBe('POST');
  });

  it('records the normalized path when the request target was obfuscated', async () => {
    const res = await app.inject({ method: 'POST', url: '/%61pi/providers', payload: {} });
    expect(res.statusCode).toBe(401);

    const row = auditRows().find(
      (entry) => entry.path === '/api/providers' && entry.actor === 'unauthenticated'
    );
    expect(row).toBeDefined();
  });

  it('does not record reads or data-plane traffic', async () => {
    const before = auditRows().length;

    await app.inject({ method: 'GET', url: '/api/logs', headers: authorized });
    await app.inject({ method: 'GET', url: '/healthz' });
    await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: {} });

    expect(auditRows().length).toBe(before);
  });

  it('requires the admin token to read the trail and clamps the limit', async () => {
    const denied = await app.inject({ method: 'GET', url: '/api/audit' });
    expect(denied.statusCode).toBe(401);

    const clamped = await app.inject({ method: 'GET', url: '/api/audit?limit=0', headers: authorized });
    expect(clamped.statusCode).toBe(200);
    expect(clamped.json()).toHaveLength(1);

    const fallback = await app.inject({ method: 'GET', url: '/api/audit?limit=not-a-number', headers: authorized });
    expect(fallback.statusCode).toBe(200);
    expect((fallback.json() as unknown[]).length).toBeLessThanOrEqual(100);
  });
});
