import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

dotenv.config();

const DEV_FALLBACK_MASTER_KEY = 'keygate_dev_only_master_key_never_use_in_production';
const DEV_FALLBACK_ADMIN_TOKEN = 'keygate_dev_only_admin_token';
const MIN_SECRET_LENGTH = 16;
const MIN_SECRET_DISTINCT_CHARS = 12;

// DECISION: The quickstart used to ship plausible-looking placeholders in .env.example.
// Those are longer than MIN_SECRET_LENGTH, so a copied .env booted with publicly known
// secrets. Reject anything that still looks like documentation text, at every NODE_ENV.
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /generate[_-]?a[_-]?random/i,
  /change[_-]?me/i,
  /placeholder/i,
  /example/i,
  /dev[_-]?only/i,
  /your[_-]?(master|admin|token|secret|key)/i,
  /insert[_-]?(a[_-]?)?(random|secret|token|key)/i,
  /replace[_-]?(me|with)/i,
  /(^|[^a-z0-9])x{6,}([^a-z0-9]|$)/i,
];

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function looksLikePlaceholder(value: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value));
}

function distinctCharacterCount(value: string): number {
  return new Set(value).size;
}

// DECISION: Secrets are required in production and fail fast at boot rather than
// silently falling back to a predictable value that would make stored keys decryptable.
function requireSecret(envName: string, devFallback: string, purpose: string): string {
  const raw = process.env[envName]?.trim();

  if (!raw) {
    if (isProduction()) {
      throw new Error(
        `[KeyGate] ${envName} must be set when NODE_ENV=production. ` +
          `Refusing to start ${purpose} with a publicly known default.`
      );
    }
    console.warn(
      `[KeyGate] WARNING: ${envName} is not set. Using an insecure development fallback for ${purpose}. ` +
        `Set ${envName} before deploying.`
    );
    return devFallback;
  }

  if (looksLikePlaceholder(raw)) {
    throw new Error(
      `[KeyGate] Placeholder secret detected in ${envName}. ` +
        `Generate a real value, e.g. \`openssl rand -hex 32\`, before starting KeyGate.`
    );
  }

  if (raw.length < MIN_SECRET_LENGTH) {
    throw new Error(`[KeyGate] ${envName} must be at least ${MIN_SECRET_LENGTH} characters long.`);
  }

  // Low entropy is a warning in development but a hard failure in production: a 16-character
  // secret made of two repeating characters is trivially guessable.
  if (distinctCharacterCount(raw) < MIN_SECRET_DISTINCT_CHARS) {
    const message =
      `[KeyGate] ${envName} has very low entropy (${distinctCharacterCount(raw)} distinct characters). ` +
      `Use a randomly generated secret (e.g. \`openssl rand -hex 32\`).`;
    if (isProduction()) throw new Error(message);
    console.warn(`WARNING: ${message}`);
  }

  return raw;
}

const rawMasterKey = requireSecret('KEYGATE_MASTER_KEY', DEV_FALLBACK_MASTER_KEY, 'encryption at rest');
const derivedMasterKey = crypto.createHash('sha256').update(rawMasterKey).digest();

