// Master-key rotation helper.
//
// Rotation procedure:
//   1. Generate a new key:                     openssl rand -hex 32
//   2. Set KEYGATE_MASTER_KEY to the new key and KEYGATE_MASTER_KEY_PREVIOUS to the old key.
//   3. Restart KeyGate. Decryption of old rows keeps working because both keys are tried.
//   4. Run `npm run reencrypt` (this script) to rewrite every row with the new key.
//   5. Remove KEYGATE_MASTER_KEY_PREVIOUS and restart.
//
// The script is idempotent: rows already on the current version are skipped, and a row that
// cannot be decrypted is left untouched and reported instead of being destroyed.

import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';
import { getDb, closeDb } from './db/index.js';
import { snapshotBeforeDestructive } from './db/backup.js';
import {
  CURRENT_KEY_VERSION,
  decryptSecret,
  decryptSecretWithCurrentKey,
  encryptSecret,
} from './crypto.js';

interface KeyRow {
  id: string;
  key_name: string;
  encrypted_key: string;
  iv: string;
  tag: string;
  key_version: number;
}

export interface RotationResult {
  snapshot: string;
  examined: number;
  rewritten: number;
  skipped: number;
  failed: string[];
}

/**
 * Re-encrypts every upstream key with the current master key.
 *
 * A rollback snapshot is taken first; if it cannot be written the rotation aborts before any row
 * is touched. The caller owns the database handle: this function never closes it.
 */
export function rotateMasterKey(): RotationResult {
  const db = getDb();
  const snapshot = snapshotBeforeDestructive(CONFIG.dbPath);
  const rows = db
    .prepare(`SELECT id, key_name, encrypted_key, iv, tag, key_version FROM api_keys`)
    .all() as KeyRow[];

  const update = db.prepare(
    `UPDATE api_keys
        SET encrypted_key = ?, iv = ?, tag = ?, key_version = ?, updated_at = datetime('now')
      WHERE id = ?`
  );

  let rewritten = 0;
  let skipped = 0;
  const failed: string[] = [];

  const rotate = db.transaction(() => {
    for (const row of rows) {
      // Test decryption with the current key: if it succeeds the row is already on it, even
      // if key_version is stale after a prior rotation or a partial run.
      try {
        decryptSecretWithCurrentKey(row.encrypted_key, row.iv, row.tag);
        skipped += 1;
        continue;
      } catch {
        // Fall through and try to rotate using any available key (current or previous).
      }

      try {
        const plainText = decryptSecret(row.encrypted_key, row.iv, row.tag);
        const next = encryptSecret(plainText);
        update.run(next.encrypted, next.iv, next.tag, CURRENT_KEY_VERSION, row.id);
        rewritten += 1;
      } catch {
        // Never log the secret or ciphertext. The key name is enough to locate the row.
        failed.push(`${row.key_name} (${row.id})`);
      }
    }
  });
  rotate();

  return { snapshot, examined: rows.length, rewritten, skipped, failed };
}

function main(): void {
  const result = rotateMasterKey();
  console.log(`Safety snapshot: ${result.snapshot}`);
  console.log(`Rows examined : ${result.examined}`);
  console.log(`Re-encrypted  : ${result.rewritten}`);
  console.log(`Already current: ${result.skipped}`);

  if (result.failed.length > 0) {
    console.error(`Could not decrypt ${result.failed.length} row(s):`);
    for (const name of result.failed) console.error(`  - ${name}`);
    console.error(
      'These rows still use an unknown key. Restore the previous master key in ' +
        'KEYGATE_MASTER_KEY_PREVIOUS and run this script again.'
    );
    process.exitCode = 1;
  }

  closeDb();
}

// Run only when this file is the entry point (tsx/node dist), never when a test imports it.
let executedDirectly = false;
try {
  const entry = process.argv[1];
  executedDirectly =
    Boolean(entry) &&
    path.resolve(entry!).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
} catch {
  executedDirectly = false;
}
if (executedDirectly) main();
