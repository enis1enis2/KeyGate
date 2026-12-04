import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from '../config.js';
import {
  appendBackupJournal,
  backupBaseName,
  checkKeys,
  deepVerify,
  defaultBackupDir,
  diffBackups,
  lastBackupInfo,
  notifyBackupFailure,
  restoreDatabase,
  type KeyCheckResult,
} from './backup.js';
import { verifyBackupManifest, type ManifestCheck } from './manifest.js';

export interface RestoreDrillBootContext {
  dbPath: string;
  port: number;
  env: Record<string, string | undefined>;
}

export interface RestoreDrillBooted {
  stop: () => Promise<void>;
  /** Optional captured child output, included when health never becomes ready. */
  logs?: () => string;
}

export type RestoreDrillBoot = (context: RestoreDrillBootContext) => Promise<RestoreDrillBooted>;

export interface RestoreDrillOptions {
  /** Live database path; used only to derive defaults and the journal location. */
  dbPath?: string;
  backupDir?: string;
  baseName?: string;
  /** Scratch directory. When omitted the drill creates and removes its own temp directory. */
  scratchDir?: string;
  healthTimeoutMs?: number;
  /** Keep a drill-owned scratch directory even on success (debugging). */
  keepScratch?: boolean;
  /** Aborts the drill and stops the server it booted; used by graceful shutdown. */
  signal?: AbortSignal;
  /** Injectable for tests; defaults to booting `dist/index.js` (or tsx in development). */
  boot?: RestoreDrillBoot;
}

export interface RestoreDrillResult {
  ok: boolean;
  backup: string | null;
  scratchDb: string;
  healthUrl: string;
  healthBody: unknown;
  keyCheck: KeyCheckResult | null;
  manifest: ManifestCheck | null;
  errors: string[];
  durationMs: number;
}

function packageRoot(): string {
  // src/db/restore-drill.ts and dist/db/restore-drill.js both sit two levels below the package root.
  return path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
}

function serverCommand(): { command: string; args: string[]; cwd: string } {
  const root = packageRoot();
  const distEntry = path.join(root, 'dist', 'index.js');
  if (fs.existsSync(distEntry)) {
    return { command: process.execPath, args: [distEntry], cwd: root };
  }
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (fs.existsSync(tsxCli)) {
    return { command: process.execPath, args: [tsxCli, path.join(root, 'src', 'index.ts')], cwd: root };
  }
  throw new Error(
    'Cannot boot the gateway for the restore drill: build the backend (dist/index.js) or install the tsx dev dependency.'
  );
}

function childEnv(dbPath: string, port: number): Record<string, string | undefined> {
  return {
    ...process.env,
    KEYGATE_DB_PATH: dbPath,
    HOST: '127.0.0.1',
    PORT: String(port),
    // The drill's child must not start its own schedulers or touch the live backup directory.
    KEYGATE_BACKUP_INTERVAL_HOURS: '0',
    KEYGATE_RESTORE_DRILL_INTERVAL_HOURS: '0',
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function bootServerProcess(context: RestoreDrillBootContext): Promise<RestoreDrillBooted> {
  const { command, args, cwd } = serverCommand();
  const child = spawn(command, args, {
    cwd,
    env: context.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let output = '';
  const append = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-4000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  let exited = false;
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      exited = true;
      resolve(code);
    });
  });

  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });

  return {
    logs: () => output.trim(),
    stop: async () => {
      if (exited) return;
      child.kill('SIGTERM');
      const force = setTimeout(() => {
        if (!exited) child.kill('SIGKILL');
      }, 5000);
      await exitPromise;
      clearTimeout(force);
    },
  };
}

function abortError(): Error {
  return new Error('restore drill aborted');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** Resolves symlinks/junctions for an existing path, or for a not-yet-created file's parent. */
function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/** True when both paths resolve (including symlinks) to the same file. Windows paths are case-insensitive. */
function samePath(a: string, b: string): boolean {
  const canonicalA = canonicalPath(a);
  const canonicalB = canonicalPath(b);
  return process.platform === 'win32'
    ? canonicalA.toLowerCase() === canonicalB.toLowerCase()
    : canonicalA === canonicalB;
}

async function waitForHealthy(url: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    try {
      const timeoutSignal = AbortSignal.timeout(2000);
      const res = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
      });
      const body = (await res.json()) as { status?: string; database?: string };
      if (res.ok && body.status === 'healthy' && body.database === 'ok') return body;
      lastError = `HTTP ${res.status} ${JSON.stringify(body)}`;
    } catch (err) {
      if (signal?.aborted) throw abortError();
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throwIfAborted(signal);
  throw new Error(`/healthz did not become healthy within ${timeoutMs}ms${lastError ? `: ${lastError}` : ''}`);
}

/**
 * Restores the newest backup into a scratch database, boots a gateway against it, checks
 * `/healthz` and decrypts every upstream key. Any problem is collected in `errors`; the drill
 * never touches the live database and always stops the child process it started.
 */
