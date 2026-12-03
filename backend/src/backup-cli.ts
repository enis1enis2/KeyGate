import 'dotenv/config';
import path from 'path';
import { backupDatabase, restoreDatabase, verifyBackup } from './db/backup.js';

// Deliberately does not import CONFIG: backups are most useful when the service cannot start
// (missing secrets, failed upgrade), so this only needs the database path.
const dbPath = process.env.KEYGATE_DB_PATH || path.resolve(process.cwd(), 'data', 'keygate.sqlite');

function usage(): never {
  console.error(`Usage:
  node dist/backup-cli.js backup [--out DIR]
  node dist/backup-cli.js verify <file>
  node dist/backup-cli.js restore <file>

Database: ${dbPath}`);
  process.exit(2);
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(`${name} needs a directory`);
    process.exit(2);
  }
  return value;
}

const [command, ...rest] = process.argv.slice(2);

try {
  if (command === 'backup') {
    const outDir = optionValue(rest, '--out');
    const file = backupDatabase(dbPath, outDir);
    console.log(`Backup written and verified: ${file}`);
  } else if (command === 'verify') {
    const file = rest[0];
    if (!file) usage();
    const result = verifyBackup(file);
    if (!result.ok) {
      console.error(
        `Invalid backup: integrity=${result.integrity}` +
          (result.missingTables.length ? `, missing=${result.missingTables.join(',')}` : '')
      );
      process.exit(1);
    }
    console.log(`Backup OK: ${file} (${result.tables.length} tables, integrity=ok)`);
  } else if (command === 'restore') {
    const file = rest[0];
    if (!file) usage();
    const result = restoreDatabase(file, dbPath);
    console.log(`Restored ${result.restoredFrom} -> ${dbPath}`);
    if (result.safetySnapshot) {
      console.log(`Previous database saved as ${result.safetySnapshot}`);
    }
    console.log('Start the gateway now; the next boot applies the schema and migrations.');
  } else {
    usage();
  }
} catch (err) {
  console.error(`Backup command failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
