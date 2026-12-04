import { afterAll, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { CONFIG } from '../src/config.js';
import { ApiKeyRepo, ProviderRepo, getDb } from '../src/db/index.js';

// The rotation must not touch a single row unless the rollback snapshot exists. Simulate a full
// disk so `snapshotBeforeDestructive` throws, and keep the real backup module for every other export.
vi.mock('../src/db/backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/backup.js')>();
  return {
    ...actual,
    snapshotBeforeDestructive: vi.fn(() => {
      throw new Error('simulated snapshot failure: disk full');
    }),
  };
});

// Imported after the mock declaration; vi.mock is hoisted above it regardless.
import { rotateMasterKey } from '../src/reencrypt.js';

const PROVIDER_ID = 'rotation-failure-provider';
const KEY_ID = 'rotation-failure-key';
const ALGORITHM = 'aes-256-gcm';

function encryptWith(
  key: Buffer,
  plainText: string
): { encrypted: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return { encrypted, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

interface StoredKeyRow {
  encrypted_key: string;
  iv: string;
  tag: string;
  key_version: number;
  updated_at: string;
}

function readKeyRow(): StoredKeyRow {
  return getDb()
    .prepare('SELECT encrypted_key, iv, tag, key_version, updated_at FROM api_keys WHERE id = ?')
    .get(KEY_ID) as StoredKeyRow;
}

afterAll(() => {
  const db = getDb();
  db.prepare('DELETE FROM api_keys WHERE id = ?').run(KEY_ID);
  db.prepare('DELETE FROM providers WHERE id = ?').run(PROVIDER_ID);
});

describe('master-key rotation fails closed without a snapshot', () => {
  it('aborts before re-encrypting any row when the pre-rotation snapshot cannot be written', () => {
    ProviderRepo.create({
      id: PROVIDER_ID,
      name: 'Rotation Failure Provider',
      spec_yaml: 'name: rotation-failure',
    });

    // A row written with the previous key would normally be rewritten, so an unchanged ciphertext
    // proves the abort happened before the transaction started.
    const previousKey = crypto.createHash('sha256').update('previous_key_for_failed_rotation').digest();
    const sealed = encryptWith(previousKey, 'sk-needs-rotation');
    ApiKeyRepo.create({
      id: KEY_ID,
      provider_id: PROVIDER_ID,
      key_name: 'needs rotation',
      encrypted_key: sealed.encrypted,
      iv: sealed.iv,
      tag: sealed.tag,
      key_prefix: 'sk-need',
      key_suffix: 'tion',
    });

    CONFIG.previousMasterKeys.push(previousKey);
    try {
      const before = readKeyRow();
      expect(() => rotateMasterKey()).toThrow(/simulated snapshot failure/);
      expect(readKeyRow()).toEqual(before);
    } finally {
      const index = CONFIG.previousMasterKeys.findIndex((candidate) => candidate.equals(previousKey));
      if (index >= 0) CONFIG.previousMasterKeys.splice(index, 1);
    }
  });
});
