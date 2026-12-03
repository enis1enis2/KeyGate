import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import type { FastifyRequest } from 'fastify';
import { CONFIG } from '../src/config.js';
import { authenticateAdmin } from '../src/auth.js';
import { AdminTokenRepo } from '../src/db/index.js';
import { generateGatewayToken } from '../src/crypto.js';

const ADMIN = CONFIG.adminToken;
const ADMIN_ACTOR = CONFIG.adminIdentities[0]?.name ?? 'owner';

function requestWith(token?: string): FastifyRequest {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} } as unknown as FastifyRequest;
}

function createManagedToken(expiresAt: number | null): { id: string; rawToken: string } {
  const token = generateGatewayToken('kg-admin');
  const id = crypto.randomUUID();
  AdminTokenRepo.create({
    id,
    actor: `auth-test-${id.slice(0, 8)}`,
    token_hash: token.tokenHash,
    token_prefix: token.tokenPrefix,
    token_suffix: token.tokenSuffix,
    expires_at: expiresAt,
  });
  return { id, rawToken: token.rawToken };
}

afterAll(() => {
  CONFIG.tokenLifecycle.enabled = false;
});

describe('authenticateAdmin', () => {
  it('rejects a missing bearer token', () => {
    CONFIG.tokenLifecycle.enabled = false;
    const result = authenticateAdmin(requestWith());
    expect(result.authenticated).toBe(false);
    expect(result.denial).toBe('missing_token');
  });

  it('accepts a configured env identity when lifecycle is off', () => {
    CONFIG.tokenLifecycle.enabled = false;
    const result = authenticateAdmin(requestWith(ADMIN));
    expect(result).toEqual({ authenticated: true, actor: ADMIN_ACTOR });
  });

  it('rejects an unknown env token when lifecycle is off', () => {
    CONFIG.tokenLifecycle.enabled = false;
    const result = authenticateAdmin(requestWith('not-a-real-token'));
    expect(result.authenticated).toBe(false);
    expect(result.denial).toBe('invalid_token');
  });

  it('seeds and accepts the env identity through the store when lifecycle is on', () => {
    CONFIG.tokenLifecycle.enabled = true;
    const result = authenticateAdmin(requestWith(ADMIN));
    expect(result).toEqual({ authenticated: true, actor: ADMIN_ACTOR });
  });

  it('accepts an active managed token', () => {
    CONFIG.tokenLifecycle.enabled = true;
    const { rawToken } = createManagedToken(Date.now() + 60_000);
    expect(authenticateAdmin(requestWith(rawToken)).authenticated).toBe(true);
  });

  it('rejects an expired managed token', () => {
    CONFIG.tokenLifecycle.enabled = true;
    const { rawToken } = createManagedToken(Date.now() - 1_000);
    const result = authenticateAdmin(requestWith(rawToken));
    expect(result.authenticated).toBe(false);
    expect(result.denial).toBe('expired_token');
  });

  it('rejects a revoked managed token', () => {
    CONFIG.tokenLifecycle.enabled = true;
    const { id, rawToken } = createManagedToken(null);
    expect(AdminTokenRepo.revoke(id)).toBe(true);

    const result = authenticateAdmin(requestWith(rawToken));
    expect(result.authenticated).toBe(false);
    expect(result.denial).toBe('invalid_token');
  });
});
