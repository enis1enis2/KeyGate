import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import Database from 'better-sqlite3';
import { decryptSecret } from '../crypto.js';
import { assertBackupManifest, verifyBackupManifest, writeBackupManifest, type ManifestCheck } from './manifest.js';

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
 * Directory scheduled backups and the CLI write to when no explicit `--out` is given.
 *
 * DECISION: `backupDatabase` writes into `<db dir>/backups`, but readers (health, metrics, the
 * migration gate) used to scan `<db dir>` itself, so a scheduled backup was never seen. Every
 * writer and reader now derives the location here.
 */
export function defaultBackupDir(dbPath: string): string {
  return path.join(path.dirname(dbPath), 'backups');
}

/** Filename prefix shared by every backup of `dbPath` (e.g. `keygate` for `keygate.sqlite`). */
export function backupBaseName(dbPath: string): string {
  return path.basename(dbPath, path.extname(dbPath));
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
  writeBackupManifest(destination);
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
    outDir ?? defaultBackupDir(dbPath),
    path.basename(snapshotPath(dbPath, 'backup'))
  );
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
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

/** Flushes a file's bytes so a crash after rename cannot leave a truncated database behind. */
function fsyncFile(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Best-effort durability for the rename itself. Opening a directory for fsync is a POSIX
// capability; on Windows it throws, and the rename is already atomic there via the two-step swap.
function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } catch { /* ignore */ } finally { fs.closeSync(fd); }
  } catch { /* not supported on this platform */ }
}

/**
 * Installs an already-copied staging file at `targetPath` without ever exposing a partially
 * written database: the copy is fsynced and re-verified first, then swapped in with a
 * same-directory rename. If the swap fails the displaced database is put back.
 */
function installVerifiedDatabase(staged: string, targetPath: string): void {
  fsyncFile(staged);
  assertValidBackup(staged);

  if (fs.existsSync(targetPath)) {
    const displaced = `${targetPath}.replaced-${crypto.randomBytes(8).toString('hex')}`;
    fs.renameSync(targetPath, displaced);
    try {
      fs.renameSync(staged, targetPath);
    } catch (err) {
      fs.renameSync(displaced, targetPath);
      throw err;
    }
    fs.rmSync(displaced, { force: true });
  } else {
    fs.renameSync(staged, targetPath);
  }
  fsyncDir(path.dirname(targetPath));

  // A `-wal`/`-shm` pair from the replaced database must not be paired with the new file.
  for (const suffix of ['-wal', '-shm']) {
    const stale = `${targetPath}${suffix}`;
    if (fs.existsSync(stale)) fs.rmSync(stale);
  }
}

/**
 * Restores a verified snapshot over `targetPath`. The current database is snapshotted first, the
 * new file is staged and re-verified, and only then swapped in with an atomic rename (with
 * rollback), so a failed or interrupted restore leaves the previous database in place. Stale
 * `-wal`/`-shm` files are removed. Stop the gateway (or the container) before calling this.
 */
export interface RestoreOptions {
  /** Restore even when the sidecar is corrupt or incompatible (operator override). */
  allowManifestMismatch?: boolean;
}

