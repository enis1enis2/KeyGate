import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { CONFIG, isValidAdminActorName } from '../config.js';
import { AdminTokenRepo } from '../db/index.js';
import { snapshotBeforeDestructive } from '../db/backup.js';
import { readBearerToken } from '../auth.js';
import { generateGatewayToken, hashToken } from '../crypto.js';
import { idParams, trimmedString } from './schemas.js';
import {
  MAX_TTL_DAYS,
  expiresAtFromDays,
  lifecycleDisabled,
  maskToken,
} from './token-lifecycle.js';

type AdminTokenRow = ReturnType<typeof AdminTokenRepo.getAll>[number];
type CreateAdminTokenBody = { actor: string; expires_in_days?: number };
type ExpiryBody = { expires_in_days: number };

const ttlDaysProperty = { type: 'integer', minimum: 0, maximum: MAX_TTL_DAYS };

function toPublicToken(token: AdminTokenRow) {
  return {
    id: token.id,
    actor: token.actor,
    masked_token: maskToken(token.token_prefix, token.token_suffix),
    is_active: Boolean(token.is_active),
    expires_at: token.expires_at,
    created_at: token.created_at,
  };
}

async function listAdminTokens(_request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;
  return reply.send(AdminTokenRepo.getAll().map(toPublicToken));
}

async function createAdminToken(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const body = request.body as CreateAdminTokenBody;
  const actor = body.actor?.trim().toLowerCase();
  if (!actor || !isValidAdminActorName(actor)) {
    return reply.status(400).send({
      error: 'actor must be 1-32 lowercase letters, digits, dots, dashes or underscores.',
    });
  }

  const id = crypto.randomUUID();
  const token = generateGatewayToken('kg-admin');
  const expiresAt = expiresAtFromDays(body.expires_in_days);

  // DECISION: actor names identify a person in the audit trail, so two live credentials must not
  // share one. Without this an operator could mint a second `owner` token and act indistinguishably
  // from the holder of the original.
  if (AdminTokenRepo.getAll().some((row) => row.actor === actor && row.is_active)) {
    return reply.status(409).send({
      error: `An active admin token for actor "${actor}" already exists. Rotate it instead.`,
    });
  }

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
}

async function rotateAdminToken(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const { id } = request.params as { id: string };
  const existing = AdminTokenRepo.getById(id);
  if (!existing || !existing.is_active) {
    return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
  }

  // DECISION: rotating a credential is an act that must stay attributable. By default an admin may
  // only rotate the token that authenticated the request; cross-actor rotation needs an explicit
  // break-glass flag and is logged with both token ids.
  if (request.adminTokenId !== id) {
    if (!CONFIG.tokenLifecycle.allowCrossActorAdmin) {
      request.log.warn(
        {
          actor: request.adminActor,
          adminTokenId: request.adminTokenId ?? null,
          targetActor: existing.actor,
          targetAdminTokenId: id,
        },
        'Refused cross-actor admin token rotation'
      );
      return reply.status(403).send({
        error:
          'Admins may only rotate their own token. Use POST /api/admin-tokens/self/rotate, or set KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN=true for break-glass rotation.',
      });
    }
    request.log.warn(
      {
        actor: request.adminActor,
        adminTokenId: request.adminTokenId ?? null,
        targetActor: existing.actor,
        targetAdminTokenId: id,
      },
      'Cross-actor admin token rotation'
    );
  }

  // Rotation invalidates the credential in the snapshot row; fail closed if the backup cannot be written.
  snapshotBeforeDestructive(CONFIG.dbPath);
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

  request.log.info({ actor: existing.actor, adminTokenId: id, callerActor: request.adminActor, callerAdminTokenId: request.adminTokenId ?? null }, 'Admin token rotated');

  return reply.send({
    success: true,
    id,
    actor: existing.actor,
    token: token.rawToken,
    masked_token: maskToken(token.tokenPrefix, token.tokenSuffix),
    expires_at: expiresAt,
  });
}

