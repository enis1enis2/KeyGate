import 'dotenv/config';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { execFileSync } from 'child_process';
import {
  backupDatabase,
  backupDatabaseWithProgress,
  restoreDatabase,
  blueGreenRestore,
  dryRunRestore,
  verifyBackup,
  deepVerify,
  checkKeys,
  checkpointDatabase,
  restoreDiff,
  rollbackDatabase,
  signBackup,
  signBackupEd25519,
  verifyBackupSignature,
  verifyBackupEd25519,
  assertBackupSignature,
  encryptFileWithKey,
  encryptedBackupFormat,
  materializeBackup,
  applyProfileMinimal,
  anonymizeBackup,
  diffBackups,
  cloneDatabase,
  listBackups,
  pruneBackups,
  pruneByRetention,
  planPruneBackups,
  planByRetention,
  isServiceRunning,
  appendBackupJournal,
  lastBackupInfo,
  snapshotPath,
  defaultBackupDir,
  backupBaseName,
  recordBackupSuccess,
} from './db/backup.js';
import { verifyBackupManifest } from './db/manifest.js';

const dbPath = process.env.KEYGATE_DB_PATH || path.resolve(process.cwd(), 'data', 'keygate.sqlite');
const backupDir = defaultBackupDir(dbPath);
const baseName = backupBaseName(dbPath);
// Opt-in authenticity gate: when a signing key is configured, restores and verifies require a
// matching `.sig`. Without a key the old behavior (metadata-only verification) is unchanged.
const signingKey = process.env.KEYGATE_BACKUP_SIGNING_KEY || '';
const signingPublicKey = process.env.KEYGATE_BACKUP_SIGNING_PUBLIC_KEY || '';
const signingPrivateKey = process.env.KEYGATE_BACKUP_SIGNING_PRIVATE_KEY || '';
const encryptionKey = process.env.KEYGATE_BACKUP_ENCRYPTION_KEY || '';
const previousEncryptionKeys = (process.env.KEYGATE_BACKUP_ENCRYPTION_KEY_PREVIOUS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

function pem(value: string): string {
  return value.replace(/\\n/g, '\n');
}

// Plaintext intermediates from --decrypt/--decompress live only for the duration of the process.
const tempDirs: string[] = [];
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

function usage(): never {
  console.error(`Usage:
  node dist/backup-cli.js backup [--out DIR] [--profile minimal|full] [--compress] [--encrypt] [--progress] [--upload-cmd CMD]
  node dist/backup-cli.js verify <file> [--deep] [--check-keys] [--decrypt] [--decompress] [--require-manifest]
  node dist/backup-cli.js restore <file> [--dry-run] [--blue-green] [--decrypt] [--decompress] [--ignore-manifest]
  node dist/backup-cli.js rollback [--ignore-manifest]
  node dist/backup-cli.js list [dir]
  node dist/backup-cli.js prune [dir] [--keep N] [--days D] [--retention daily=N weekly=M monthly=N yearly=N] [--dry-run]
  node dist/backup-cli.js diff <a> <b>
  node dist/backup-cli.js export <src> <dest> [--anonymize]
  node dist/backup-cli.js check-keys
  node dist/backup-cli.js clone <src-db> <dest-db>

Database: ${dbPath}`);
  process.exit(2);
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) { console.error(`${name} needs a value`); process.exit(2); }
  return value;
}

function hasFlag(args: string[], name: string): boolean { return args.includes(name); }

function materialize(file: string, opts: { decrypt?: boolean; decompress?: boolean }): string {
  if (!opts.decrypt && !opts.decompress) return file;

  const passphrase = process.env.KEYGATE_BACKUP_PASSPHRASE;
  // KG2 archives use the dedicated key; only KG1 archives need the passphrase.
  const format = encryptedBackupFormat(file);
  if (opts.decrypt && format !== 'KG2' && !passphrase) {
    console.error('KEYGATE_BACKUP_PASSPHRASE required to decrypt this KG1 archive');
    process.exit(2);
  }
  // DECISION: plaintext intermediates go into a private mkdtemp directory, never next to the
  // archive with a predictable `<file>.dec` name. The directory is removed on process exit.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-backup-'));
  tempDirs.push(tmpDir);
  const out = materializeBackup(file, tmpDir, {
    ...opts,
    passphrase,
    encryptionKeys: [encryptionKey, ...previousEncryptionKeys].filter(Boolean),
  });
  // The sidecar describes the uncompressed snapshot; carry it across so the restore gate works.
  const archiveStem = file.endsWith('.enc') ? file.slice(0, -4) : file;
  const original = archiveStem.endsWith('.br') || archiveStem.endsWith('.gz')
    ? archiveStem.slice(0, -3)
    : archiveStem;
  const sidecar = `${original}.manifest.json`;
  if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, `${out}.manifest.json`);
  return out;
}