export function restoreDatabase(source: string, targetPath: string, options: RestoreOptions = {}): RestoreResult {
  assertBackupManifest(source, { allowMismatch: options.allowManifestMismatch });
  assertValidBackup(source);

  let safetySnapshot: string | null = null;
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    const current = new Database(targetPath, { fileMustExist: true });
    current.pragma('busy_timeout = 5000');
    try {
      safetySnapshot = createSnapshot(current, snapshotPath(targetPath, 'pre-restore'));
    } finally {
      current.close();
    }
  }

  const staged = `${targetPath}.restore-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.copyFileSync(source, staged);
    installVerifiedDatabase(staged, targetPath);
  } finally {
    if (fs.existsSync(staged)) fs.rmSync(staged, { force: true });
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
// ---------------------------------------------------------------------------
// Extended backup features
// ---------------------------------------------------------------------------

const BACKUP_JOURNAL_NAME = 'backup-journal.jsonl';

export interface KeyCheckResult {
  total: number;
  undecryptable: number;
  undecryptableRows: Array<{ id: string; reason: string }>;
}

export function checkKeys(dbPath: string): KeyCheckResult {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  const result: KeyCheckResult = { total: 0, undecryptable: 0, undecryptableRows: [] };
  try {
    const rows = db
      .prepare('SELECT id, encrypted_key, iv, tag FROM api_keys')
      .all() as Array<{ id: string; encrypted_key: string; iv: string; tag: string }>;
    result.total = rows.length;
    for (const row of rows) {
      try {
        decryptSecret(row.encrypted_key, row.iv, row.tag);
      } catch (err) {
        result.undecryptable++;
        result.undecryptableRows.push({ id: row.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  } finally {
    db.close();
  }
  return result;
}

export function newestPreMigrationSnapshot(dbPath: string): string | null {
  const snaps = listPreMigrationSnapshots(dbPath);
  if (snaps.length === 0) return null;
  return path.join(path.dirname(dbPath), snaps[snaps.length - 1]!);
}

export function rollbackDatabase(dbPath: string, options: RestoreOptions = {}): RestoreResult {
  const snap = newestPreMigrationSnapshot(dbPath);
  if (!snap) throw new Error('No pre-migration snapshot found to roll back to.');
  return restoreDatabase(snap, dbPath, options);
}

export interface RestoreDryRun {
  source: string;
  targetPath: string;
  sourceExists: boolean;
  targetExists: boolean;
  verification: ReturnType<typeof verifyBackup>;
  manifest: ManifestCheck;
  keyCheck: KeyCheckResult | null;
  schemaVersion: number | null;
  tableCounts: Record<string, number>;
}

export function dryRunRestore(source: string, targetPath: string): RestoreDryRun {
  const verification = verifyBackup(source);
  const manifest = verifyBackupManifest(source);
  let keyCheck: KeyCheckResult | null = null;
  let schemaVersion: number | null = null;
  const tableCounts: Record<string, number> = {};
  if (verification.ok) {
    const db = new Database(source, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    try {
      schemaVersion = db.pragma('user_version', { simple: true }) as number;
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
      for (const t of tables) {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number };
          tableCounts[t] = row.c;
        } catch {
          tableCounts[t] = -1;
        }
      }
      const apiRows = db.prepare('SELECT encrypted_key, iv, tag FROM api_keys').all() as Array<{ encrypted_key: string; iv: string; tag: string }>;
      let undec = 0;
      for (const r of apiRows) {
        try { decryptSecret(r.encrypted_key, r.iv, r.tag); } catch { undec++; }
      }
      keyCheck = { total: apiRows.length, undecryptable: undec, undecryptableRows: [] };
    } finally {
      db.close();
    }
  }
  return { source, targetPath, sourceExists: fs.existsSync(source), targetExists: fs.existsSync(targetPath), verification, manifest, keyCheck, schemaVersion, tableCounts };
}

export function blueGreenRestore(source: string, targetPath: string, options: RestoreOptions = {}): RestoreResult {
  assertBackupManifest(source, { allowMismatch: options.allowManifestMismatch });
  assertValidBackup(source);
  const tmp = `${targetPath}.restored-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  fs.copyFileSync(source, tmp);
  let safetySnapshot: string | null = null;
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    const current = new Database(targetPath, { fileMustExist: true });
    current.pragma('busy_timeout = 5000');
    try {
      safetySnapshot = createSnapshot(current, snapshotPath(targetPath, 'pre-restore'));
    } finally {
      current.close();
    }
  }
  try {
    // Re-verifies the staged copy, fsyncs it and swaps it in with rollback.
    installVerifiedDatabase(tmp, targetPath);
  } finally {
    if (fs.existsSync(tmp)) try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
  return { restoredFrom: source, safetySnapshot };
}


