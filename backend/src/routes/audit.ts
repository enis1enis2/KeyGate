import type { FastifyPluginAsync } from 'fastify';
import { AdminAuditRepo } from '../db/index.js';

// Bounds the response so a caller cannot ask for the whole table in one request.
const MAX_LIMIT = 500;

export const auditRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/audit', async (request, reply) => {
    const query = request.query as { limit?: string; actor?: string };

    const parsed = query.limit ? Number.parseInt(query.limit, 10) : 100;
    const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), MAX_LIMIT) : 100;
    const actor = query.actor?.trim() || undefined;

    return reply.send(AdminAuditRepo.getRecent(limit, actor));
  });
};
