import type { FastifyRequest } from 'fastify';
import { normalizedPathname } from './auth.js';
import { AdminAuditRepo } from './db/index.js';

// DECISION: The audit trail records management-plane *mutations* only. The console polls five
// read endpoints every 15 seconds and reads change nothing, so logging them would bury the events
// an operator needs after an incident. Every POST/PUT/PATCH/DELETE under /api/* gets one row —
// including the ones the admin guard rejected, which is the point of an audit trail.
const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isAuditedRequest(method: string, url: string): boolean {
  if (!MUTATING_METHODS.has(method.toUpperCase())) return false;
  return normalizedPathname(url).startsWith('/api/');
}

export function recordAdminAction(request: FastifyRequest, statusCode: number): void {
  if (!isAuditedRequest(request.method, request.url)) return;

  try {
    AdminAuditRepo.record({
      actor: request.adminActor ?? 'unauthenticated',
      adminTokenId: request.adminTokenId,
      method: request.method.toUpperCase(),
      // The normalized pathname is what the router actually served, so `/%61pi/keys` is recorded
      // as `/api/keys` rather than as an obfuscated string nobody can grep for.
      path: normalizedPathname(request.url),
      statusCode,
      clientIp: request.ip,
    });
  } catch (err) {
    // A failed audit write must not turn a completed admin action into a 500, but a silent gap is
    // worse than noise: leave a server-side trace instead of swallowing it.
    request.log.warn({ err }, 'Failed to write admin audit entry');
  }
}
