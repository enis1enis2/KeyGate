import type { FastifyReply } from 'fastify';
import { CONFIG } from '../config.js';

export const MAX_TTL_DAYS = 36_500;
export const DAY_MS = 86_400_000;

const DISABLED_MESSAGE =
  'Token lifecycle is disabled. Set KEYGATE_TOKEN_LIFECYCLE_ENABLED=true to enable rotation, expiry and revocation.';

/** Rejects lifecycle-only routes while the feature is off. */
export function lifecycleDisabled(reply: FastifyReply): FastifyReply | null {
  if (CONFIG.tokenLifecycle.enabled) return null;
  return reply.status(403).send({ error: DISABLED_MESSAGE });
}

/** Resolves an optional day count, falling back to the configured default TTL. 0 means never. */
export function expiresAtFromDays(days: number | undefined): number | null {
  const value = days === undefined ? CONFIG.tokenLifecycle.defaultTtlDays : days;
  return value > 0 ? Date.now() + value * DAY_MS : null;
}

/** Renders the non-secret part of a token for listings. */
export function maskToken(prefix: string, suffix: string): string {
  return `${prefix}...${suffix}`;
}
