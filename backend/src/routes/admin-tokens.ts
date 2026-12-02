import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { CONFIG, isValidAdminActorName } from '../config.js';
import { AdminTokenRepo } from '../db/index.js';
import { generateGatewayToken } from '../crypto.js';
import { idParams, trimmedString } from './schemas.js';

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

function maskToken(prefix: string, suffix: string): string {
  return `${prefix}...${suffix}`;
}

export const adminTokensRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/admin-tokens', async (_request, reply) => {
    const blocked = disabled(reply);
    if (blocked) return blocked;

    return reply.send(
      AdminTokenRepo.getAll().map((token) => ({
        id: token.id,
        actor: token.actor,
        masked_token: maskToken(token.token_prefix, token.token_suffix),
        is_active: Boolean(token.is_active),
        expires_at: token.expires_at,
        created_at: token.created_at,
      }))
    );
  });

  fastify.post('/api/admin-tokens', {
    schema: {
      body: {
        type: 'object',
        required: ['actor'],
        properties: {
          actor: trimmedString(32),
          expires_in_days: { type: 'integer', minimum: 0, maximum: MAX_TTL_DAYS },
        },
      },
    },
  }, async (request, reply) => {
    const blocked = disabled(reply);
    if (blocked) return blocked;

    const body = request.body as { actor: string; expires_in_days?: number };
    const actor = body.actor?.trim().toLowerCase();
    if (!actor || !isValidAdminActorName(actor)) {
      return reply.status(400).send({
        error: 'actor must be 1-32 lowercase letters, digits, dots, dashes or underscores.',
      });
    }

    const id = crypto.randomUUID();
    const token = generateGatewayToken('kg-admin');
    const expiresAt = expiresAtFromDays(body.expires_in_days);

    AdminTokenRepo.create({
      id,
      actor,
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
      expires_at: expiresAt,
    });

    return reply.send({
      success: true,
      id,
      actor,
      token: token.rawToken,
      masked_token: maskToken(token.tokenPrefix, token.tokenSuffix),
      expires_at: expiresAt,
    });
  });

  fastify.post('/api/admin-tokens/:id/rotate', {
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
    const existing = AdminTokenRepo.getById(id);
    if (!existing || !existing.is_active) {
      return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
    }

    const body = (request.body ?? {}) as { expires_in_days?: number };
    const token = generateGatewayToken('kg-admin');
    const expiresAt = expiresAtFromDays(body.expires_in_days);
    const rotated = AdminTokenRepo.rotate(id, {
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
      expires_at: expiresAt,
    });

    if (!rotated) {
      return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
    }

    request.log.info({ actor: existing.actor, adminTokenId: id }, 'Admin token rotated');

    return reply.send({
      success: true,
      id,
      actor: existing.actor,
      token: token.rawToken,
      masked_token: maskToken(token.tokenPrefix, token.tokenSuffix),
      expires_at: expiresAt,
    });
  });

  fastify.post('/api/admin-tokens/:id/expiry', {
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
    const updated = AdminTokenRepo.setExpiry(id, expiresAt);
    if (!updated) {
      return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
    }
    return reply.send({ success: true, id, expires_at: expiresAt });
  });

  fastify.post('/api/admin-tokens/:id/revoke', { schema: { params: idParams } }, async (request, reply) => {
    const blocked = disabled(reply);
    if (blocked) return blocked;

    const { id } = request.params as { id: string };
    const revoked = AdminTokenRepo.revoke(id);
    if (!revoked) {
      return reply.status(404).send({ error: 'Admin token not found.' });
    }
    return reply.send({ success: true, id });
  });
};
