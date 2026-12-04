import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { SCHEMA_SQL } from '../src/db/schema.js';
import {
  anonymizeBackup,
  assertBackupSignature,
  backupBaseName,
  backupDatabase,
  backupDatabaseWithProgress,
  blueGreenRestore,
  checkpointDatabase,
  cloneDatabase,
  compressFileBrotli,
  decompressFileBrotli,
  deepVerify,
  defaultBackupDir,
  decryptFile,
  diffBackups,
  dryRunRestore,
  encryptFile,
  isoWeekKey,
  lastBackupInfo,
  lastBackupSize,
  listPreMigrationSnapshots,
  materializeBackup,
  notifyBackupFailure,
  onlineBackupDatabase,
  pruneByRetention,
  restoreDatabase,
  restoreDiff,
  signBackup,
  snapshotBeforeDestructive,
  snapshotBeforeMigration,
  startBackupScheduler,
  stopBackupScheduler,
  verifyBackup,
  verifyBackupSignature,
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


describe('Encrypt/decrypt, retention, blue-green, dry-run', () => {
  it('encrypts and decrypts a backup round-trip', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const enc = path.join(dir, 'backup.enc');
    const dec = path.join(dir, 'backup.dec.sqlite');
    const pass = 'supersecret-passphrase-123';
    encryptFile(backup, enc, pass);
    decryptFile(enc, dec, pass);
    const v = verifyBackup(dec);
    expect(v.ok).toBe(true);
    expect(providerIds(dec)).toEqual(['p1']);
  });

  it('throws when decrypting with the wrong passphrase', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const enc = path.join(dir, 'backup.enc');
    const dec = path.join(dir, 'backup.dec.sqlite');
    encryptFile(backup, enc, 'right-passphrase-12345');
    expect(() => decryptFile(enc, dec, 'wrong-passphrase-99999')).toThrow();
  });

  it('pruneByRetention keeps daily and weekly slots', () => {
    const dir = tempDir();
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    // Span multiple weeks so both daily and weekly branches run.
    const offsets = [0, 8, 16, 24, 32];
    for (const off of offsets) {
      const name = `keygate.backup-off${off}.sqlite`;
      const full = path.join(backups, name);
      fs.writeFileSync(full, '');
      fs.utimesSync(full, new Date(now - off * day), new Date(now - off * day));
    }
    const removed = pruneByRetention(backups, 'keygate', 1, 2);
    // 1 daily + up to 2 weekly slots survive among 5 files
    const remaining = fs.readdirSync(backups);
    expect(remaining.length).toBeGreaterThanOrEqual(1);
    expect(remaining.length).toBeLessThanOrEqual(3);
    expect(removed.length + remaining.length).toBe(5);
  });

  it('blue-green restore swaps data and records a safety snapshot', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const db = new Database(dbPath);
    db.prepare("INSERT INTO providers (id, name, description, spec_yaml) VALUES ('p2','P2',null,'x')").run();
    db.close();
    expect(providerIds(dbPath)).toEqual(['p1', 'p2']);
    const result = blueGreenRestore(backup, dbPath);
    expect(providerIds(dbPath)).toEqual(['p1']);
    expect(result.safetySnapshot).not.toBeNull();
    expect(fs.existsSync(result.safetySnapshot!)).toBe(true);
  });

  it('dry-run restore reports counts without writing the target', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const target = path.join(dir, 'target.sqlite');
    const result = dryRunRestore(backup, target);
    expect(result.verification.ok).toBe(true);
    expect(result.sourceExists).toBe(true);
    expect(result.targetExists).toBe(false);
    expect(result.tableCounts.providers).toBe(1);
    expect(result.schemaVersion).not.toBeNull();
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe('Backup/ops follow-ups', () => {
  it('brotli compresses and decompresses round-trip', () => {
    const dir = tempDir();
    const src = path.join(dir, 'data.bin');
    const payload = 'hello-brotli-'.repeat(100);
    fs.writeFileSync(src, payload);
    const compressed = compressFileBrotli(src);
    expect(compressed.endsWith('.br')).toBe(true);
    const out = path.join(dir, 'out.bin');
    decompressFileBrotli(compressed, out);
    expect(fs.readFileSync(out, 'utf8')).toBe(payload);
  });

  it('onlineBackupDatabase produces a valid hot copy', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const dest = path.join(dir, 'hot.sqlite');
    const result = await onlineBackupDatabase(dbPath, dest);
    expect(result).toBe(dest);
    expect(verifyBackup(dest).ok).toBe(true);
    expect(providerIds(dest)).toEqual(['p1']);
  });

  it('signBackup + verifyBackupSignature round-trip', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const key = 'signing-key-123';
    signBackup(backup, key);
    expect(fs.existsSync(`${backup}.sig`)).toBe(true);
    expect(verifyBackupSignature(backup, key)).toBe(true);
    expect(verifyBackupSignature(backup, 'wrong-key')).toBe(false);
  });

  it('snapshotBeforeDestructive returns a pre-migration snapshot', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const snap = snapshotBeforeDestructive(dbPath);
    expect(fs.existsSync(snap)).toBe(true);
    expect(verifyBackup(snap).ok).toBe(true);
  });

  it('restoreDiff reports per-table deltas', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));
    const db = new Database(dbPath);
    db.prepare("INSERT INTO providers (id, name, description, spec_yaml) VALUES ('p2','P2',null,'x')").run();
    db.close();
    const diff = restoreDiff(backup, dbPath);
    const providers = diff.find((d) => d.table === 'providers');
    expect(providers).toBeDefined();
    expect(providers!.sourceCount).toBe(1);
    expect(providers!.targetCount).toBe(2);
    expect(providers!.delta).toBe(-1);
  });

  it('checkpointDatabase returns checkpoint fields', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const r = checkpointDatabase(dbPath);
    expect(typeof r.busy).toBe('number');
    expect(typeof r.log).toBe('number');
    expect(typeof r.checkpointed).toBe('number');
  });

  it('lastBackupSize returns the newest backup size', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const outDir = path.join(dir, 'backups');
    const first = backupDatabase(dbPath, outDir);
    const db = new Database(dbPath);
    for (let i = 0; i < 200; i += 1) {
      db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
        `p${i + 2}`,
        `Provider ${i + 2}`,
        null,
        'name: x'
      );
    }
    db.close();
    const second = backupDatabase(dbPath, outDir);
    const size = lastBackupSize(outDir);
    expect(size).toBe(fs.statSync(second).size);
    expect(size).not.toBe(fs.statSync(first).size);
  });

  it('GFS retention keeps monthly/yearly slots', () => {
    const dir = tempDir();
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const offsets = [0, 30, 60, 120, 200, 400];
    for (const off of offsets) {
      const name = `keygate.backup-off${off}.sqlite`;
      const full = path.join(backups, name);
      fs.writeFileSync(full, '');
      fs.utimesSync(full, new Date(now - off * day), new Date(now - off * day));
    }
    const removed = pruneByRetention(backups, 'keygate', 1, 1, 2, 1);
    const remaining = fs.readdirSync(backups);
    expect(removed.length + remaining.length).toBe(offsets.length);
    // The newest daily + one weekly + two monthly + one yearly slots survive.
    expect(remaining.sort()).toEqual(
      [
        'keygate.backup-off0.sqlite',
        'keygate.backup-off30.sqlite',
        'keygate.backup-off60.sqlite',
        'keygate.backup-off120.sqlite',
        'keygate.backup-off200.sqlite',
      ].sort()
    );
    expect(removed).toEqual(['keygate.backup-off400.sqlite']);
  });

  it('notifyBackupFailure is best-effort', async () => {
    await expect(notifyBackupFailure('http://127.0.0.1:1/none', { error: 'x' })).resolves.toBeUndefined();
  });
});

