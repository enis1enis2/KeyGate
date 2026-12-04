import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import {
  decryptSecretWithKey,
  keyFingerprint,
  knownKeyFingerprints,
  masterKeyCandidates,
} from '../crypto.js';
import { CURRENT_SCHEMA_VERSION } from './migrations.js';

/** Sidecar written next to every snapshot. */
export const BACKUP_MANIFEST_SUFFIX = '.manifest.json';
export const BACKUP_MANIFEST_VERSION = 1;

export interface BackupManifest {
  manifestVersion: number;
  file: string;
  createdAt: string;
  sha256: string;
  sizeBytes: number;
  schemaVersion: number;
  appVersion: string;
  keyFingerprint: string;
  /** Every configured master key needed to decrypt rows; absent on legacy manifests. */
  keyFingerprints?: string[];
  /** Row count per table, or -1 when a table cannot be counted. */
  tables: Record<string, number>;
}

export interface ManifestCheck {
  ok: boolean;
  manifest: BackupManifest | null;
  issues: string[];
}

export interface ManifestVerifyOptions {
  /** Treat a missing manifest as a failure (used by `verify --require-manifest`). */
  requireManifest?: boolean;
  /** Schema version of the running build; defaults to CURRENT_SCHEMA_VERSION. */
  currentSchemaVersion?: number;
  /** Fingerprints accepted for the restore; defaults to current + previous master keys. */
  acceptedKeyFingerprints?: string[];
  /** Return the result instead of throwing on a mismatch. */
  allowMismatch?: boolean;
  /** Skip the master-key fingerprint check (periodic integrity verification of old backups). */
  ignoreKeyFingerprint?: boolean;
}

