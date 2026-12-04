import crypto from 'crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { CONFIG } from './config.js';
import { AdminTokenRepo, GatewayKeyRepo, ModelAliasRepo } from './db/index.js';
import { hashToken } from './crypto.js';
import { GatewayQuota, type QuotaDenialReason } from './engine/gateway-quota.js';
import { quotaRejections, authRejections } from './metrics.js';
import type { GatewayKeyRecord } from './types/index.js';

export type AuthDenial =
  | 'missing_token'
  | 'invalid_token'
  | 'expired_token'
  | 'model_not_allowed'
  | QuotaDenialReason;

export interface AuthResult {
  authenticated: boolean;
  keyId?: string;
  key?: GatewayKeyRecord;
  /** Admin identity that authenticated a management request (see KEYGATE_ADMIN_TOKENS). */
  actor?: string;
  error?: string;
  denial?: AuthDenial;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the management auth hook; consumed by the audit trail. */
    adminActor?: string;
    /** Managed admin token row that authenticated the request (lifecycle mode only). */
    adminTokenId?: string;
  }
}

export function readBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  // RFC 9110: auth schemes are case-insensitive, so `bearer x` and `BEARER x` are valid.
  // Parsed by hand instead of with `^Bearer[ \t]+(.+)$`: that regex makes the engine
  // backtrack over every run of spaces/tabs, which is quadratic on a hostile header.
  const trimmed = header.trim();
  const scheme = 'bearer';
  if (trimmed.length <= scheme.length) return null;
  if (trimmed.slice(0, scheme.length).toLowerCase() !== scheme) return null;
  const separator = trimmed.charAt(scheme.length);
  if (separator !== ' ' && separator !== '\t') return null;
  const token = trimmed.slice(scheme.length + 1).trim();
  return token.length > 0 ? token : null;
}

