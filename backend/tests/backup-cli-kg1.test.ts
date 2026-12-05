import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';
import { backupDatabase, encryptFile, encryptedBackupFormat } from '../src/db/backup.js';

// The CLI is the contract operators use. Run the real entry point so the KG2-vs-KG1 detection in
// `materialize()` is covered, including the passphrase requirement for legacy KG1 archives.
const backendRoot = path.resolve(import.meta.dirname, '..');
const tsxCli = path.join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const cli = path.join(backendRoot, 'src', 'backup-cli.ts');
const PASSPHRASE = 'legacy-kg1-passphrase-test';
const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-cli-kg1-'));
  dirs.push(dir);
  return dir;
}

function createDatabase(file: string): void {
  const db = new Database(file);
  db.exec(SCHEMA_SQL);
  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    'kg1-provider',
    'KG1 Provider',
    null,
    'name: kg1\n'
  );
  db.close();
}

function runCli(args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(process.execPath, [tsxCli, cli, ...args], {
    cwd: backendRoot,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backup CLI legacy KG1 archives', () => {
  it('decrypts and verifies a KG1 passphrase archive', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const snapshot = backupDatabase(dbPath, path.join(dir, 'backups'));
    const archive = `${snapshot}.enc`;
    encryptFile(snapshot, archive, PASSPHRASE);
    expect(encryptedBackupFormat(archive)).toBe('KG1');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      KEYGATE_DB_PATH: dbPath,
      KEYGATE_BACKUP_PASSPHRASE: PASSPHRASE,
      KEYGATE_BACKUP_SIGNING_KEY: '',
    };
    const output = runCli(
      ['verify', archive, '--decrypt', '--deep', '--require-manifest'],
      env
    );

    expect(output).toMatch(/Manifest OK: schema=\d+/);
    expect(output).toMatch(/Backup OK \(deep\)/);
  });

  it('refuses a KG1 archive without the passphrase', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const archive = `${backupDatabase(dbPath, path.join(dir, 'backups'))}.enc`;
    encryptFile(archive.slice(0, -4), archive, PASSPHRASE);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      KEYGATE_DB_PATH: dbPath,
      KEYGATE_BACKUP_SIGNING_KEY: '',
    };
    delete env.KEYGATE_BACKUP_PASSPHRASE;

    let failure: { status?: number; stderr?: string } | undefined;
    try {
      runCli(['verify', archive, '--decrypt'], env);
    } catch (err) {
      failure = err as { status?: number; stderr?: string };
    }
    expect(failure?.status).toBe(2);
    expect(failure?.stderr).toMatch(/KEYGATE_BACKUP_PASSPHRASE required to decrypt this KG1 archive/);
  });
});
