import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

/** How many pre-migration snapshots to keep next to the database. */
export const PRE_MIGRATION_SNAPSHOT_LIMIT = 3;

/** Tables every KeyGate backup must contain for a restore to be useful. */
const REQUIRED_TABLES = [
  'providers',
  'api_keys',
  'model_aliases',
  'gateway_keys',
  'request_logs',
];

type SnapshotReason = 'backup' | 'pre-migrate' | 'pre-restore';

function timestamp(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '-');
  return `${iso}-${crypto.randomBytes(3).toString('hex')}`;
}

export function snapshotPath(dbPath: string, reason: SnapshotReason): string {
  const base = path.basename(dbPath, path.extname(dbPath));
  return path.join(path.dirname(dbPath), `${base}.${reason}-${timestamp()}.sqlite`);
}

/**
 * Writes a consistent copy of an open database with `VACUUM INTO`. Safe while the gateway is
 * running: SQLite produces a transactionally consistent file, unlike copying the database,
 * `-wal` and `-shm` files by hand.
 */
export function createSnapshot(db: Database.Database, destination: string): string {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) {
    throw new Error(`Refusing to overwrite an existing snapshot: ${destination}`);
  }
  db.prepare('VACUUM INTO ?').run(destination);
  return destination;
}

export interface BackupVerification {
  ok: boolean;
  integrity: string;
  tables: string[];
  missingTables: string[];
}

/** Opens a snapshot read-only and checks both SQLite integrity and the expected tables. */
export function verifyBackup(file: string): BackupVerification {
  if (!fs.existsSync(file)) {
    throw new Error(`Backup not found: ${file}`);
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.pragma('integrity_check') as Array<Record<string, unknown>>;
    const integrity = rows.map((row) => String(Object.values(row)[0] ?? 'unknown')).join('; ');
    const tables = (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    const missingTables = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    return { ok: integrity === 'ok' && missingTables.length === 0, integrity, tables, missingTables };
  } catch (err) {
    return {
      ok: false,
      integrity: err instanceof Error ? err.message : 'unreadable',
      tables: [],
      missingTables: REQUIRED_TABLES,
    };
  } finally {
    db?.close();
  }
}

export function assertValidBackup(file: string): void {
  const result = verifyBackup(file);
  if (!result.ok) {
    const reason = result.missingTables.length
      ? `missing tables: ${result.missingTables.join(', ')}`
      : `integrity_check: ${result.integrity}`;
    throw new Error(`Not a usable KeyGate backup (${reason})`);
  }
}

/** Copies the live database into `outDir` (default: `<db dir>/backups`) and verifies the result. */
export function backupDatabase(dbPath: string, outDir?: string): string {
  const destination = path.join(
    outDir ?? path.join(path.dirname(dbPath), 'backups'),
    path.basename(snapshotPath(dbPath, 'backup'))
  );
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    createSnapshot(db, destination);
  } finally {
    db.close();
  }
  assertValidBackup(destination);
  return destination;
}

export interface RestoreResult {
  restoredFrom: string;
  safetySnapshot: string | null;
}

/**
 * Restores a verified snapshot over `targetPath`. The current database is snapshotted first, and
 * stale `-wal`/`-shm` files are removed, so the next start opens the restored file rather than a
 * WAL belonging to the old one. Stop the gateway (or the container) before calling this.
 */
export function restoreDatabase(source: string, targetPath: string): RestoreResult {
  assertValidBackup(source);

  let safetySnapshot: string | null = null;
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    const current = new Database(targetPath, { fileMustExist: true });
    try {
      safetySnapshot = createSnapshot(current, snapshotPath(targetPath, 'pre-restore'));
    } finally {
      current.close();
    }
  }

  fs.copyFileSync(source, targetPath);
  for (const suffix of ['-wal', '-shm']) {
    const stale = `${targetPath}${suffix}`;
    if (fs.existsSync(stale)) fs.rmSync(stale);
  }
  return { restoredFrom: source, safetySnapshot };
}

export function listPreMigrationSnapshots(dbPath: string): string[] {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath, path.extname(dbPath));
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.pre-migrate-`) && name.endsWith('.sqlite'))
    .sort();
}

/** Keeps only the newest `keep` pre-migration snapshots; returns the files removed. */
export function prunePreMigrationSnapshots(dbPath: string, keep = PRE_MIGRATION_SNAPSHOT_LIMIT): string[] {
  const snapshots = listPreMigrationSnapshots(dbPath);
  const stale = snapshots.slice(0, Math.max(0, snapshots.length - keep));
  for (const name of stale) {
    fs.rmSync(path.join(path.dirname(dbPath), name), { force: true });
  }
  return stale;
}

/** Takes the pre-migration snapshot and prunes older ones. Call before applying schema changes. */
export function snapshotBeforeMigration(db: Database.Database, dbPath: string): string {
  const destination = createSnapshot(db, snapshotPath(dbPath, 'pre-migrate'));
  prunePreMigrationSnapshots(dbPath);
  return destination;
}