describe('backup audit regressions (D-2 to D-9)', () => {
  it('D-2: ISO week keys group every day of the same week', () => {
    // 2026-12-04 is a Friday; Sat/Sun belong to the same ISO week, Monday starts the next.
    const friday = isoWeekKey(new Date('2026-12-04T12:00:00Z'));
    expect(isoWeekKey(new Date('2026-12-05T12:00:00Z'))).toBe(friday);
    expect(isoWeekKey(new Date('2026-12-06T12:00:00Z'))).toBe(friday);
    expect(isoWeekKey(new Date('2026-12-07T12:00:00Z'))).not.toBe(friday);
    // ISO week-year belongs to the week's Thursday: 2025-12-29 is 2026-W01.
    expect(isoWeekKey(new Date('2025-12-29T12:00:00Z'))).toBe('2026-W01');
  });

  it('D-2: an all-zero GFS configuration prunes nothing', () => {
    const dir = tempDir();
    for (let i = 0; i < 3; i += 1) {
      fs.writeFileSync(path.join(dir, `keygate.backup-${i}.sqlite`), '');
    }
    expect(pruneByRetention(dir, 'keygate', 0, 0, 0, 0)).toEqual([]);
    expect(fs.readdirSync(dir)).toHaveLength(3);
  });

  it('D-2: the scheduler keeps its new backup when monthly/yearly tiers are disabled', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);

    vi.useFakeTimers();
    try {
      // 0.0001h = 360ms; daily/weekly are enabled, monthly/yearly are 0.
      startBackupScheduler(dbPath, 0.0001, 7, 30, 7, 4, 0, 0);
      vi.advanceTimersByTime(500);
    } finally {
      stopBackupScheduler();
      vi.useRealTimers();
    }

    const backups = fs.readdirSync(defaultBackupDir(dbPath)).filter((n) => n.endsWith('.sqlite'));
    expect(backups).toHaveLength(1);
    const backupPath = path.join(defaultBackupDir(dbPath), backups[0]!);
    expect(verifyBackup(backupPath).ok).toBe(true);
    expect(fs.existsSync(`${backupPath}.manifest.json`)).toBe(true);
  });

  it('D-3: writers and readers derive the backup directory and basename from the db path', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'custom-name.sqlite');
    createDatabase(dbPath);

    const backup = backupDatabase(dbPath);
    expect(path.dirname(backup)).toBe(defaultBackupDir(dbPath));
    expect(path.basename(backup).startsWith(`${backupBaseName(dbPath)}.backup-`)).toBe(true);
    expect(lastBackupInfo(defaultBackupDir(dbPath), backupBaseName(dbPath)).path).toBe(backup);
    // The old reader looked at <db dir> and therefore never saw a scheduled backup.
    expect(lastBackupInfo(path.dirname(dbPath), backupBaseName(dbPath)).path).toBeNull();
  });

  it('D-4: the container entrypoint uses the documented gate flag and never swallows a failure', () => {
    const entrypoint = fs.readFileSync(
      fileURLToPath(new URL('../../docker-entrypoint.sh', import.meta.url)),
      'utf8'
    );
    expect(entrypoint).toContain('KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE');
    expect(entrypoint).not.toContain('KEYGATE_BACKUP_BEFORE_MIGRATE');
    expect(entrypoint).not.toMatch(/backup-cli\.js backup[^\n]*\|\|\s*true/);
    expect(entrypoint).toContain('set -eu');
  });

  it('D-5: a malformed signature is invalid instead of throwing', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    fs.writeFileSync(`${backup}.sig`, 'not-hex-and-too-short');
    expect(() => verifyBackupSignature(backup, 'signing-key')).not.toThrow();
    expect(verifyBackupSignature(backup, 'signing-key')).toBe(false);
    expect(() => assertBackupSignature(backup, 'signing-key')).toThrow(/missing or invalid/);
  });

  it('D-5: a configured signing key requires a matching attestation', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    expect(() => assertBackupSignature(backup, 'signing-key')).toThrow(/missing or invalid/);
    signBackup(backup, 'signing-key');
    expect(() => assertBackupSignature(backup, 'signing-key')).not.toThrow();

    fs.appendFileSync(backup, 'tampered');
    expect(() => assertBackupSignature(backup, 'signing-key')).toThrow(/missing or invalid/);
    // Without a key the gate is opt-out, matching pre-existing deployments.
    expect(() => assertBackupSignature(backup, '')).not.toThrow();
  });

  it('D-6: a restore stages, verifies and leaves no temp file behind', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    const fresh = path.join(dir, 'restored.sqlite');
    const result = restoreDatabase(backup, fresh);
    expect(result.safetySnapshot).toBeNull();
    expect(verifyBackup(fresh).ok).toBe(true);
    const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.restore-'));
    expect(leftovers).toEqual([]);
  });

  it('D-6: an unusable source never touches the current database', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const before = fs.readFileSync(dbPath);
    const broken = path.join(dir, 'broken.sqlite');
    fs.writeFileSync(broken, 'not sqlite');

    expect(() => restoreDatabase(broken, dbPath)).toThrow();
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('D-7: progress backups create the directory, verify the result and refuse overwrite', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const dest = path.join(dir, 'nested', 'backups', 'manual.sqlite');

    await backupDatabaseWithProgress(dbPath, dest);
    expect(verifyBackup(dest).ok).toBe(true);
    await expect(backupDatabaseWithProgress(dbPath, dest)).rejects.toThrow(/Refusing to overwrite/);
  });

  it('D-8: brotli+encrypt archives round-trip through the materializer', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath, path.join(dir, 'backups'));

    const packed = `${backup}.br`;
    compressFileBrotli(backup, packed);
    const encrypted = `${packed}.enc`;
    encryptFile(packed, encrypted, 'materialize-passphrase');

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-materialize-'));
    try {
      const restored = materializeBackup(encrypted, workDir, {
        decrypt: true,
        decompress: true,
        passphrase: 'materialize-passphrase',
      });
      expect(verifyBackup(restored).ok).toBe(true);
      expect(providerIds(restored)).toEqual(['p1']);
      if (process.platform !== 'win32') {
        expect(fs.statSync(restored).mode & 0o777).toBe(0o600);
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('D-9: anonymized exports scrub chat history and provider specs', () => {
    const dir = tempDir();
    const src = path.join(dir, 'keygate.sqlite');
    createDatabase(src);
    const db = new Database(src);
    db.prepare(
      'UPDATE providers SET description = ?, spec_yaml = ? WHERE id = ?'
    ).run(
      'internal notes',
      'base_url: http://10.0.0.5:8080\nstatic_headers:\n  x-api-key: super-secret\n',
      'p1'
    );
    db.prepare(
      `INSERT INTO chat_history (id, trace_id, pool_name, provider_id, key_id, model, role, content)
       VALUES ('c1', 't1', 'pool', 'p1', 'k1', 'm', 'user', 'my private prompt')`
    ).run();
    db.prepare(
      `INSERT INTO admin_audit (id, actor, method, path, status_code) VALUES ('a1', 'owner', 'POST', '/api/keys', 200)`
    ).run();
    db.close();

    const out = path.join(dir, 'export.sqlite');
    anonymizeBackup(src, out);
    // Deleted content must not survive in a WAL sidecar of the export.
    expect(fs.existsSync(`${out}-wal`)).toBe(false);
    if (process.platform !== 'win32') {
      expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    }

    const anon = new Database(out, { readonly: true });
    try {
      expect((anon.prepare('SELECT COUNT(*) AS c FROM chat_history').get() as { c: number }).c).toBe(0);
      expect((anon.prepare('SELECT COUNT(*) AS c FROM admin_audit').get() as { c: number }).c).toBe(0);
      const provider = anon.prepare('SELECT description, spec_yaml FROM providers WHERE id = ?').get('p1') as {
        description: string | null;
        spec_yaml: string;
      };
      expect(provider.description).toBeNull();
      expect(provider.spec_yaml).toContain('redacted.invalid');
      expect(provider.spec_yaml).not.toContain('10.0.0.5');
      expect(provider.spec_yaml).not.toContain('super-secret');
    } finally {
      anon.close();
    }
  });
});