// DECISION: Compare digests instead of the raw strings so token comparison does not leak length/timing information.
function constantTimeEquals(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

const QUOTA_DENIALS: ReadonlySet<string> = new Set<AuthDenial>([
  'model_not_allowed',
  'rpm_limit_exceeded',
  'tpm_limit_exceeded',
]);

function denialResult(denial: AuthDenial, error: string): AuthResult {
  if (QUOTA_DENIALS.has(denial)) quotaRejections.inc({ scope: denial });
  else authRejections.inc({ scope: denial });
  return { authenticated: false, denial, error };
}

// DECISION: Authenticate gateway tokens via SHA-256 hash lookup against the database,
// allowing optional unauthenticated local mode when KEYGATE_REQUIRE_AUTH=false.
export function authenticateGatewayKey(request: FastifyRequest): AuthResult {
  if (!CONFIG.requireAuth) {
    return { authenticated: true };
  }

  const rawToken = readBearerToken(request);
  if (!rawToken) {
    return {
      authenticated: false,
      denial: 'missing_token',
      error: 'Missing or malformed Authorization header. Expected: Bearer <keygate_token>',
    };
  }

  let keyRecord: GatewayKeyRecord | null = null;
  try {
    keyRecord = GatewayKeyRepo.getByHash(hashToken(rawToken));
  } catch {
    return denialResult('invalid_token', 'Invalid or revoked Gateway API key.');
  }
  if (!keyRecord) {
    return denialResult('invalid_token', 'Invalid or revoked Gateway API key.');
  }

  if (keyRecord.expires_at && Date.now() > keyRecord.expires_at) {
    return denialResult('expired_token', 'Gateway API key has expired.');
  }

  return { authenticated: true, keyId: keyRecord.id, key: keyRecord };
}

function parseAllowedAliases(key: GatewayKeyRecord): string[] | null {
  try {
    const allowed = JSON.parse(key.allowed_aliases_json);
    return Array.isArray(allowed) ? allowed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

// Scope: a gateway key may only reach the pools named in allowed_aliases_json,
// where ["*"] (the default) means "every pool".
export function isAliasAllowed(key: GatewayKeyRecord, aliasName: string): boolean {
  const allowed = parseAllowedAliases(key);
  if (!allowed || allowed.length === 0) return false;
  if (allowed.includes('*')) return true;
  return allowed.includes(aliasName);
}

// A wildcard key is not scoped to any named pool: it may reach every pool and every
// provider, which is what the passthrough surface needs for resources that no pool targets.
export function isWildcardKey(key: GatewayKeyRecord): boolean {
  return parseAllowedAliases(key)?.includes('*') ?? false;
}

interface AuthorizeOptions {
  /** Single pool (model alias) the request resolves to. */
  alias?: string;
  /**
   * Every pool that targets the selected provider. An empty list means the provider is not
   * part of any pool, so only wildcard keys may reach it.
   */
  aliases?: string[];
  /** Require an unrestricted (`*`) key when no pool/provider scope can be derived. */
  requireWildcard?: boolean;
  /** Overrides the denial message so each surface can name what was denied. */
  scopeError?: string;
}

// Full data-plane authorization: authenticate, verify pool scope, then atomically
// reserve a rate-limit slot. Call exactly once per inbound /v1 request.
export function authorizeGatewayKey(
  request: FastifyRequest,
  opts?: AuthorizeOptions
): AuthResult {
  const auth = authenticateGatewayKey(request);
  if (!auth.authenticated || !auth.key) return auth;

  const key = auth.key;

  if (opts?.requireWildcard && !isWildcardKey(key)) {
    return denialResult(
      'model_not_allowed',
      opts.scopeError ?? 'Gateway API key is scoped to specific pools and must specify an allowed model.'
    );
  }

  if (opts?.alias && !isAliasAllowed(key, opts.alias)) {
    return denialResult(
      'model_not_allowed',
      opts.scopeError ?? `Gateway API key is not permitted to use model '${opts.alias}'.`
    );
  }

  if (opts?.aliases) {
    const permitted =
      opts.aliases.length === 0
        ? isWildcardKey(key)
        : opts.aliases.some((alias) => isAliasAllowed(key, alias));
    if (!permitted) {
      return denialResult(
        'model_not_allowed',
        opts.scopeError ?? 'Gateway API key is not permitted to use this provider.'
      );
    }
  }

  const quotaDenial = GatewayQuota.reserve(key);
  if (quotaDenial) {
    return denialResult(
      quotaDenial,
      quotaDenial === 'rpm_limit_exceeded'
        ? `Rate limit exceeded: this key allows ${key.rpm_limit} requests per minute.`
        : `Token limit exceeded: this key allows ${key.tpm_limit} tokens per minute.`
    );
  }

  return auth;
}

interface AuthErrorMapping {
  status: number;
  type: string;
  code: string;
  retryAfterSec?: number;
}

const DENIAL_MAPPING: Record<AuthDenial, AuthErrorMapping> = {
  missing_token: { status: 401, type: 'invalid_request_error', code: 'invalid_api_key' },
  invalid_token: { status: 401, type: 'invalid_request_error', code: 'invalid_api_key' },
  expired_token: { status: 401, type: 'invalid_request_error', code: 'invalid_api_key' },
  model_not_allowed: { status: 403, type: 'invalid_request_error', code: 'model_not_allowed' },
  rpm_limit_exceeded: { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  tpm_limit_exceeded: { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded' },
};

// Serialize an authorization failure in the OpenAI error envelope so any stock client can read it.
export function sendAuthError(reply: FastifyReply, auth: AuthResult): FastifyReply {
  const denial: AuthDenial = auth.denial || 'invalid_token';
  const mapping = DENIAL_MAPPING[denial];

  const headers: Record<string, string> = {};
  if (mapping.status === 429) {
    const retryAfterSec = Math.max(1, Math.ceil((60_000 - (Date.now() % 60_000)) / 1000));
    headers['retry-after'] = String(retryAfterSec);
  }

  return reply
    .status(mapping.status)
    .headers(headers)
    .send({
      error: {
        message: auth.error || 'Unauthorized.',
        type: mapping.type,
        param: null,
        code: mapping.code,
      },
    });
}

let adminTokensSeeded = false;

// With the lifecycle feature on, env identities become database rows once so they can be listed,
// rotated, expired and revoked. INSERT ... DO NOTHING keeps a revoked env token revoked after a
// restart; changing the env value produces a new hash and therefore a new row.
function seedAdminTokens(): void {
  if (adminTokensSeeded || !CONFIG.tokenLifecycle.enabled) return;
  // DECISION: env-provisioned identities are recovery credentials. They stay non-expiring:
  // a restart does not extend a TTL, so a 30-day expiry would eventually lock every operator out
  // of the console with no in-band way back in. TTLs apply to tokens minted through the API.
  for (const identity of CONFIG.adminIdentities) {
    AdminTokenRepo.seedIfMissing({
      actor: identity.name,
      token_hash: hashToken(identity.token),
      token_prefix: identity.token.slice(0, 8),
      token_suffix: identity.token.slice(-4),
      expires_at: null,
    });
  }
  // Upgrade repair: earlier versions seeded env identities with CONFIG.defaultTtlDays. Clear that
  // deadline only for rows whose hash still matches an env token, so rotated-away credentials keep
  // whatever the operator set.
  for (const row of AdminTokenRepo.getAll()) {
    if (!row.is_active || row.expires_at === null) continue;
    if (CONFIG.adminIdentities.some((identity) => hashToken(identity.token) === row.token_hash)) {
      AdminTokenRepo.setExpiry(row.id, null);
    }
  }
  adminTokensSeeded = true;
}

// DECISION: The management API is a separate trust boundary from the /v1 data plane.
// Gateway keys are handed to downstream clients, so they must never be able to manage
// providers, upstream keys or issue further gateway keys.
// Opt-in lifecycle: the DB is the source of truth, so a revoked or expired admin token can no
// longer authenticate even though it is still present in the process environment.
function authenticateAdminFromStore(rawToken: string, request: FastifyRequest): AuthResult {
  try {
    seedAdminTokens();
    const record = AdminTokenRepo.getByHash(hashToken(rawToken));
    if (!record) {
      return denialResult('invalid_token', 'Invalid or revoked admin token.');
    }
    if (record.expires_at && Date.now() > record.expires_at) {
      return denialResult('expired_token', 'Admin token has expired.');
    }
    request.adminActor = record.actor;
    request.adminTokenId = record.id;
    return { authenticated: true, actor: record.actor };
  } catch {
    return denialResult('invalid_token', 'Admin token store unavailable.');
  }
}

// DECISION: Compare against every configured identity and pick the match afterwards, so the
// response time does not reveal how many tokens were tried or which one matched. The winning
// name becomes the actor on the request and in the audit trail; a shared legacy token is
// recorded as `owner` (see DEFAULT_ADMIN_ACTOR).
function authenticateAdminFromEnv(rawToken: string, request: FastifyRequest): AuthResult {
  let actor: string | null = null;
  for (const identity of CONFIG.adminIdentities) {
    if (constantTimeEquals(rawToken, identity.token) && actor === null) {
      actor = identity.name;
    }
  }

  if (!actor) {
    return denialResult('invalid_token', 'Invalid admin token.');
  }

  request.adminActor = actor;
  return { authenticated: true, actor };
}

export function authenticateAdmin(request: FastifyRequest): AuthResult {
  const rawToken = readBearerToken(request);
  if (!rawToken) {
    return {
      authenticated: false,
      denial: 'missing_token',
      error: 'Missing Authorization header. Expected: Bearer <KEYGATE_ADMIN_TOKEN>',
    };
  }

  return CONFIG.tokenLifecycle.enabled
    ? authenticateAdminFromStore(rawToken, request)
    : authenticateAdminFromEnv(rawToken, request);
}

// DECISION: Route matching and guard checks must agree on the request-target. The router
// percent-decodes and accepts absolute-form targets, so comparing the raw URL would let a
// request like `GET /%61pi/keys` or `GET http://host/api/keys` reach an admin route while
// the guard skips it. Every path check in this file goes through this normalizer instead.
export function normalizedPathname(url: string): string {
  let pathname = url.split('?')[0] ?? url;

  // Absolute-form request targets (proxy-style `GET http://host/path HTTP/1.1`).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      // Keep the raw value; the checks below then fail closed.
    }
  }

  // Percent-decode (best effort) so encoded segments cannot dodge the prefix check.
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Malformed escapes stay raw; they never match a registered route either.
  }

  // Collapse duplicate slashes and resolve `.` / `..` segments.
  const segments: string[] = [];
  for (const segment of pathname.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

export function isManagementPath(url: string): boolean {
  const pathname = normalizedPathname(url);
  return pathname === '/api' || pathname.startsWith('/api/') || pathname === '/metrics';
}

// The /v1 data plane authenticates in the route handler (pool scope needs the body), but the
// bearer token itself is checked in an onRequest hook so no body is ever parsed or buffered
// for an unauthenticated caller.
export function isDataPlanePath(url: string): boolean {
  const pathname = normalizedPathname(url);
  return pathname === '/v1' || pathname.startsWith('/v1/');
}

// Gateway-key pool scope for surfaces that address a provider directly (passthrough).
// A key restricted to specific pools may only reach providers that at least one of its
// allowed pools targets; `['*']` keeps unrestricted keys unrestricted.
export function isProviderReachableByKey(key: GatewayKeyRecord, providerId: string): boolean {
  let allowed: unknown;
  try {
    allowed = JSON.parse(key.allowed_aliases_json);
  } catch {
    return false;
  }
  if (!Array.isArray(allowed) || allowed.length === 0) return false;
  if (allowed.includes('*')) return true;

  for (const entry of allowed) {
    if (typeof entry !== 'string') continue;
    const alias = ModelAliasRepo.getByName(entry);
    if (!alias) continue;
    try {
      const targets = JSON.parse(alias.targets_json) as Array<{ provider_id?: unknown }>;
      if (Array.isArray(targets) && targets.some((t) => t?.provider_id === providerId)) {
        return true;
      }
    } catch {
      // A malformed target list simply grants no reachability.
    }
  }
  return false;
}
