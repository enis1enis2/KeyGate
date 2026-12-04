import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { keyFingerprint, knownKeyFingerprints } from '../crypto.js';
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

function readAppVersion(): string {
  try {
    // src/db/manifest.ts and dist/db/manifest.js both sit two levels below the package root.
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

const APP_VERSION = readAppVersion();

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
  try {
    schemaVersion = db.pragma('user_version', { simple: true }) as number;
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
    appVersion: APP_VERSION,
    keyFingerprint: keyFingerprint(),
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
  if (!options.ignoreKeyFingerprint && (!manifest.keyFingerprint || !accepted.includes(manifest.keyFingerprint))) {
    issues.push(
      `key fingerprint ${manifest.keyFingerprint ?? '(missing)'} does not match the configured master key; ` +
        'set KEYGATE_MASTER_KEY_PREVIOUS or restore with --ignore-manifest'
    );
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
