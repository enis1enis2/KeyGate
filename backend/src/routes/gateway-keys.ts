import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import { CONFIG } from '../config.js';
import { GatewayKeyRepo } from '../db/index.js';
import { snapshotBeforeDestructive } from '../db/backup.js';
import { generateGatewayToken } from '../crypto.js';
import { idParams, nonNegativeInteger, trimmedString } from './schemas.js';
import {
  MAX_TTL_DAYS,
  expiresAtFromDays,
  lifecycleDisabled,
  maskToken,
} from './token-lifecycle.js';

type GatewayKeyRow = ReturnType<typeof GatewayKeyRepo.getAll>[number];

type CreateGatewayKeyBody = {
  name: string;
  rpm_limit?: number;
  tpm_limit?: number;
  allowed_aliases?: string[];
  expires_in_days?: number;
};

type ExpiryBody = { expires_in_days: number };

const ttlDaysProperty = { type: 'integer', minimum: 0, maximum: MAX_TTL_DAYS };

function toPublicKey(key: GatewayKeyRow) {
  return {
    id: key.id,
    name: key.name,
    masked_token: maskToken(key.token_prefix, key.token_suffix),
    is_active: Boolean(key.is_active),
    rpm_limit: key.rpm_limit,
    tpm_limit: key.tpm_limit,
    allowed_aliases: JSON.parse(key.allowed_aliases_json || '["*"]'),
    expires_at: key.expires_at,
    created_at: key.created_at,
  };
}

async function listGatewayKeys(_request: FastifyRequest, reply: FastifyReply) {
  return reply.send(GatewayKeyRepo.getAll().map(toPublicKey));
}

async function createGatewayKey(request: FastifyRequest, reply: FastifyReply) {
  const body = request.body as CreateGatewayKeyBody;
  if (!body || !body.name) {
    return reply.status(400).send({ error: 'Missing key name.' });
  }

  const { rawToken, tokenHash, tokenPrefix, tokenSuffix } = generateGatewayToken('kg-live');
  const id = crypto.randomUUID();
  // Mirrors gateway lifetime rules: an explicit value always wins; when omitted, only the
  // lifecycle feature applies the default TTL. New keys never expire otherwise.
  const defaultDays = CONFIG.tokenLifecycle.enabled ? undefined : 0;
  const expiresAt = expiresAtFromDays(body.expires_in_days ?? defaultDays);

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
    masked_token: maskToken(tokenPrefix, tokenSuffix),
  });
}

// Rotate the bearer token in place. The old token stops working immediately; scopes, limits and
// usage history stay on the same key id.
async function rotateGatewayKey(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const { id } = request.params as { id: string };
  const existing = GatewayKeyRepo.getById(id);
  if (!existing || !existing.is_active) {
    return reply.status(404).send({ error: 'Gateway key not found or already revoked.' });
  }

  // The old token stops working on the next request; keep a rollback point for the credential.
  snapshotBeforeDestructive(CONFIG.dbPath);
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
    masked_token: maskToken(tokenPrefix, tokenSuffix),
    expires_at: expiresAt,
  });
}

// Rotates several keys in one request. Operators use this to replace every credential that
// expires within the warning window without issuing N separate calls; the response carries each
// new token exactly once, like a single rotation.
async function bulkRotateGatewayKeys(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const body = request.body as { ids: string[]; expires_in_days?: number };
  const ids = [...new Set(body.ids)];
  const expiresAt = expiresAtFromDays(body.expires_in_days);
  const existing = GatewayKeyRepo.getAll();
  const names = new Map(existing.map((key) => [key.id, key.name]));
  const activeIds = new Set(existing.filter((key) => key.is_active).map((key) => key.id));
  if (ids.some((id) => activeIds.has(id))) {
    // At least one live credential will be replaced; do not rotate half the set without a backup.
    snapshotBeforeDestructive(CONFIG.dbPath);
  }

  const generated = ids.map((id) => {
    const token = generateGatewayToken('kg-live');
    return {
      id,
      name: names.get(id) ?? '',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
      expires_at: expiresAt,
      rawToken: token.rawToken,
    };
  });

  const rotatedIds = new Set(GatewayKeyRepo.rotateMany(generated));
  const rotated = generated
    .filter((entry) => rotatedIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      token: entry.rawToken,
      masked_token: maskToken(entry.token_prefix, entry.token_suffix),
      expires_at: entry.expires_at,
    }));

  request.log.info({ count: rotated.length }, 'Gateway keys bulk rotated');
  return reply.send({
    success: true,
    rotated,
    skipped: ids.filter((id) => !rotatedIds.has(id)),
  });
}

// Set or clear expiry on an existing key. 0 means "never expires".
async function setGatewayKeyExpiry(request: FastifyRequest, reply: FastifyReply) {
  const blocked = lifecycleDisabled(reply);
  if (blocked) return blocked;

  const { id } = request.params as { id: string };
  const body = request.body as ExpiryBody;
  const expiresAt = expiresAtFromDays(body.expires_in_days);
  const updated = GatewayKeyRepo.setExpiry(id, expiresAt);
  if (!updated) {
    return reply.status(404).send({ error: 'Gateway key not found or already revoked.' });
  }
  return reply.send({ success: true, id, expires_at: expiresAt });
}

async function revokeGatewayKey(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  if (GatewayKeyRepo.getById(id)?.is_active) {
    // Revocation is not reversible through the API; keep the active credential in a snapshot.
    snapshotBeforeDestructive(CONFIG.dbPath);
  }
  return reply.send({ success: GatewayKeyRepo.revoke(id) });
}

async function deleteGatewayKey(request: FastifyRequest, reply: FastifyReply) {
  const { id } = request.params as { id: string };
  if (!GatewayKeyRepo.getById(id)) return reply.send({ success: false });
  // Keep a rollback point before the client credential is destroyed.
  snapshotBeforeDestructive(CONFIG.dbPath);
  return reply.send({ success: GatewayKeyRepo.delete(id) });
}

export const gatewayKeysRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/gateway-keys', listGatewayKeys);

  fastify.post<{ Body: CreateGatewayKeyBody }>(
    '/api/gateway-keys',
    {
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
            expires_in_days: ttlDaysProperty,
          },
        },
      },
    },
    createGatewayKey
  );

  fastify.post<{ Body: { ids: string[]; expires_in_days?: number } }>(
    '/api/gateway-keys/bulk-rotate',
    {
      schema: {
        body: {
          type: 'object',
          required: ['ids'],
          properties: {
            ids: { type: 'array', minItems: 1, maxItems: 100, items: trimmedString(64) },
            expires_in_days: ttlDaysProperty,
          },
        },
      },
    },
    bulkRotateGatewayKeys
  );

  fastify.post<{ Params: { id: string }; Body: { expires_in_days?: number } }>(
    '/api/gateway-keys/:id/rotate',
    {
      schema: {
        params: idParams,
        body: { type: 'object', properties: { expires_in_days: ttlDaysProperty } },
      },
    },
    rotateGatewayKey
  );

  fastify.post<{ Params: { id: string }; Body: ExpiryBody }>(
    '/api/gateway-keys/:id/expiry',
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
    setGatewayKeyExpiry
  );

  fastify.post<{ Params: { id: string } }>(
    '/api/gateway-keys/:id/revoke',
    { schema: { params: idParams } },
    revokeGatewayKey
  );

  fastify.delete<{ Params: { id: string } }>(
    '/api/gateway-keys/:id',
    { schema: { params: idParams } },
    deleteGatewayKey
  );
};