// Rotates the credential that made this request, without a restart and without needing its id.
// The console uses it to replace its own admin token; the store is read on every request, so the
// old value is rejected on the very next call.
async function rotateOwnAdminToken(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const rawToken = readBearerToken(request);
  const existing = rawToken ? AdminTokenRepo.getByHash(hashToken(rawToken)) : null;
  if (!existing) {
    return reply.status(401).send({ error: 'Presented admin token is no longer active.' });
  }

  snapshotBeforeDestructive(CONFIG.dbPath);
  const body = (request.body ?? {}) as { expires_in_days?: number };
  const token = generateGatewayToken('kg-admin');
  const expiresAt = expiresAtFromDays(body.expires_in_days);
  const rotated = AdminTokenRepo.rotate(existing.id, {
    token_hash: token.tokenHash,
    token_prefix: token.tokenPrefix,
    token_suffix: token.tokenSuffix,
    expires_at: expiresAt,
  });
  if (!rotated) {
    return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
  }

  request.log.info({ actor: existing.actor, adminTokenId: existing.id }, 'Admin token self-rotated');
  return reply.send({
    success: true,
    id: existing.id,
    actor: existing.actor,
    token: token.rawToken,
    masked_token: maskToken(token.tokenPrefix, token.tokenSuffix),
    expires_at: expiresAt,
  });
}

async function setAdminTokenExpiry(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const { id } = request.params as { id: string };
  const body = request.body as ExpiryBody;
  const expiresAt = expiresAtFromDays(body.expires_in_days);
  const updated = AdminTokenRepo.setExpiry(id, expiresAt);
  if (!updated) {
    return reply.status(404).send({ error: 'Admin token not found or already revoked.' });
  }
  request.log.info(
    { actor: request.adminActor, adminTokenId: request.adminTokenId ?? null, targetAdminTokenId: id },
    'Admin token expiry changed'
  );
  return reply.send({ success: true, id, expires_at: expiresAt });
}

async function revokeAdminToken(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const { id } = request.params as { id: string };
  if (!AdminTokenRepo.getById(id)) {
    return reply.status(404).send({ error: 'Admin token not found.' });
  }
  if (AdminTokenRepo.getById(id)?.is_active) {
    // A revoked admin credential cannot be restored through the API.
    snapshotBeforeDestructive(CONFIG.dbPath);
  }
  if (!AdminTokenRepo.revoke(id)) {
    return reply.status(404).send({ error: 'Admin token not found.' });
  }
  request.log.info(
    { actor: request.adminActor, adminTokenId: request.adminTokenId ?? null, targetAdminTokenId: id },
    'Admin token revoked'
  );
  return reply.send({ success: true, id });
}

export const adminTokensRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/admin-tokens', listAdminTokens);

  fastify.post<{ Body: CreateAdminTokenBody }>(
    '/api/admin-tokens',
    {
      schema: {
        body: {
          type: 'object',
          required: ['actor'],
          properties: { actor: trimmedString(32), expires_in_days: ttlDaysProperty },
        },
      },
    },
    createAdminToken
  );

  fastify.post<{ Body: { expires_in_days?: number } }>(
    '/api/admin-tokens/self/rotate',
    {
      schema: {
        body: { type: 'object', properties: { expires_in_days: ttlDaysProperty } },
      },
    },
    rotateOwnAdminToken
  );

  fastify.post<{ Params: { id: string }; Body: { expires_in_days?: number } }>(
    '/api/admin-tokens/:id/rotate',
    {
      schema: {
        params: idParams,
        body: { type: 'object', properties: { expires_in_days: ttlDaysProperty } },
      },
    },
    rotateAdminToken
  );

  fastify.post<{ Params: { id: string }; Body: ExpiryBody }>(
    '/api/admin-tokens/:id/expiry',
    {
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['expires_in_days'],
          properties: { expires_in_days: ttlDaysProperty },
        },
      },
    },
    setAdminTokenExpiry
  );

  fastify.post<{ Params: { id: string } }>(
    '/api/admin-tokens/:id/revoke',
    { schema: { params: idParams } },
    revokeAdminToken
  );
};
