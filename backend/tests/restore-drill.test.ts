import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';
import { backupDatabase } from '../src/db/backup.js';
import { encryptSecret } from '../src/crypto.js';
import { manifestPath } from '../src/db/manifest.js';
import {
  runRestoreDrill,
  startRestoreDrillScheduler,
  stopRestoreDrillScheduler,
  type RestoreDrillBoot,
  type RestoreDrillBootContext,
  type RestoreDrillResult,
} from '../src/db/restore-drill.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-drill-test-'));
  dirs.push(dir);
  return dir;
}

function createDatabase(file: string, key: 'good' | 'bad' | 'none' = 'good'): void {
  const db = new Database(file);
  db.exec(SCHEMA_SQL);
  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    'p1',
    'Provider 1',
    null,
    'name: p1'
  );
  if (key !== 'none') {
    const sealed =
      key === 'good'
        ? encryptSecret('sk-drill-test')
        : { encrypted: '00', iv: '00', tag: '00' };
    db.prepare(
      `INSERT INTO api_keys (id, provider_id, key_name, encrypted_key, iv, tag, key_prefix, key_suffix)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('k1', 'p1', 'Key 1', sealed.encrypted, sealed.iv, sealed.tag, 'sk', 'test');
  }
  db.close();
}

function healthBoot(status: 'healthy' | 'unhealthy'): RestoreDrillBoot {
  return async ({ port }: RestoreDrillBootContext) => {
    const server = http.createServer((request, response) => {
      if (request.url === '/healthz') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status, database: 'ok' }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    return {
      stop: () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    };
  };
}

afterEach(async () => {
  await stopRestoreDrillScheduler();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('restore drill', () => {
  it('restores the newest backup, boots against it and checks health and keys', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backupDir = path.join(dir, 'backups');
    backupDatabase(dbPath, backupDir);

    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      boot: healthBoot('healthy'),
      healthTimeoutMs: 5000,
    });

    expect(result.ok).toBe(true);
    expect(result.backup).toContain('.backup-');
    expect(result.keyCheck?.total).toBe(1);
    expect(result.keyCheck?.undecryptable).toBe(0);
    expect(result.healthBody).toMatchObject({ status: 'healthy', database: 'ok' });
    expect(result.scratchDb).toBeTruthy();
    // A drill-owned scratch directory is removed after a successful run.
    expect(fs.existsSync(result.scratchDb)).toBe(false);
  });

  it('fails loudly when /healthz never becomes healthy and keeps the scratch database', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backupDir = path.join(dir, 'backups');
    backupDatabase(dbPath, backupDir);
    const scratchDir = path.join(dir, 'scratch');

    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      scratchDir,
      boot: healthBoot('unhealthy'),
      healthTimeoutMs: 400,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/healthz/i);
    expect(fs.existsSync(result.scratchDb)).toBe(true);
  });

  it('refuses a scratch directory that resolves to the live database', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backupDir = path.join(dir, 'backups');
    backupDatabase(dbPath, backupDir);
    const liveBefore = fs.readFileSync(dbPath);

    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      scratchDir: dir,
      boot: healthBoot('healthy'),
      healthTimeoutMs: 200,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/live database/i);
    // The live database must still hold its original rows, not the restored copy.
    expect(fs.readFileSync(dbPath).equals(liveBefore)).toBe(true);
  });

  it('refuses a symlinked scratch directory that resolves to the live database', async (ctx) => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backupDir = path.join(dir, 'backups');
    backupDatabase(dbPath, backupDir);
    const liveBefore = fs.readFileSync(dbPath);

    const alias = path.join(tempDir(), 'live-dir-alias');
    try {
      fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      ctx.skip();
      return;
    }

    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      scratchDir: alias,
      boot: healthBoot('healthy'),
      healthTimeoutMs: 200,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/live database/i);
    expect(fs.readFileSync(dbPath).equals(liveBefore)).toBe(true);
  });

  it('fails when there is no backup to restore', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    const emptyBackups = path.join(dir, 'empty');
    fs.mkdirSync(emptyBackups);

    const result = await runRestoreDrill({
      dbPath,
      backupDir: emptyBackups,
      boot: healthBoot('healthy'),
      healthTimeoutMs: 200,
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/No backup found/);
  });

  it('fails before booting when upstream keys cannot be decrypted', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath, 'bad');
    const backupDir = path.join(dir, 'backups');
    const backup = backupDatabase(dbPath, backupDir);
    // A legacy snapshot has no sidecar, so the drill reaches its own key check instead of being
    // stopped earlier by the manifest's unknown-key fingerprint.
    fs.rmSync(manifestPath(backup));

    let booted = false;
    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      scratchDir: path.join(dir, 'scratch'),
      healthTimeoutMs: 200,
      boot: async () => {
        booted = true;
        throw new Error('the drill must not boot with undecryptable keys');
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/undecryptable/);
    expect(result.errors.join(' ')).not.toMatch(/must not boot/);
    expect(booted).toBe(false);
    expect(result.keyCheck?.undecryptable).toBe(1);
  });

  it('aborts an in-flight drill and stops the server it booted', async () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'keygate.sqlite');
    createDatabase(dbPath);
    const backupDir = path.join(dir, 'backups');
    backupDatabase(dbPath, backupDir);

    const controller = new AbortController();
    let stopped = false;

    const result = await runRestoreDrill({
      dbPath,
      backupDir,
      signal: controller.signal,
      healthTimeoutMs: 10_000,
      boot: async ({ port }) => {
        const server = http.createServer((request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ status: 'starting', database: 'ok' }));
        });
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, '127.0.0.1', () => resolve());
        });
        setTimeout(() => controller.abort(), 50);
        return {
          stop: async () => {
            stopped = true;
            await new Promise<void>((resolve, reject) => {
              server.close((err) => (err ? reject(err) : resolve()));
            });
          },
        };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/aborted/i);
    expect(result.durationMs).toBeLessThan(5000);
    expect(stopped).toBe(true);
    // A drill-owned scratch directory is removed even though the drill failed via abort.
    expect(fs.existsSync(result.scratchDb)).toBe(false);
  });

  it('aborts and awaits the active scheduled drill during shutdown', async () => {
    let aborted = false;
    startRestoreDrillScheduler(
      0.000001,
      (options) =>
        new Promise<RestoreDrillResult>((resolve) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              resolve({
                ok: false,
                backup: null,
                scratchDb: '',
                healthUrl: '',
                healthBody: null,
                keyCheck: null,
                manifest: null,
                errors: ['restore drill aborted'],
                durationMs: 0,
              });
            },
            { once: true }
          );
        })
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    await stopRestoreDrillScheduler();
    expect(aborted).toBe(true);
  });
});
