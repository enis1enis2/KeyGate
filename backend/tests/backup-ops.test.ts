import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';
import {
  backupDatabase,
  backupDirStats,
  backupStatePath,
  copyBackupImmutable,
  defaultBackupDir,
  getBackupOpsStatus,
  planByRetention,
  planPruneBackups,
  readBackupState,
  recordBackupSuccess,
  startBackupScheduler,
  stopBackupScheduler,
  verifyImmutableCopies,
  verifyRecentBackups,
  writeBackupState,
} from '../src/db/backup.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-backup-ops-'));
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
    'name: p1'
  );
  db.close();
}

afterEach(() => {
  stopBackupScheduler();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backup operations', () => {
  it('persists scheduler state and reports staleness', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);

    const state = readBackupState(dbPath);
    expect(state.lastSuccessAt).toBeNull();
    state.lastSuccessAt = new Date(Date.now() - 72 * 3_600_000).toISOString();
    state.lastVerifiedAt = new Date().toISOString();
    writeBackupState(dbPath, state);

    expect(fs.existsSync(backupStatePath(dbPath))).toBe(true);
    const reread = readBackupState(dbPath);
    expect(reread.lastSuccessAt).toBe(state.lastSuccessAt);
    expect(getBackupOpsStatus(dbPath, { staleAfterHours: 48 }).stale).toBe(true);
  });

  it('counts backups and bytes in the backup directory', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const first = backupDatabase(dbPath);
    const second = backupDatabase(dbPath);

    const stats = backupDirStats(defaultBackupDir(dbPath), 'keygate');
    expect(stats.count).toBe(2);
    expect(stats.totalBytes).toBe(fs.statSync(first).size + fs.statSync(second).size);
    expect(stats.newestSize).toBe(fs.statSync(second).size);
    expect(stats.freeBytes === null || stats.freeBytes > 0).toBe(true);
  });

  it('re-verifies old backups and catches checksum corruption', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath);

    expect(verifyRecentBackups(defaultBackupDir(dbPath), 'keygate', 3)).toMatchObject({
      checked: 1,
      failed: 0,
    });

    fs.appendFileSync(backup, Buffer.from('corrupted'));
    const summary = verifyRecentBackups(defaultBackupDir(dbPath), 'keygate', 3);
    expect(summary.failed).toBe(1);
    expect(summary.errors.join(' ')).toMatch(/checksum mismatch|size mismatch/);
  });

  it('previews retention without deleting anything', () => {
    const dir = tempDir();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    for (const offset of [0, 10, 40, 200]) {
      const file = path.join(dir, `keygate.backup-${offset}.sqlite`);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, new Date(now - offset * day), new Date(now - offset * day));
    }

    const plan = planByRetention(dir, 'keygate', 1, 1, 0, 0);
    expect(plan.filter((entry) => entry.keep).length).toBe(2);
    expect(plan.filter((entry) => !entry.keep).every((entry) => entry.reason === 'excess')).toBe(true);
    expect(fs.readdirSync(dir)).toHaveLength(4);

    const countPlan = planPruneBackups(dir, 'keygate', 2, 30);
    expect(countPlan.filter((entry) => entry.keep).length).toBe(2);
    expect(countPlan.filter((entry) => !entry.keep).length).toBe(2);
  });

  it('copies backups to an immutable target and refuses to overwrite', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath);
    const immutableDir = path.join(dir, 'worm');

    const copy = copyBackupImmutable(backup, immutableDir);
    expect(fs.existsSync(copy)).toBe(true);
    expect(fs.existsSync(`${copy}.manifest.json`)).toBe(true);
    expect(() => copyBackupImmutable(backup, immutableDir)).toThrow();
    expect(fs.statSync(copy).size).toBe(fs.statSync(backup).size);
    expect(verifyImmutableCopies(immutableDir).issues).toEqual([]);

    fs.rmSync(copy, { force: true });
    expect(verifyImmutableCopies(immutableDir).issues.join(' ')).toMatch(/missing/);
  });

  it('records CLI/external backups so staleness sees them', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backup = backupDatabase(dbPath);

    expect(getBackupOpsStatus(dbPath, { staleAfterHours: 48 }).stale).toBe(true);
    recordBackupSuccess(dbPath, backup);
    const status = getBackupOpsStatus(dbPath, { staleAfterHours: 48 });
    expect(status.stale).toBe(false);
    expect(status.lastSuccessAt).not.toBeNull();
  });

  it('runs a catch-up backup immediately when no state exists', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);

    startBackupScheduler(dbPath, 1, 7, 30, 7, 4, 0, 0, '', {
      staleAfterHours: 0,
      verifyIntervalHours: 168,
      verifyCount: 3,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stopBackupScheduler();

    const state = readBackupState(dbPath);
    expect(state.lastSuccessAt).not.toBeNull();
    expect(state.lastPath).toContain('.backup-');
    expect(state.lastAttemptAt).not.toBeNull();
    expect(backupDirStats(defaultBackupDir(dbPath), 'keygate').count).toBe(1);
  });
});