export function deepVerify(file: string): BackupVerification & { foreignKeyErrors: string[]; invariantErrors: string[] } {
  const base = verifyBackup(file);
  const foreignKeyErrors: string[] = [];
  const invariantErrors: string[] = [];
  if (!base.ok) return { ...base, foreignKeyErrors, invariantErrors };
  const db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    const fk = db.pragma('foreign_key_check') as Array<Record<string, unknown>>;
    for (const row of fk) foreignKeyErrors.push(JSON.stringify(row));
    const orphanKeys = db.prepare(`SELECT COUNT(*) AS c FROM api_keys ak LEFT JOIN providers p ON p.id = ak.provider_id WHERE p.id IS NULL`).get() as { c: number };
    if (orphanKeys.c > 0) invariantErrors.push(`api_keys with missing provider: ${orphanKeys.c}`);
    // model_aliases references providers via targets_json/classifier_provider_id; skip structural FK check here.
  } finally {
    db.close();
  }
  return { ...base, ok: base.ok && foreignKeyErrors.length === 0 && invariantErrors.length === 0, foreignKeyErrors, invariantErrors };
}

export function compressFile(src: string, dest?: string): string {
  const out = dest ?? `${src}.gz`;
  const data = fs.readFileSync(src);
  fs.writeFileSync(out, zlib.gzipSync(data, { level: 9 }));
  return out;
}

export function decompressFile(src: string, dest?: string): string {
  const out = dest ?? src.replace(/\.gz$/, '');
  const data = fs.readFileSync(src);
  fs.writeFileSync(out, zlib.gunzipSync(data), { mode: 0o600 });
  return out;
}

export function encryptFile(src: string, dest: string, passphrase: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = fs.readFileSync(src);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([Buffer.from('KG1', 'ascii'), salt, iv, tag, enc]);
  fs.writeFileSync(dest, out, { mode: 0o600 });
  return dest;
}

export function decryptFile(src: string, dest: string, passphrase: string): string {
  const buf = fs.readFileSync(src);
  if (buf.slice(0, 3).toString('ascii') !== 'KG1') throw new Error('Not a KeyGate encrypted backup');
  const salt = buf.slice(3, 19);
  const iv = buf.slice(19, 31);
  const tag = buf.slice(31, 47);
  const enc = buf.slice(47);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
  // The archive holds provider secrets, so the decrypted copy is owner-only from creation.
  fs.writeFileSync(dest, plain, { mode: 0o600 });
  return dest;
}

export function applyProfileMinimal(snapshotPath: string): void {
  const db = new Database(snapshotPath);
  db.pragma('busy_timeout = 5000');
  try {
    db.exec('DELETE FROM request_logs;');
    db.exec('VACUUM;');
  } finally {
    db.close();
  }
  writeBackupManifest(snapshotPath);
}

export async function backupDatabaseWithProgress(
  dbPath: string,
  destination: string,
  onProgress?: (info: { totalPages: number; remainingPages: number }) => void
): Promise<string> {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (fs.existsSync(destination)) {
    throw new Error(`Refusing to overwrite an existing backup: ${destination}`);
  }
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    // better-sqlite3's online backup API is asynchronous: it yields to writers between pages.
    // Closing the handle without awaiting it makes every `--progress` backup fail.
    await db.backup(destination, {
      progress: ({ totalPages, remainingPages }) => {
        if (onProgress) onProgress({ totalPages, remainingPages });
        return 100;
      },
    });
  } finally {
    db.close();
  }
  // The progress API can finish with a file that failed mid-write, so verify like every other
  // backup path before the caller reports success.
  assertValidBackup(destination);
  writeBackupManifest(destination);
  return destination;
}

export function listBackups(dir: string, baseName = 'keygate'): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.startsWith(`${baseName}.backup-`) || n.startsWith(`${baseName}.pre-`)).sort();
}

function removeBackupWithSidecars(dir: string, name: string): void {
  for (const suffix of ['', '.manifest.json', '.sig']) {
    fs.rmSync(path.join(dir, `${name}${suffix}`), { force: true });
  }
}

