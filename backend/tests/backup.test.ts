import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { SCHEMA_SQL } from '../src/db/schema.js';
import {
  anonymizeBackup,
  backupDatabase,
  cloneDatabase,
  deepVerify,
  diffBackups,
  listPreMigrationSnapshots,
  restoreDatabase,
  snapshotBeforeMigration,
  verifyBackup,
} from '../src/db/backup.js';

const FIXTURES = path.join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures');
const LEGACY_SCHEMA_SQL = fs.readFileSync(path.join(FIXTURES, 'legacy-schema-v0.sql'), 'utf8');

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-backup-'));
  dirs.push(dir);
  return dir;
}

function createDatabase(file: string): void {
  const db = new Database(file);
  db.exec(SCHEMA_SQL);
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    'p1',
    'Provider 1',
    null,
    'name: p1\n'
  );
  db.close();
}

function providerIds(file: string): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare('SELECT id FROM providers ORDER BY id').all() as Array<{ id: string }>).map(
      (row) => row.id
    );
  } finally {
    db.close();
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite backup and restore', () => {
  it('writes a verified snapshot to the backup directory', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);

    const outDir = path.join(dir, 'backups');
    const backup = backupDatabase(dbPath, outDir);

    expect(path.dirname(backup)).toBe(outDir);
    expect(path.basename(backup)).toContain('.backup-');
    expect(fs.statSync(backup).size).toBeGreaterThan(0);
    const verification = verifyBackup(backup);
    expect(verification.ok).toBe(true);
    expect(verification.integrity).toBe('ok');
    expect(verification.tables).toContain('providers');
    expect(providerIds(backup)).toEqual(['p1']);
  });

  it('restores a snapshot, keeps a safety copy and removes stale WAL files', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    const live = new Database(dbPath);
    live.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
      'p2',
      'Provider 2',
      null,
      'name: p2\n'
    );
    live.close();
    fs.writeFileSync(`${dbPath}-wal`, 'stale wal');
    fs.writeFileSync(`${dbPath}-shm`, 'stale shm');

    const result = restoreDatabase(backup, dbPath);

    expect(result.safetySnapshot).not.toBeNull();
    expect(verifyBackup(result.safetySnapshot!).ok).toBe(true);
    expect(verifyBackup(dbPath).ok).toBe(true);
    expect(providerIds(dbPath)).toEqual(['p1']);
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it('rejects a file that is not a usable backup', () => {
    const dir = tempDir();
    const notADatabase = path.join(dir, 'broken.sqlite');
    fs.writeFileSync(notADatabase, 'this is not sqlite');

    const verification = verifyBackup(notADatabase);
    expect(verification.ok).toBe(false);
    expect(() => restoreDatabase(notADatabase, path.join(dir, 'target.sqlite'))).toThrow(
      /not a usable KeyGate backup|not a database/i
    );
  });

  it('keeps only the newest pre-migration snapshots', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const db = new Database(dbPath);

    for (let i = 0; i < 4; i += 1) {
      snapshotBeforeMigration(db, dbPath);
    }

    expect(listPreMigrationSnapshots(dbPath)).toHaveLength(3);
    db.close();
  });

  it('snapshots an existing database once, before getDb applies migrations', async () => {
    const { CONFIG } = await import('../src/config.js');
    const { getDb, closeDb } = await import('../src/db/index.js');

    const legacy = new Database(CONFIG.dbPath);
    legacy.exec(LEGACY_SCHEMA_SQL);
    legacy.close();
    expect(listPreMigrationSnapshots(CONFIG.dbPath)).toHaveLength(0);

    getDb();
    const snapshots = listPreMigrationSnapshots(CONFIG.dbPath);
    expect(snapshots).toHaveLength(1);
    const verification = verifyBackup(path.join(path.dirname(CONFIG.dbPath), snapshots[0]!));
    expect(verification.ok).toBe(true);

    // A restart on the current schema version must not create a snapshot every boot.
    closeDb();
    getDb();
    expect(listPreMigrationSnapshots(CONFIG.dbPath)).toHaveLength(1);
  });
});

describe('Extended backup features', () => {
  it('deep verifies a valid backup', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const result = deepVerify(backup);
    expect(result.ok).toBe(true);
    expect(result.foreignKeyErrors).toHaveLength(0);
    expect(result.invariantErrors).toHaveLength(0);
  });

  it('clones a database and preserves rows', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const clone = path.join(dir, 'clone.sqlite');
    cloneDatabase(dbPath, clone);
    expect(providerIds(clone)).toEqual(['p1']);
  });

  it('anonymizes a backup', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const anon = path.join(dir, 'anon.sqlite');
    anonymizeBackup(backup, anon);
    const v = verifyBackup(anon);
    expect(v.ok).toBe(true);
  });

  it('diffs two backups', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const b1 = backupDatabase(dbPath, path.join(dir, 'backups'));
    const diff = diffBackups(b1, b1);
    expect(diff.providers).toEqual({ a: 1, b: 1 });
  });
});