const [command, ...rest] = process.argv.slice(2);

try {
  if (command === 'backup') {
    // Online-safe by design: VACUUM INTO / the SQLite backup API takes a consistent read
    // snapshot, so backups may run while the gateway is serving. Restore and rollback still
    // refuse, because they replace the file underneath the running process.
    const outDir = optionValue(rest, '--out');
    const profile = optionValue(rest, '--profile') || 'full';
    const compress = hasFlag(rest, '--compress');
    const encrypt = hasFlag(rest, '--encrypt');
    const progress = hasFlag(rest, '--progress');
    const uploadCmd = optionValue(rest, '--upload-cmd');
    const dir = outDir ?? backupDir;
    let file: string;
    if (progress) {
      const dest = path.join(dir, path.basename(snapshotPath(dbPath, 'backup')));
      file = await backupDatabaseWithProgress(dbPath, dest);
    } else {
      file = backupDatabase(dbPath, dir);
    }
    if (profile === 'minimal') applyProfileMinimal(file);
    let finalFile = file;
    if (compress) { const { compressFile } = await import('./db/backup.js'); finalFile = compressFile(finalFile); }
    if (hasFlag(rest, '--brotli')) { const { compressFileBrotli } = await import('./db/backup.js'); finalFile = compressFileBrotli(finalFile); }
    if (encrypt) {
      const { encryptFile } = await import('./db/backup.js');
      if (encryptionKey) {
        finalFile = encryptFileWithKey(finalFile, `${finalFile}.enc`, encryptionKey);
      } else {
        const pass = process.env.KEYGATE_BACKUP_PASSPHRASE;
        if (!pass) {
          console.error('KEYGATE_BACKUP_ENCRYPTION_KEY (or KEYGATE_BACKUP_PASSPHRASE) required for --encrypt');
          process.exit(2);
        }
        finalFile = encryptFile(finalFile, `${finalFile}.enc`, pass);
      }
    }
    if (uploadCmd) {
      const tokens = uploadCmd.split(/\s+/).filter(Boolean);
      const argv = uploadCmd.includes('{}')
        ? tokens.map((t) => (t === '{}' ? finalFile : t))
        : [...tokens, finalFile];
      if (argv.length === 0) throw new Error('Empty --upload-cmd');
      execFileSync(argv[0], argv.slice(1), { stdio: 'inherit' });
    }
    recordBackupSuccess(dbPath, finalFile);
    appendBackupJournal(dbPath, {
      action: 'backup',
      file: finalFile,
      profile,
      compress,
      encrypt,
      encryptionKey: encrypt ? (encryptionKey ? 'dedicated' : 'passphrase') : null,
    });
    console.log(
      finalFile === file
        ? `Backup written and verified: ${finalFile}`
        : `Backup written: ${finalFile} (snapshot verified before packaging)`
    );
  } else if (command === 'verify') {
    const rawFile = rest[0];
    if (!rawFile) usage();
    const decrypt = hasFlag(rest, '--decrypt');
    const decompress = hasFlag(rest, '--decompress');
    // The `.sig` attests to the archive exactly as stored (possibly compressed/encrypted), so it
    // must be checked before any intermediate is produced.
    assertBackupSignature(rawFile, signingKey, signingPublicKey ? pem(signingPublicKey) : undefined);
    const file = (decrypt || decompress) ? materialize(rawFile, { decrypt, decompress }) : rawFile;
    const manifest = verifyBackupManifest(file, { requireManifest: hasFlag(rest, '--require-manifest') });
    if (!manifest.ok) {
      console.error(`Invalid backup manifest: ${manifest.issues.join('; ')}`);
      process.exit(1);
    }
    if (manifest.manifest) {
      const m = manifest.manifest;
      console.log(`Manifest OK: schema=${m.schemaVersion} app=${m.appVersion} keys=${m.keyFingerprint} sha256=${m.sha256.slice(0, 12)}...`);
    } else {
      console.log('No manifest (legacy backup): checksum and compatibility checks skipped.');
    }
    const deep = hasFlag(rest, '--deep');
    const checkKeysFlag = hasFlag(rest, '--check-keys');
    if (deep) {
      const r = deepVerify(file);
      if (!r.ok) {
        console.error(`Invalid backup: integrity=${r.integrity}, fkErrors=${r.foreignKeyErrors.length}, invariants=${r.invariantErrors.length}`);
        if (r.foreignKeyErrors.length) console.error(r.foreignKeyErrors.join('\n'));
        if (r.invariantErrors.length) console.error(r.invariantErrors.join('\n'));
        process.exit(1);
      }
      console.log(`Backup OK (deep): ${file} (${r.tables.length} tables, integrity=ok, fk=ok, invariants=ok)`);
    } else {
      const result = verifyBackup(file);
      if (!result.ok) {
        console.error(`Invalid backup: integrity=${result.integrity}` + (result.missingTables.length ? `, missing=${result.missingTables.join(',')}` : ''));
        process.exit(1);
      }
      console.log(`Backup OK: ${file} (${result.tables.length} tables, integrity=ok)`);
    }
    if (checkKeysFlag) {
      const kc = checkKeys(file);
      console.log(`Key check: ${kc.total} keys, ${kc.undecryptable} undecryptable`);
      if (kc.undecryptable > 0) {
        for (const r of kc.undecryptableRows) console.error(`  undecryptable: ${r.id} (${r.reason})`);
        process.exit(1);
      }
    }
  } else if (command === 'restore') {
    const rawFile = rest[0];
    if (!rawFile) usage();
    const decrypt = hasFlag(rest, '--decrypt');
    const decompress = hasFlag(rest, '--decompress');
    const ignoreManifest = hasFlag(rest, '--ignore-manifest');
    assertBackupSignature(rawFile, signingKey, signingPublicKey ? pem(signingPublicKey) : undefined);
    const file = (decrypt || decompress) ? materialize(rawFile, { decrypt, decompress }) : rawFile;
    if (hasFlag(rest, '--dry-run')) {
      const info = dryRunRestore(file, dbPath);
      console.log(JSON.stringify(info, null, 2));
      if (!info.verification.ok || !info.manifest.ok) process.exit(1);
    } else {
      if (isServiceRunning(dbPath)) { console.error('Refusing to restore: service appears to be running.'); process.exit(2); }
      const blueGreen = hasFlag(rest, '--blue-green');
      const result = blueGreen
        ? blueGreenRestore(file, dbPath, { allowManifestMismatch: ignoreManifest })
        : restoreDatabase(file, dbPath, { allowManifestMismatch: ignoreManifest });
      appendBackupJournal(dbPath, { action: 'restore', file, safetySnapshot: result.safetySnapshot, blueGreen });
      console.log(`Restored ${result.restoredFrom} -> ${dbPath}`);
      if (result.safetySnapshot) console.log(`Previous database saved as ${result.safetySnapshot}`);
      console.log('Start the gateway now; the next boot applies the schema and migrations.');
    }
  } else if (command === 'rollback') {
    if (isServiceRunning(dbPath)) { console.error('Refusing to roll back: service appears to be running.'); process.exit(2); }
    const result = rollbackDatabase(dbPath, { allowManifestMismatch: hasFlag(rest, '--ignore-manifest') });
    appendBackupJournal(dbPath, { action: 'rollback', from: result.restoredFrom, safetySnapshot: result.safetySnapshot });
    console.log(`Rolled back to ${result.restoredFrom}`);
    if (result.safetySnapshot) console.log(`Previous database saved as ${result.safetySnapshot}`);
  } else if (command === 'list') {
    const dir = rest[0] || backupDir;
    const files = listBackups(dir, baseName);
    for (const f of files) console.log(f);
    const info = lastBackupInfo(dir, baseName);
    console.log(`Last backup: ${info.path ?? 'none'} (age ${info.ageMs === null ? 'n/a' : Math.round(info.ageMs / 1000) + 's'})`);
  } else if (command === 'prune') {
    const dir = rest[0] || backupDir;
    const keep = parseInt(optionValue(rest, '--keep') || '7', 10);
    const days = parseInt(optionValue(rest, '--days') || '30', 10);
    const retention = optionValue(rest, '--retention');
    const dryRun = hasFlag(rest, '--dry-run');
    let removed: string[];
    if (retention) {
      const daily = parseInt((retention.match(/daily=(\d+)/) || [])[1] || '7', 10);
      const weekly = parseInt((retention.match(/weekly=(\d+)/) || [])[1] || '4', 10);
      const monthly = parseInt((retention.match(/monthly=(\d+)/) || [])[1] || '0', 10);
      const yearly = parseInt((retention.match(/yearly=(\d+)/) || [])[1] || '0', 10);
      if (dryRun) {
        console.log(JSON.stringify(planByRetention(dir, baseName, daily, weekly, monthly, yearly), null, 2));
        removed = [];
      } else {
        removed = pruneByRetention(dir, baseName, daily, weekly, monthly, yearly);
      }
    } else if (dryRun) {
      console.log(JSON.stringify(planPruneBackups(dir, baseName, keep, days), null, 2));
      removed = [];
    } else {
      removed = pruneBackups(dir, baseName, keep, days);
    }
    if (dryRun) {
      console.log('Dry run: no files removed.');
    } else {
      console.log(`Pruned ${removed.length} files`);
      for (const r of removed) console.log(`  ${r}`);
    }
  } else if (command === 'diff') {
    const a = rest[0]; const b = rest[1];
    if (!a || !b) usage();
    const d = diffBackups(a, b);
    console.log(JSON.stringify(d, null, 2));
  } else if (command === 'export') {
    const src = rest[0]; const dest = rest[1];
    if (!src || !dest) usage();
    if (hasFlag(rest, '--anonymize')) {
      anonymizeBackup(src, dest);
      console.log(`Anonymized export written: ${dest}`);
    } else {
      fs.copyFileSync(src, dest);
      console.log(`Export written: ${dest}`);
    }
  } else if (command === 'check-keys') {
    const kc = checkKeys(dbPath);
    console.log(`Key check: ${kc.total} keys, ${kc.undecryptable} undecryptable`);
    if (kc.undecryptable > 0) {
      for (const r of kc.undecryptableRows) console.error(`  undecryptable: ${r.id} (${r.reason})`);
      process.exit(1);
    }
  } else if (command === 'clone') {
    const src = rest[0]; const dest = rest[1];
    if (!src || !dest) usage();
    cloneDatabase(src, dest);
    console.log(`Cloned ${src} -> ${dest}`);
  } else if (command === 'checkpoint') {
    const r = checkpointDatabase(dbPath);
    console.log(JSON.stringify(r));
  } else if (command === 'restore-diff') {
    const src = rest[0];
    if (!src) usage();
    const d = restoreDiff(src, dbPath);
    console.log(JSON.stringify(d, null, 2));
  } else if (command === 'sign') {
    const file = rest[0];
    if (!file) usage();
    if (signingPrivateKey) {
      signBackupEd25519(file, pem(signingPrivateKey));
      console.log(`Signed ${file} (ed25519)`);
    } else {
      const key = process.env.KEYGATE_BACKUP_SIGNING_KEY || process.env.KEYGATE_MASTER_KEY;
      if (!key) { console.error('KEYGATE_BACKUP_SIGNING_PRIVATE_KEY (or KEYGATE_BACKUP_SIGNING_KEY) required'); process.exit(2); }
      signBackup(file, key);
      console.log(`Signed ${file} (HMAC)`);
    }
  } else if (command === 'verify-sig') {
    const file = rest[0];
    if (!file) usage();
    const ok = signingPublicKey
      ? verifyBackupEd25519(file, pem(signingPublicKey))
      : verifyBackupSignature(
          file,
          process.env.KEYGATE_BACKUP_SIGNING_KEY || process.env.KEYGATE_MASTER_KEY || ''
        );
    if (!signingPublicKey && !process.env.KEYGATE_BACKUP_SIGNING_KEY && !process.env.KEYGATE_MASTER_KEY) {
      console.error('KEYGATE_BACKUP_SIGNING_PUBLIC_KEY (or KEYGATE_BACKUP_SIGNING_KEY) required');
      process.exit(2);
    }
    console.log(`Signature ${ok ? 'OK' : 'INVALID'}`);
    if (!ok) process.exit(1);
  } else {
    usage();
  }
} catch (err) {
  console.error(`Backup command failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