export async function runRestoreDrill(options: RestoreDrillOptions = {}): Promise<RestoreDrillResult> {
  const started = Date.now();
  const signal = options.signal;
  const dbPath = options.dbPath ?? CONFIG.dbPath;
  const backupDir = options.backupDir ?? defaultBackupDir(dbPath);
  const baseName = options.baseName ?? backupBaseName(dbPath);
  const timeoutMs = options.healthTimeoutMs ?? CONFIG.restoreDrill.timeoutMs;

  const errors: string[] = [];
  let backup: string | null = null;
  let manifest: ManifestCheck | null = null;
  let keyCheck: KeyCheckResult | null = null;
  let healthBody: unknown = null;
  let healthUrl = '';
  let booted: RestoreDrillBooted | null = null;
  let createdScratch = false;
  let scratchDir = options.scratchDir ?? '';
  let scratchDb = '';

  try {
    throwIfAborted(signal);

    const info = lastBackupInfo(backupDir, baseName);
    if (!info.path) throw new Error(`No backup found in ${backupDir} for ${baseName}`);
    backup = info.path;

    manifest = verifyBackupManifest(backup);
    if (!manifest.ok) {
      throw new Error(`backup manifest check failed: ${manifest.issues.join('; ')}`);
    }

    if (!scratchDir) {
      scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-drill-'));
      createdScratch = true;
    } else {
      fs.mkdirSync(scratchDir, { recursive: true });
    }
    scratchDb = path.join(scratchDir, 'keygate.sqlite');
    if (samePath(scratchDb, dbPath)) {
      throw new Error(
        `scratch database ${scratchDb} resolves to the live database; choose a different scratch directory`
      );
    }

    restoreDatabase(backup, scratchDb);
    throwIfAborted(signal);

    // A backup that opens is not enough: the restored copy must keep integrity, foreign keys and
    // every row the manifest recorded in the original snapshot.
    const deep = deepVerify(scratchDb);
    if (!deep.ok) {
      throw new Error(
        `restored database failed deep verification: integrity=${deep.integrity}` +
          (deep.foreignKeyErrors.length ? `; fk=${deep.foreignKeyErrors.join(', ')}` : '') +
          (deep.invariantErrors.length ? `; invariants=${deep.invariantErrors.join(', ')}` : '')
      );
    }
    const rowDiff = diffBackups(backup, scratchDb);
    const rowMismatches = Object.entries(rowDiff).filter(([, counts]) => counts.a !== counts.b);
    if (rowMismatches.length > 0) {
      throw new Error(
        `restored database row counts differ from the backup: ${rowMismatches
          .map(([table, counts]) => `${table} ${counts.a}->${counts.b}`)
          .join(', ')}`
      );
    }

    keyCheck = checkKeys(scratchDb);
    if (keyCheck.undecryptable > 0) {
      throw new Error(
        `key check failed: ${keyCheck.undecryptable} of ${keyCheck.total} upstream keys are undecryptable ` +
          `(${keyCheck.undecryptableRows.map((row) => row.id).slice(0, 5).join(', ')})`
      );
    }
    throwIfAborted(signal);

    const port = await freePort();
    healthUrl = `http://127.0.0.1:${port}/healthz`;
    const boot = options.boot ?? bootServerProcess;
    booted = await boot({ dbPath: scratchDb, port, env: childEnv(scratchDb, port) });
    throwIfAborted(signal);
    healthBody = await waitForHealthy(healthUrl, timeoutMs, signal);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (booted) {
      try {
        await booted.stop();
      } catch (err) {
        errors.push(`failed to stop drill server: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // A shutdown abort still owns its temp directory; only a real failure keeps it for inspection.
    const aborted = errors.includes('restore drill aborted');
    if (!options.keepScratch && createdScratch && (errors.length === 0 || aborted)) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  const result: RestoreDrillResult = {
    ok: errors.length === 0,
    backup,
    scratchDb,
    healthUrl,
    healthBody,
    keyCheck,
    manifest,
    errors,
    durationMs: Date.now() - started,
  };

  try {
    appendBackupJournal(dbPath, {
      action: 'restore-drill',
      backup: result.backup,
      ok: result.ok,
      errors: result.errors,
      durationMs: result.durationMs,
    });
  } catch {
    // Journaling is best-effort; the drill result is still returned and logged by the caller.
  }

  // A shutdown abort is not a backup failure, so it must not page anyone.
  if (!result.ok && !signal?.aborted && CONFIG.backup.alertWebhook) {
    void notifyBackupFailure(CONFIG.backup.alertWebhook, {
      event: 'restore-drill-failed',
      backup: result.backup,
      errors: result.errors,
    });
  }

  return result;
}

let drillTimer: ReturnType<typeof setInterval> | null = null;
let activeDrill: Promise<void> | null = null;
let activeDrillController: AbortController | null = null;

function runScheduledDrill(
  drill: (options?: RestoreDrillOptions) => Promise<RestoreDrillResult>
): void {
  if (activeDrill) return;
  const controller = new AbortController();
  activeDrillController = controller;
  activeDrill = drill({ signal: controller.signal })
    .then((result) => {
      if (result.ok) {
        console.log(`[RestoreDrill] OK: restored ${result.backup} and reached /healthz in ${result.durationMs}ms`);
      } else {
        console.error(`[RestoreDrill] FAILED: ${result.errors.join('; ')}`);
      }
    })
    .catch((err) => console.error('[RestoreDrill] FAILED:', err))
    .finally(() => {
      activeDrill = null;
      activeDrillController = null;
    });
}

/** Starts the in-process drill interval. `0` disables it (the default). */
export function startRestoreDrillScheduler(
  intervalHours: number,
  drill: (options?: RestoreDrillOptions) => Promise<RestoreDrillResult> = runRestoreDrill
): void {
  if (drillTimer || intervalHours <= 0) return;
  drillTimer = setInterval(() => runScheduledDrill(drill), intervalHours * 60 * 60 * 1000);
}

/**
 * Stops future drills and aborts/awaits any drill already running, so its booted gateway and
 * scratch database do not outlive the process.
 */
export async function stopRestoreDrillScheduler(): Promise<void> {
  if (drillTimer) {
    clearInterval(drillTimer);
    drillTimer = null;
  }
  activeDrillController?.abort();
  const pending = activeDrill;
  if (pending) await pending;
}