export function pruneBackups(dir: string, baseName: string, keepCount: number, keepDays: number): string[] {
  if (!fs.existsSync(dir)) return [];
  const now = Date.now();
  const maxAgeMs = keepDays > 0 ? keepDays * 24 * 60 * 60 * 1000 : Infinity;
  const files = fs.readdirSync(dir)
    .filter((n) => n.startsWith(`${baseName}.backup-`) && n.endsWith('.sqlite'))
    .map((n) => ({ name: n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime);
  const removed: string[] = [];
  for (const f of files) {
    if (now - f.mtime > maxAgeMs) {
      removeBackupWithSidecars(dir, f.name);
      removed.push(f.name);
    }
  }
  const remaining = files.filter((f) => !removed.includes(f.name));
  const excess = Math.max(0, remaining.length - keepCount);
  for (let i = 0; i < excess; i++) {
    const f = remaining[i]!;
    removeBackupWithSidecars(dir, f.name);
    removed.push(f.name);
  }
  return removed;
}

/**
 * ISO-8601 week key (`2026-W49`), so every day of the same Monday-Sunday week shares one
 * weekly retention slot. Using the day-of-month here made the key change daily and turned
 * `keepWeekly` into `keepNDays`.
 */
export function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7; // Monday = 1 ... Sunday = 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum); // Thursday decides the ISO week-year
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function pruneByRetention(
  dir: string,
  baseName: string,
  keepDaily: number,
  keepWeekly: number,
  keepMonthly: number = 0,
  keepYearly: number = 0
): string[] {
  // Every tier is an opt-in count, so 0 means "this tier is disabled", not "keep nothing".
  // Without this guard an all-zero configuration would delete the backup that was just written.
  if (keepDaily <= 0 && keepWeekly <= 0 && keepMonthly <= 0 && keepYearly <= 0) return [];
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir)
    .filter((n) => n.startsWith(`${baseName}.backup-`) && n.endsWith('.sqlite'))
    .map((n) => ({ name: n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const removed: string[] = [];
  const dailySlots = new Set<string>();
  const weeklySlots = new Set<string>();
  const monthlySlots = new Set<string>();
  const yearlySlots = new Set<string>();
  for (const f of files) {
    const d = new Date(f.mtime);
    const dayKey = d.toISOString().slice(0, 10);
    const weekKey = isoWeekKey(d);
    const monthKey = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const yearKey = `${d.getUTCFullYear()}`;
    let keep = false;
    if (dailySlots.size < keepDaily && !dailySlots.has(dayKey)) { dailySlots.add(dayKey); keep = true; }
    else if (weeklySlots.size < keepWeekly && !weeklySlots.has(weekKey)) { weeklySlots.add(weekKey); keep = true; }
    else if (monthlySlots.size < keepMonthly && !monthlySlots.has(monthKey)) { monthlySlots.add(monthKey); keep = true; }
    else if (yearlySlots.size < keepYearly && !yearlySlots.has(yearKey)) { yearlySlots.add(yearKey); keep = true; }
    if (!keep) {
      removeBackupWithSidecars(dir, f.name);
      removed.push(f.name);
    }
  }
  return removed;
}


export function diffBackups(a: string, b: string): Record<string, { a: number; b: number }> {
  const out: Record<string, { a: number; b: number }> = {};
  const countTables = (file: string): Record<string, number> => {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    const res: Record<string, number> = {};
    try {
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
      for (const t of tables) {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number };
          res[t] = row.c;
        } catch {
          res[t] = -1;
        }
      }
    } finally {
      db.close();
    }
    return res;
  };
  const ca = countTables(a);
  const cb = countTables(b);
  const all = new Set([...Object.keys(ca), ...Object.keys(cb)]);
  for (const t of all) out[t] = { a: ca[t] ?? 0, b: cb[t] ?? 0 };
  return out;
}

/**
 * Produces a shareable export: credentials are replaced, and content that can identify users or
 * upstream infrastructure is removed rather than merely truncated.
 *
 * Scope: `api_keys` secrets, `chat_history` prompts/answers, `request_logs` snippets,
 * `admin_audit`, managed admin tokens, and `providers.spec_yaml` (base URLs, hostnames and static
 * headers that may carry credentials). Provider rows survive so the schema and foreign keys stay
 * valid; model aliases, pricing and routing configuration are operational metadata and are kept.
 */
export function anonymizeBackup(src: string, dest: string): string {
  fs.copyFileSync(src, dest);
  const db = new Database(dest);
  db.pragma('busy_timeout = 5000');
  try {
    // Deleted rows should not survive in free pages or the WAL sidecar of the export.
    db.pragma('secure_delete = ON');
    db.exec(`UPDATE api_keys SET encrypted_key='REDACTED', iv='00', tag='00', key_prefix='REDACTED', key_suffix='REDACTED', last_error=NULL, disabled_reason=NULL;`);
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map(
      (row) => row.name
    );
    // Chat history and request logs carry prompt/response content; the admin tables carry
    // credential material that has no diagnostic value in a support bundle.
    for (const table of ['chat_history', 'request_logs', 'admin_audit', 'admin_tokens', 'admin_identity_seeds']) {
      if (tables.includes(table)) db.exec(`DELETE FROM "${table}";`);
    }
    const providers = db.prepare('SELECT id, name FROM providers').all() as Array<{ id: string; name: string }>;
    const redact = db.prepare('UPDATE providers SET description = NULL, spec_yaml = ? WHERE id = ?');
    for (const provider of providers) {
      // JSON is valid YAML, so this stays parseable by every consumer while dropping the
      // operator's real endpoint, static headers and mapping configuration.
      redact.run(
        JSON.stringify({
          id: provider.id,
          name: provider.name,
          base_url: 'https://redacted.invalid',
          endpoint_paths: {},
          http_method: 'POST',
        }),
        provider.id
      );
    }
    db.exec('VACUUM;');
    // Leaving WAL mode also removes the `-wal`/`-shm` sidecars, which can otherwise retain the
    // rows that were just deleted.
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
  fs.chmodSync(dest, 0o600);
  writeBackupManifest(dest);
  return dest;
}

export function appendBackupJournal(dbPath: string, entry: Record<string, unknown>): void {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n';
  fs.appendFileSync(path.join(dir, BACKUP_JOURNAL_NAME), line);
}

export function lastBackupInfo(dir: string, baseName = 'keygate'): { path: string | null; ageMs: number | null } {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(`${baseName}.backup-`) && n.endsWith('.sqlite')).sort() : [];
  if (files.length === 0) return { path: null, ageMs: null };
  const name = files[files.length - 1]!;
  const full = path.join(dir, name);
  const ageMs = Date.now() - fs.statSync(full).mtimeMs;
  return { path: full, ageMs };
}

export function cloneDatabase(srcPath: string, destPath: string): string {
  const tmp = backupDatabase(srcPath, path.dirname(destPath));
  restoreDatabase(tmp, destPath);
  return destPath;
}

/**
 * Best-effort check whether the gateway is running against `dbPath`.
 *
 * Limitation: this is NOT a reliable mutex. It combines two weak signals:
 *   1. A lock file (`<dbPath>.lock`) written by the gateway on boot and removed on
 *      shutdown. A stale lock (crash, kill -9, container restart) can make this
 *      return true even when no process is alive; we mitigate by checking the
 *      recorded PID's liveness, but a recycled PID or a non-cooperating process
 *      can still fool it.
 *   2. A best-effort busy_timeout probe that tries to acquire a write lock
 *      (BEGIN IMMEDIATE) within ~100ms. This only detects an active writer; a
 *      service that is idle (no open write transaction) will not be detected, and
 *      a locked database from any other tool will be reported as "running".
 *
 * Treat a `true` result as "do not touch" and a `false` result as "probably safe";
 * never rely on it for correctness of data operations.
 */
export function isServiceRunning(dbPath: string): boolean {
  const lock = `${dbPath}.lock`;
  if (fs.existsSync(lock)) {
    try {
      const pid = parseInt(fs.readFileSync(lock, 'utf8').trim(), 10);
      if (!Number.isNaN(pid) && pid > 0) {
        try { process.kill(pid, 0); return true; } catch { /* stale lock, fall through */ }
      }
    } catch { /* ignore read errors, fall through */ }
  }
  if (!fs.existsSync(dbPath)) return false;
  try {
    const db = new Database(dbPath, { fileMustExist: true });
    db.pragma('busy_timeout = 100');
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    db.close();
    return false;
  } catch {
    return true;
  }
}

export function acquireServiceLock(dbPath: string): void {
  const lock = `${dbPath}.lock`;
  try { fs.writeFileSync(lock, String(process.pid)); } catch { /* best-effort */ }
}

export function releaseServiceLock(dbPath: string): void {
  const lock = `${dbPath}.lock`;
  try { fs.unlinkSync(lock); } catch { /* best-effort */ }
}

export function backupJournalPath(dbPath: string): string {
  return path.join(path.dirname(dbPath), BACKUP_JOURNAL_NAME);
}

// In-process scheduler state
let schedulerHandle: ReturnType<typeof setInterval> | null = null;
let lastScheduledBackup: { at: string; path: string | null; error: string | null } = { at: '', path: null, error: null };

export function startBackupScheduler(
  dbPath: string,
  intervalHours: number,
  keepCount: number,
  keepDays: number,
  keepDaily: number = 0,
  keepWeekly: number = 0,
  keepMonthly: number = 0,
  keepYearly: number = 0,
  alertWebhook: string = ''
): void {
  if (schedulerHandle) return;
  if (!intervalHours || intervalHours <= 0) return;
  const ms = intervalHours * 60 * 60 * 1000;
  const run = () => {
    try {
      const dir = defaultBackupDir(dbPath);
      const base = backupBaseName(dbPath);
      const file = backupDatabase(dbPath, dir);
      pruneBackups(dir, base, keepCount, keepDays);
      pruneByRetention(dir, base, keepDaily, keepWeekly, keepMonthly, keepYearly);
      appendBackupJournal(dbPath, { action: 'scheduled-backup', file });
      lastScheduledBackup = { at: new Date().toISOString(), path: file, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastScheduledBackup = { at: new Date().toISOString(), path: null, error: msg };
      appendBackupJournal(dbPath, { action: 'scheduled-backup-failed', error: msg });
      if (alertWebhook) void notifyBackupFailure(alertWebhook, { error: msg });
    }
  };
  // initial delay: run after one interval
  schedulerHandle = setInterval(run, ms);
}

export function stopBackupScheduler(): void {
  if (schedulerHandle) { clearInterval(schedulerHandle); schedulerHandle = null; }
}

export function getLastScheduledBackup(): { at: string; path: string | null; error: string | null } {
  return lastScheduledBackup;
}


// ---------------------------------------------------------------------------
// Further backup/ops features
// ---------------------------------------------------------------------------

export function compressFileBrotli(src: string, dest?: string): string {
  const out = dest ?? `${src}.br`;
  const data = fs.readFileSync(src);
  fs.writeFileSync(out, zlib.brotliCompressSync(data));
  return out;
}

export function decompressFileBrotli(src: string, dest?: string): string {
  const out = dest ?? src.replace(/\.br$/, '');
  const data = fs.readFileSync(src);
  fs.writeFileSync(out, zlib.brotliDecompressSync(data), { mode: 0o600 });
  return out;
}

/**
 * Expands a decrypted/decompressed archive into `workDir`, which the caller owns and cleans up.
 * Compression is read from the archive name before the `.enc` layer is removed: an
 * `....sqlite.br.enc` file must be brotli-decompressed after decryption, not gunzipped.
 */
export function materializeBackup(
  file: string,
  workDir: string,
  opts: { decrypt?: boolean; decompress?: boolean; passphrase?: string }
): string {
  let current = file;
  const archiveStem = file.endsWith('.enc') ? file.slice(0, -4) : file;
  const compression: 'br' | 'gz' | null = archiveStem.endsWith('.br')
    ? 'br'
    : archiveStem.endsWith('.gz')
      ? 'gz'
      : null;

  if (opts.decrypt) {
    if (!opts.passphrase) throw new Error('KEYGATE_BACKUP_PASSPHRASE required for --decrypt');
    const out = path.join(workDir, 'snapshot.decrypted');
    decryptFile(current, out, opts.passphrase);
    fs.chmodSync(out, 0o600);
    current = out;
  }
  if (opts.decompress) {
    const out = path.join(workDir, 'snapshot.sqlite');
    if (compression === 'br') decompressFileBrotli(current, out);
    else decompressFile(current, out); // gzip, and the legacy no-extension fallback
    fs.chmodSync(out, 0o600);
    current = out;
  }
  return current;
}

export async function onlineBackupDatabase(dbPath: string, dest: string): Promise<string> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }
  assertValidBackup(dest);
  writeBackupManifest(dest);
  return dest;
}

export function signBackup(file: string, key: string): string {
  const data = fs.readFileSync(file);
  const hmac = crypto.createHmac('sha256', key).update(data).digest('hex');
  fs.writeFileSync(`${file}.sig`, hmac);
  return `${file}.sig`;
}

export function verifyBackupSignature(file: string, key: string): boolean {
  const sigPath = `${file}.sig`;
  if (!fs.existsSync(sigPath)) return false;
  const expected = fs.readFileSync(sigPath, 'utf8').trim();
  // timingSafeEqual throws on differing lengths, so validate the shape first instead of letting
  // a corrupted or truncated signature file turn into an unhandled RangeError.
  if (!/^[0-9a-f]{64}$/i.test(expected)) return false;
  const data = fs.readFileSync(file);
  const actual = crypto.createHmac('sha256', key).update(data).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
}

/**
 * Enforces HMAC attestation when a signing key is configured. A missing, malformed or mismatched
 * `.sig` is a hard failure: otherwise an attacker who can replace the backup file could present
 * an unsigned archive and silently bypass the integrity check.
 */
export function assertBackupSignature(file: string, key: string | undefined): void {
  if (!key) return;
  if (!verifyBackupSignature(file, key)) {
    throw new Error(
      `Backup signature is missing or invalid for ${path.basename(file)} (KEYGATE_BACKUP_SIGNING_KEY is set)`
    );
  }
}

export function snapshotBeforeDestructive(dbPath: string): string {
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    return snapshotBeforeMigration(db, dbPath);
  } finally {
    db.close();
  }
}

