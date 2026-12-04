import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';
import {
  anonymizeBackup,
  backupDatabase,
  dryRunRestore,
  pruneBackups,
  restoreDatabase,
  signBackup,
  verifyBackup,
} from '../src/db/backup.js';
import {
  manifestPath,
  sha256File,
  verifyBackupManifest,
  type BackupManifest,
} from '../src/db/manifest.js';
import { CONFIG } from '../src/config.js';
import { encryptSecret, keyFingerprint } from '../src/crypto.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-manifest-'));
  dirs.push(dir);
  return dir;
}

function createDatabase(file: string): void {
  const db = new Database(file);
  db.exec(SCHEMA_SQL);
  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    'p1',
    'Provider 1',
    null,
    'name: p1\n'
  );
  db.close();
}

function readManifest(file: string): BackupManifest {
  return JSON.parse(fs.readFileSync(manifestPath(file), 'utf8')) as BackupManifest;
}

function writeManifest(file: string, manifest: BackupManifest): void {
  fs.writeFileSync(manifestPath(file), JSON.stringify(manifest, null, 2));
}


const ALGORITHM = 'aes-256-gcm';
const previousKeys: Buffer[] = [];

function encryptWith(
  key: Buffer,
  plainText: string
): { encrypted: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return { encrypted, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

function insertApiKey(
  file: string,
  id: string,
  sealed: { encrypted: string; iv: string; tag: string }
): void {
  const db = new Database(file);
  db.prepare(
    `INSERT INTO api_keys (id, provider_id, key_name, encrypted_key, iv, tag, key_prefix, key_suffix)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, 'p1', id, sealed.encrypted, sealed.iv, sealed.tag, 'kg-live', 'abcd');
  db.close();
}

afterEach(() => {
  while (previousKeys.length > 0) {
    const key = previousKeys.pop()!;
    const index = CONFIG.previousMasterKeys.findIndex((candidate) => candidate.equals(key));
    if (index >= 0) CONFIG.previousMasterKeys.splice(index, 1);
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backup sidecar manifest', () => {
  it('records checksum, versions, row counts and key fingerprint', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    expect(fs.existsSync(manifestPath(backup))).toBe(true);
    const manifest = readManifest(backup);
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.sha256).toBe(sha256File(backup));
    expect(manifest.sizeBytes).toBe(fs.statSync(backup).size);
    expect(manifest.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(manifest.appVersion.length).toBeGreaterThan(0);
    expect(manifest.keyFingerprints).toEqual([keyFingerprint()]);
    expect(manifest.keyFingerprint).toBe(keyFingerprint());
    expect(manifest.tables.providers).toBe(1);
    expect(manifest.tables.api_keys).toBe(0);
  });

  it('records an explicit build version instead of the constant package version', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const previous = process.env.KEYGATE_BUILD_VERSION;
    process.env.KEYGATE_BUILD_VERSION = 'v9.9.9-test';
    try {
      const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
      expect(readManifest(backup).appVersion).toBe('v9.9.9-test');
    } finally {
      if (previous === undefined) delete process.env.KEYGATE_BUILD_VERSION;
      else process.env.KEYGATE_BUILD_VERSION = previous;
    }
  });

  it('rejects a snapshot whose rows no configured key can decrypt', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    insertApiKey(dbPath, 'foreign', encryptWith(crypto.randomBytes(32), 'sk-foreign'));

    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const manifest = readManifest(backup);
    expect(manifest.keyFingerprint).toBe('unknown');
    expect(manifest.keyFingerprints).toEqual([]);

    const check = verifyBackupManifest(backup);
    expect(check.ok).toBe(false);
    expect(check.issues.join(' ')).toMatch(/key fingerprint unknown/);
  });

  it('records keys that can decrypt a snapshot taken during a master-key rotation', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);

    const previousKey = crypto.createHash('sha256').update('previous_key_for_rotation_test').digest();
    insertApiKey(dbPath, 'old-1', encryptWith(previousKey, 'sk-retired-1'));
    insertApiKey(dbPath, 'old-2', encryptWith(previousKey, 'sk-retired-2'));
    insertApiKey(dbPath, 'new-1', encryptSecret('sk-current'));

    CONFIG.previousMasterKeys.push(previousKey);
    previousKeys.push(previousKey);

    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const manifest = readManifest(backup);
    expect(manifest.keyFingerprint).toBe(keyFingerprint(previousKey));
    expect(manifest.keyFingerprints).toEqual(
      expect.arrayContaining([keyFingerprint(), keyFingerprint(previousKey)])
    );
    expect(manifest.keyFingerprints).toHaveLength(2);
    expect(verifyBackupManifest(backup).ok).toBe(true);
  });

  it('blocks a restore when the snapshot no longer matches its checksum', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    fs.appendFileSync(backup, 'corruption');

    const check = verifyBackupManifest(backup);
    expect(check.ok).toBe(false);
    expect(check.issues.join(' ')).toMatch(/checksum mismatch/);

    const target = path.join(dir, 'restored.sqlite');
    expect(() => restoreDatabase(backup, target)).toThrow(/manifest check failed/i);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('blocks a backup whose schema is newer than this build, with an explicit override', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const manifest = readManifest(backup);
    manifest.schemaVersion = CURRENT_SCHEMA_VERSION + 1;
    writeManifest(backup, manifest);

    const target = path.join(dir, 'restored.sqlite');
    expect(() => restoreDatabase(backup, target)).toThrow(/newer than this build/);
    expect(fs.existsSync(target)).toBe(false);

    const result = restoreDatabase(backup, target, { allowManifestMismatch: true });
    expect(result.restoredFrom).toBe(backup);
    expect(verifyBackup(target).ok).toBe(true);
  });

  it('blocks a backup made with a different master key, with an explicit override', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const manifest = readManifest(backup);
    manifest.keyFingerprint = 'sha256:deadbeefdeadbeef';
    writeManifest(backup, manifest);

    const target = path.join(dir, 'restored.sqlite');
    expect(() => restoreDatabase(backup, target)).toThrow(/key fingerprint/);
    expect(fs.existsSync(target)).toBe(false);

    const result = restoreDatabase(backup, target, { allowManifestMismatch: true });
    expect(result.restoredFrom).toBe(backup);
    expect(verifyBackup(target).ok).toBe(true);
  });

  it('allows a legacy backup that has no manifest', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    fs.rmSync(manifestPath(backup));

    expect(verifyBackupManifest(backup)).toEqual({ ok: true, manifest: null, issues: [] });

    const target = path.join(dir, 'restored.sqlite');
    const result = restoreDatabase(backup, target);
    expect(result.restoredFrom).toBe(backup);
    expect(verifyBackup(target).ok).toBe(true);
  });

  it('surfaces manifest problems in a dry run without writing the target', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    fs.appendFileSync(backup, 'corruption');

    const target = path.join(dir, 'target.sqlite');
    const info = dryRunRestore(backup, target);
    expect(info.manifest.ok).toBe(false);
    expect(info.manifest.issues.join(' ')).toMatch(/checksum mismatch/);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('removes the manifest and signature when pruning a backup', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    signBackup(backup, 'signing-key');

    expect(fs.existsSync(manifestPath(backup))).toBe(true);
    expect(fs.existsSync(`${backup}.sig`)).toBe(true);

    pruneBackups(path.dirname(backup), 'keygate', 0, 0);

    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(manifestPath(backup))).toBe(false);
    expect(fs.existsSync(`${backup}.sig`)).toBe(false);
  });

  it('regenerates the manifest after an anonymized export mutates the snapshot', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const anon = path.join(dir, 'anon.sqlite');

    anonymizeBackup(backup, anon);

    const check = verifyBackupManifest(anon);
    expect(check.ok).toBe(true);
    expect(check.manifest?.sha256).toBe(sha256File(anon));
  });
});