function readPackageVersion(): string {
  try {
    // src/db/manifest.ts and dist/db/manifest.js both sit two levels below the package root.
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function readGitSha(): string | null {
  try {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const sha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Meaningful build identity for a snapshot: an explicit `KEYGATE_BUILD_VERSION` (release tag or
 * CI-provided value), then `ref@sha` from GitHub, then the local git SHA, then the package version.
 * The package version alone is constant across releases and made manifests indistinguishable.
 */
function resolveAppVersion(): string {
  const explicit = process.env.KEYGATE_BUILD_VERSION?.trim();
  if (explicit) return explicit;

  const sha = process.env.GITHUB_SHA?.trim() || readGitSha();
  const ref = process.env.GITHUB_REF_NAME?.trim();
  if (sha && ref) return `${ref}@${sha.slice(0, 12)}`;
  if (sha) return `${readPackageVersion()}+${sha.slice(0, 12)}`;
  return readPackageVersion();
}

interface KeyRow {
  encrypted_key: string;
  iv: string;
  tag: string;
}

/**
 * Picks a key that can actually decrypt the snapshot. During a rotation a snapshot can contain
 * rows written with the previous key (or a mix of both), so recording the current key blindly is
 * misleading. The primary fingerprint is the key that decrypts the most rows; the full list is
 * every key needed to read the snapshot, which verification requires the restore host to have.
 */
function detectKeyFingerprints(rows: KeyRow[]): { primary: string; all: string[] } {
  if (rows.length === 0) {
    const fingerprint = keyFingerprint();
    return { primary: fingerprint, all: [fingerprint] };
  }

  const candidates = masterKeyCandidates();
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const candidate of candidates) {
      try {
        decryptSecretWithKey(candidate.key, row.encrypted_key, row.iv, row.tag);
        counts.set(candidate.fingerprint, (counts.get(candidate.fingerprint) ?? 0) + 1);
        break;
      } catch {
        // Try the next candidate; GCM authentication rejects a wrong key.
      }
    }
  }

  // Candidate order is current first, so a tie still reflects the current key.
  const all = candidates.map((candidate) => candidate.fingerprint).filter((fp) => counts.has(fp));
  if (all.length === 0) return { primary: 'unknown', all: [] };
  let primary = all[0]!;
  for (const fingerprint of all) {
    if ((counts.get(fingerprint) ?? 0) > (counts.get(primary) ?? 0)) primary = fingerprint;
  }
  return { primary, all };
}

export function manifestPath(file: string): string {
  return `${file}${BACKUP_MANIFEST_SUFFIX}`;
}

export function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Writes `<snapshot>.manifest.json`: checksum, schema/app versions, per-table row counts and the
 * fingerprint of the master key that encrypted the rows. Regenerate it after mutating a snapshot
 * (for example an anonymized export), otherwise the checksum no longer describes the file.
 */
export function writeBackupManifest(file: string): BackupManifest {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  let schemaVersion = 0;
  const tables: Record<string, number> = {};
  let keyInfo = detectKeyFingerprints([]);
  try {
    schemaVersion = db.pragma('user_version', { simple: true }) as number;
    try {
      const keyRows = db
        .prepare('SELECT encrypted_key, iv, tag FROM api_keys')
        .all() as KeyRow[];
      keyInfo = detectKeyFingerprints(keyRows);
    } catch {
      // Older schemas may lack the table or its encrypted columns; keep the current-key default.
    }
    const names = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const name of names) {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as { c: number };
        tables[name] = row.c;
      } catch {
        tables[name] = -1;
      }
    }
  } finally {
    db.close();
  }

  const manifest: BackupManifest = {
    manifestVersion: BACKUP_MANIFEST_VERSION,
    file: path.basename(file),
    createdAt: new Date().toISOString(),
    sha256: sha256File(file),
    sizeBytes: fs.statSync(file).size,
    schemaVersion,
    appVersion: resolveAppVersion(),
    keyFingerprint: keyInfo.primary,
    keyFingerprints: keyInfo.all,
    tables,
  };
  fs.writeFileSync(manifestPath(file), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

/**
 * Checks a snapshot against its sidecar: the SHA-256 catches corruption or tampering, a newer
 * schema is incompatible with this build, and a key fingerprint mismatch means the configured
 * master keys cannot decrypt the rows. A missing manifest is allowed for legacy backups unless
 * `requireManifest` is set.
 */
export function verifyBackupManifest(
  file: string,
  options: ManifestVerifyOptions = {}
): ManifestCheck {
  const sidecar = manifestPath(file);
  if (!fs.existsSync(sidecar)) {
    return options.requireManifest
      ? { ok: false, manifest: null, issues: ['manifest is missing'] }
      : { ok: true, manifest: null, issues: [] };
  }

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(sidecar, 'utf8')) as BackupManifest;
  } catch (err) {
    return {
      ok: false,
      manifest: null,
      issues: [`manifest is unreadable: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!manifest || typeof manifest !== 'object' || typeof manifest.sha256 !== 'string') {
    return { ok: false, manifest: null, issues: ['manifest is malformed'] };
  }

  const issues: string[] = [];
  if (manifest.manifestVersion !== BACKUP_MANIFEST_VERSION) {
    issues.push(`unsupported manifest version ${String(manifest.manifestVersion)}`);
  }

  try {
    if (manifest.sha256 !== sha256File(file)) {
      issues.push('checksum mismatch (the snapshot changed or is corrupted)');
    }
    if (typeof manifest.sizeBytes === 'number' && manifest.sizeBytes !== fs.statSync(file).size) {
      issues.push(`size mismatch: manifest ${manifest.sizeBytes} bytes, file ${fs.statSync(file).size} bytes`);
    }
  } catch (err) {
    issues.push(`cannot read snapshot: ${err instanceof Error ? err.message : String(err)}`);
  }

  const currentSchemaVersion = options.currentSchemaVersion ?? CURRENT_SCHEMA_VERSION;
  if (typeof manifest.schemaVersion !== 'number') {
    issues.push('schema version is missing');
  } else if (manifest.schemaVersion > currentSchemaVersion) {
    issues.push(
      `backup schema ${manifest.schemaVersion} is newer than this build (${currentSchemaVersion}); upgrade KeyGate before restoring`
    );
  }

  const accepted = options.acceptedKeyFingerprints ?? knownKeyFingerprints();
  if (!options.ignoreKeyFingerprint) {
    // New manifests list every key needed to read the snapshot. A mixed mid-rotation snapshot
    // therefore requires both keys to be configured, not just one of them.
    const required = Array.from(
      new Set(
        [manifest.keyFingerprint, ...(manifest.keyFingerprints ?? [])].filter(
          (fingerprint): fingerprint is string =>
            typeof fingerprint === 'string' && fingerprint.length > 0
        )
      )
    );
    const missing = required.filter((fingerprint) => !accepted.includes(fingerprint));
    if (required.length === 0 || missing.length > 0) {
      issues.push(
        `key fingerprint ${missing.join(', ') || manifest.keyFingerprint || '(missing)'} does not match the configured master key; ` +
          'set KEYGATE_MASTER_KEY_PREVIOUS or restore with --ignore-manifest'
      );
    }
  }

  return { ok: issues.length === 0, manifest, issues };
}

/** Fail-closed wrapper used by restore paths, with an explicit `--ignore-manifest` escape hatch. */
export function assertBackupManifest(file: string, options: ManifestVerifyOptions = {}): ManifestCheck {
  const check = verifyBackupManifest(file, options);
  if (!check.ok && !options.allowMismatch) {
    throw new Error(
      `Backup manifest check failed for ${path.basename(file)}: ${check.issues.join('; ')}`
    );
  }
  return check;
}