// DECISION: Master-key rotation needs the old key while rows are re-encrypted. Previous keys
// are accepted for decryption only; every new write uses the current KEYGATE_MASTER_KEY.
const previousMasterKeys = (process.env.KEYGATE_MASTER_KEY_PREVIOUS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter((entry) => entry.length >= MIN_SECRET_LENGTH && !looksLikePlaceholder(entry))
  .map((entry) => crypto.createHash('sha256').update(entry).digest());

const adminToken = requireSecret('KEYGATE_ADMIN_TOKEN', DEV_FALLBACK_ADMIN_TOKEN, 'management API authentication');

export interface AdminIdentity {
  /** Actor name recorded on every management mutation this token performs. */
  name: string;
  token: string;
}

const ADMIN_ACTOR_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** The identity the legacy single KEYGATE_ADMIN_TOKEN is recorded as. */
export const DEFAULT_ADMIN_ACTOR = 'owner';

export function isValidAdminActorName(name: string): boolean {
  return ADMIN_ACTOR_PATTERN.test(name);
}

// DECISION: A single shared admin token cannot answer "who changed this" after an incident, but
// per-person credentials must not break the deployments that already run with one token. So
// KEYGATE_ADMIN_TOKEN stays and is recorded as `owner`, while KEYGATE_ADMIN_TOKENS adds named
// tokens (`ops:<token>,ci:<token>`). Every malformed entry is a boot failure: an entry that was
// silently ignored would look like working per-person credentials while collapsing to one actor.
export function parseAdminIdentities(primaryToken: string, rawNamed: string | undefined): AdminIdentity[] {
  const identities: AdminIdentity[] = [{ name: DEFAULT_ADMIN_ACTOR, token: primaryToken }];

  for (const entry of (rawNamed ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const separator = trimmed.indexOf(':');
    if (separator <= 0 || separator === trimmed.length - 1) {
      throw new Error(`[KeyGate] KEYGATE_ADMIN_TOKENS entry "${trimmed}" must be name:token.`);
    }

    const name = trimmed.slice(0, separator).trim().toLowerCase();
    const token = trimmed.slice(separator + 1).trim();

    if (!ADMIN_ACTOR_PATTERN.test(name)) {
      throw new Error(
        `[KeyGate] KEYGATE_ADMIN_TOKENS name "${name}" must be 1-32 lowercase letters, digits, dots, dashes or underscores.`
      );
    }
    if (token.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `[KeyGate] KEYGATE_ADMIN_TOKENS token for "${name}" must be at least ${MIN_SECRET_LENGTH} characters long.`
      );
    }
    if (looksLikePlaceholder(token)) {
      throw new Error(
        `[KeyGate] Placeholder token detected in KEYGATE_ADMIN_TOKENS for "${name}". ` +
          `Generate a real value, e.g. \`openssl rand -hex 32\`.`
      );
    }
    if (identities.some((identity) => identity.name === name)) {
      throw new Error(`[KeyGate] Duplicate admin identity "${name}" in KEYGATE_ADMIN_TOKENS.`);
    }
    if (identities.some((identity) => identity.token === token)) {
      throw new Error('[KeyGate] KEYGATE_ADMIN_TOKENS reuses a token already assigned to another identity.');
    }

    identities.push({ name, token });
  }

  return identities;
}

function parsePositiveInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseNumber(name: string, fallback: number): number {
  const parsed = Number.parseFloat(process.env[name] ?? '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

function parseCsv(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export type EgressPolicyName = 'any' | 'no-private' | 'allowlist';

export interface EgressPolicyConfig {
  policy: EgressPolicyName;
  allowlist: string[];
}

export interface TokenLifecycleConfig {
  /** Opt-in: when false, admin tokens stay purely env-backed and the new endpoints are disabled. */
  enabled: boolean;
  /** Default lifetime for newly issued or rotated tokens when the feature is enabled. */
  defaultTtlDays: number;
  /** Break-glass: allow rotating another actor's token. Off by default so audit stays attributable. */
  allowCrossActorAdmin: boolean;
}

const EGRESS_POLICIES: readonly EgressPolicyName[] = ['any', 'no-private', 'allowlist'];

// DECISION: Outbound fetches are unrestricted by default. Local providers on localhost/LAN
// are a supported deployment, so a typo in an operator's env must be a boot failure rather
// than a silent narrowing or widening of egress.
function parseEgressPolicy(): EgressPolicyName {
  const raw = (process.env.KEYGATE_EGRESS_POLICY ?? 'any').trim().toLowerCase();
  if ((EGRESS_POLICIES as readonly string[]).includes(raw)) return raw as EgressPolicyName;
  throw new Error(
    `[KeyGate] Unknown KEYGATE_EGRESS_POLICY "${raw}". Use one of: ${EGRESS_POLICIES.join(', ')}.`
  );
}

const egressPolicy = parseEgressPolicy();
const egressAllowlist = parseCsv('KEYGATE_EGRESS_ALLOWLIST');
if (egressPolicy === 'allowlist' && egressAllowlist.length === 0) {
  throw new Error(
    '[KeyGate] KEYGATE_EGRESS_POLICY=allowlist requires KEYGATE_EGRESS_ALLOWLIST to name at least one host.'
  );
}

// Fastify accepts `true` (trust every hop) or a list of proxy CIDRs/addresses.
// Trusting every hop is only safe when KeyGate is the only ingress on the host.
function parseTrustProxy(): boolean | string | string[] {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  return entries.length === 1 ? entries[0]! : entries;
}

const requireAuth = parseBool('KEYGATE_REQUIRE_AUTH', true);
if (isProduction() && !requireAuth) {
  throw new Error(
    '[KeyGate] KEYGATE_REQUIRE_AUTH=false is refused when NODE_ENV=production. ' +
      'It disables gateway-key authentication and attribution entirely. ' +
      'Set KEYGATE_REQUIRE_AUTH=true, or run with NODE_ENV=development for offline debugging.'
  );
}

export const CONFIG = {
  port: parsePositiveInt('PORT', 3000),
  host: process.env.HOST || '0.0.0.0',
  masterKey: derivedMasterKey,
  previousMasterKeys,
  adminToken,
  adminIdentities: parseAdminIdentities(adminToken, process.env.KEYGATE_ADMIN_TOKENS),
  dbPath: process.env.KEYGATE_DB_PATH || path.resolve(process.cwd(), 'data', 'keygate.sqlite'),
  requireAuth,
  // Empty list means "same-origin only": no CORS headers are emitted.
  corsOrigins: parseCsv('CORS_ORIGINS'),
  trustProxy: parseTrustProxy(),
  egress: { policy: egressPolicy, allowlist: egressAllowlist } satisfies EgressPolicyConfig,
  tokenLifecycle: {
    enabled: parseBool('KEYGATE_TOKEN_LIFECYCLE_ENABLED', false),
    defaultTtlDays: parseNonNegativeInt('KEYGATE_TOKEN_TTL_DAYS', 30),
    allowCrossActorAdmin: parseBool('KEYGATE_ALLOW_CROSS_ACTOR_TOKEN_ADMIN', false),
  } satisfies TokenLifecycleConfig,
  backup: {
    intervalHours: parseNonNegativeInt('KEYGATE_BACKUP_INTERVAL_HOURS', 0),
    retentionCount: parsePositiveInt('KEYGATE_BACKUP_RETENTION_COUNT', 7),
    retentionDays: parseNonNegativeInt('KEYGATE_BACKUP_RETENTION_DAYS', 30),
    requiredBeforeMigrate: parseBool('KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE', false),
    requiredWithinHours: parseNonNegativeInt('KEYGATE_BACKUP_REQUIRED_WITHIN_HOURS', 24),
    passphrase: process.env.KEYGATE_BACKUP_PASSPHRASE || '',
    alertWebhook: process.env.KEYGATE_BACKUP_ALERT_WEBHOOK || '',
    staleAfterHours: parseNonNegativeInt('KEYGATE_BACKUP_STALE_AFTER_HOURS', 48),
    verifyIntervalHours: parseNonNegativeInt('KEYGATE_BACKUP_VERIFY_INTERVAL_HOURS', 168),
    verifyCount: parsePositiveInt('KEYGATE_BACKUP_VERIFY_COUNT', 3),
    maxDirBytes: parseNonNegativeInt('KEYGATE_BACKUP_MAX_DIR_BYTES', 0),
    minFreeBytes: parseNonNegativeInt('KEYGATE_BACKUP_MIN_FREE_BYTES', 0),
    heartbeatUrl: process.env.KEYGATE_BACKUP_HEARTBEAT_URL || '',
    immutableDir: process.env.KEYGATE_BACKUP_IMMUTABLE_DIR || '',
    gfs: {
      daily: parseNonNegativeInt('KEYGATE_BACKUP_GFS_DAILY', 7),
      weekly: parseNonNegativeInt('KEYGATE_BACKUP_GFS_WEEKLY', 4),
      monthly: parseNonNegativeInt('KEYGATE_BACKUP_GFS_MONTHLY', 12),
      yearly: parseNonNegativeInt('KEYGATE_BACKUP_GFS_YEARLY', 3),
    },
  },
  restoreDrill: {
    intervalHours: parseNonNegativeInt('KEYGATE_RESTORE_DRILL_INTERVAL_HOURS', 0),
    timeoutMs: parsePositiveInt('KEYGATE_RESTORE_DRILL_TIMEOUT_MS', 30000),
  },
  logLevel: process.env.LOG_LEVEL || 'info',
  metricsRetentionDays: parsePositiveInt('METRICS_RETENTION_DAYS', 30),
  // DECISION: Chat prompt/response history is opt-out because it may contain private data.
  // Disable it in shared deployments with HISTORY_ENABLED=false.
  historyEnabled: parseBool('HISTORY_ENABLED', true),
  // HSTS is only meaningful over TLS; enable it in production by default, opt out with ENABLE_HSTS=false.
  enableHsts: parseBool('ENABLE_HSTS', isProduction()),
  rateLimit: {
    globalMax: parsePositiveInt('RATE_LIMIT_MAX', 300),
    v1Max: parsePositiveInt('RATE_LIMIT_V1_MAX', 120),
    timeWindowMs: parsePositiveInt('RATE_LIMIT_WINDOW_MS', 60_000),
  },
  circuitBreaker: {
    failureThreshold: parsePositiveInt('CB_FAILURE_THRESHOLD', 3),
    successRateThreshold: parseNumber('CB_SUCCESS_RATE_THRESHOLD', 0.7),
    baseCooldownMs: parsePositiveInt('CB_BASE_COOLDOWN_MS', 5000),
    maxCooldownMs: parsePositiveInt('CB_MAX_COOLDOWN_MS', 300_000),
    quotaCooldownMs: parsePositiveInt('CB_QUOTA_COOLDOWN_MS', 86_400_000), // 24 hours
  },
  defaultTimeoutMs: parsePositiveInt('DEFAULT_TIMEOUT_MS', 30_000),
  // Largest multipart upload the gateway will buffer for image/audio endpoints.
  maxUploadBytes: parsePositiveInt('MAX_UPLOAD_BYTES', 64 * 1024 * 1024),
};