export interface RestoreDiff {
  table: string;
  sourceCount: number;
  targetCount: number;
  delta: number;
}

export function restoreDiff(source: string, targetPath: string): RestoreDiff[] {
  const countTables = (file: string): Record<string, number> => {
    if (!fs.existsSync(file)) return {};
    const db = new Database(file, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    const res: Record<string, number> = {};
    try {
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
      for (const t of tables) {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number };
          res[t] = row.c;
        } catch {
          res[t] = -1;
        }
      }
    } finally {
      db.close();
    }
    return res;
  };
  const cs = countTables(source);
  const ct = countTables(targetPath);
  const all = new Set([...Object.keys(cs), ...Object.keys(ct)]);
  return [...all].map((t) => ({
    table: t,
    sourceCount: cs[t] ?? 0,
    targetCount: ct[t] ?? 0,
    delta: (cs[t] ?? 0) - (ct[t] ?? 0),
  }));
}

export function checkpointDatabase(dbPath: string): { busy: number; log: number; checkpointed: number } {
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    const r = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>;
    return r[0] ?? { busy: 0, log: 0, checkpointed: 0 };
  } finally {
    db.close();
  }
}

export function lastBackupSize(dir: string, baseName: string = 'keygate'): number | null {
  const info = lastBackupInfo(dir, baseName);
  if (!info.path) return null;
  try {
    return fs.statSync(info.path).size;
  } catch {
    return null;
  }
}

export async function notifyBackupFailure(webhookUrl: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'backup-failure', timestamp: new Date().toISOString(), ...entry }),
    });
  } catch {
    // best-effort notification
  }
}
