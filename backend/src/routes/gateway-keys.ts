import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { CONFIG } from '../config.js';
import { GatewayKeyRepo } from '../db/index.js';
import { generateGatewayToken } from '../crypto.js';
import { idParams, nonNegativeInteger, trimmedString } from './schemas.js';

const MAX_TTL_DAYS = 36_500;

function disabled(reply: FastifyReply): FastifyReply | null {
  if (CONFIG.tokenLifecycle.enabled) return null;
  return reply.status(403).send({
    error:
      'Token lifecycle is disabled. Set KEYGATE_TOKEN_LIFECYCLE_ENABLED=true to enable rotation, expiry and revocation.',
  });
}

function expiresAtFromDays(days: number | undefined): number | null {
  const value = days === undefined ? CONFIG.tokenLifecycle.defaultTtlDays : days;
  return value > 0 ? Date.now() + value * 86_400_000 : null;
}

export const gatewayKeysRoutes: FastifyPluginAsync = async (fastify) => {
  // List all gateway keys
  fastify.get('/api/gateway-keys', async (request, reply) => {
    const list = GatewayKeyRepo.getAll();
    const mapped = list.map((k) => ({
      id: k.id,
      name: k.name,
      masked_token: `${k.token_prefix}...${k.token_suffix}`,
      is_active: Boolean(k.is_active),
      rpm_limit: k.rpm_limit,
      tpm_limit: k.tpm_limit,
      allowed_aliases: JSON.parse(k.allowed_aliases_json || '["*"]'),
      expires_at: k.expires_at,
      created_at: k.created_at,
    }));
    return reply.send(mapped);
  });

  // Generate new gateway key
  fastify.post('/api/gateway-keys', {
    schema: {
      body: {
        type: 'object',
        required: ['name'],
        properties: {
          name: trimmedString(100),
          rpm_limit: nonNegativeInteger,
          tpm_limit: nonNegativeInteger,
          allowed_aliases: {
            type: 'array',
            maxItems: 200,
            items: trimmedString(200),
          },
          expires_in_days: { type: 'integer', minimum: 0, maximum: 36500 },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as {
      name: string;
      rpm_limit?: number;
      tpm_limit?: number;
      allowed_aliases?: string[];
      expires_in_days?: number;
    };

    if (!body || !body.name) {
      return reply.status(400).send({ error: 'Missing key name.' });
    }

    const { rawToken, tokenHash, tokenPrefix, tokenSuffix } = generateGatewayToken('kg-live');
    const id = crypto.randomUUID();
    const expiresInDays =
      body.expires_in_days !== undefined
        ? body.expires_in_days
        : CONFIG.tokenLifecycle.enabled
          ? CONFIG.tokenLifecycle.defaultTtlDays
          : 0;
    const expiresAt = expiresInDays > 0 ? Date.now() + expiresInDays * 86_400_000 : null;

    GatewayKeyRepo.create({
      id,
      name: body.name.trim(),
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      token_suffix: tokenSuffix,
      rpm_limit: body.rpm_limit || 0,
      tpm_limit: body.tpm_limit || 0,
      allowed_aliases_json: JSON.stringify(body.allowed_aliases || ['*']),
      expires_at: expiresAt,
    });

    // DECISION: Return raw secret token once to client on creation; only hashed token is stored.
    return reply.send({
      success: true,
      id,
      name: body.name,
      token: rawToken,
      masked_token: `${tokenPrefix}...${tokenSuffix}`,
    });
  });

  // Rotate the bearer token in place. The old token stops working immediately; scopes, limits and
  // usage history stay on the same key id.
  fastify.post('/api/gateway-keys/:id/rotate', {
    schema: {
      params: idParams,
      body: {
        type: 'object',
        properties: {
          expires_in_days: { type: 'integer', minimum: 0, maximum: MAX_TTL_DAYS },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = disabled(reply);
    if (blocked) return blocked;

    const { id } = request.params as { id: string };
    const existing = GatewayKeyRepo.getById(id);
    if (!existing || !existing.is_active) {
      return reply.status(404).send({ error: 'Gateway key not found or already revoked.' });
    }

    const body = (request.body ?? {}) as { expires_in_days?: number };
    const { rawToken, tokenHash, tokenPrefix, tokenSuffix } = generateGatewayToken('kg-live');
    const expiresAt = expiresAtFromDays(body.expires_in_days);
    const rotated = GatewayKeyRepo.rotate(id, {
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      token_suffix: tokenSuffix,
      expires_at: expiresAt,
    });
    if (!rotated) {
      return reply.status(404).send({ error: 'Gateway key not found or already revoked.' });
    }

    return reply.send({
      success: true,
      id,
      name: existing.name,
      token: rawToken,
      masked_token: `${tokenPrefix}...${tokenSuffix}`,
      expires_at: expiresAt,
    });
  });

  // Set or clear expiry on an existing key. 0 means "never expires".
  fastify.post('/api/gateway-keys/:id/expiry', {
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['expires_in_days'],
        properties: {
          expires_in_days: { type: 'integer', minimum: 0, maximum: MAX_TTL_DAYS },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = disabled(reply);
    if (blocked) return blocked;

    const { id } = request.params as { id: string };
    const body = request.body as { expires_in_days: number };
    const expiresAt = body.expires_in_days > 0 ? Date.now() + body.expires_in_days * 86_400_000 : null;
    const updated = GatewayKeyRepo.setExpiry(id, expiresAt);
    if (!updated) {
      return reply.status(404).send({ error: 'Gateway key not found or already revoked.' });
    }
    return reply.send({ success: true, id, expires_at: expiresAt });
  });

  // Revoke key
  fastify.post('/api/gateway-keys/:id/revoke', { schema: { params: idParams } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const revoked = GatewayKeyRepo.revoke(id);
    return reply.send({ success: revoked });
  });

  // Delete key
  fastify.delete('/api/gateway-keys/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const deleted = GatewayKeyRepo.delete(id);
    return reply.send({ success: deleted });
  });
};
