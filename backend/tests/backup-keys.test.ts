import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  assertBackupSignature,
  decryptFileWithKey,
  decryptFileWithKeys,
  encryptFile,
  encryptFileWithKey,
  encryptedBackupFormat,
  signBackupEd25519,
  verifyBackupEd25519,
} from '../src/db/backup.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-backup-keys-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backup signatures and encryption', () => {
  it('signs with Ed25519 and verifies with only the public key', () => {
    const dir = tempDir();
    const file = path.join(dir, 'archive.sqlite');
    fs.writeFileSync(file, 'backup bytes');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    signBackupEd25519(file, privatePem);
    expect(verifyBackupEd25519(file, publicPem)).toBe(true);

    const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyBackupEd25519(file, other)).toBe(false);
    expect(() => assertBackupSignature(file, undefined, publicPem)).not.toThrow();
    expect(() => assertBackupSignature(file, undefined, other)).toThrow(/Ed25519/);
  });

  it('encrypts with a dedicated key and supports a previous key during rotation', () => {
    const dir = tempDir();
    const plain = path.join(dir, 'plain.sqlite');
    fs.writeFileSync(plain, 'provider secrets');
    const encrypted = path.join(dir, 'plain.sqlite.enc');

    encryptFileWithKey(plain, encrypted, 'new-backup-key-material');
    expect(encryptedBackupFormat(encrypted)).toBe('KG2');
    expect(() => decryptFileWithKey(encrypted, path.join(dir, 'wrong'), 'wrong-key')).toThrow(
      /different backup key|Unsupported state|auth/i
    );

    const out = path.join(dir, 'restored.sqlite');
    decryptFileWithKeys(encrypted, out, ['old-backup-key-material', 'new-backup-key-material']);
    expect(fs.readFileSync(out, 'utf8')).toBe('provider secrets');

    const legacy = path.join(dir, 'legacy.sqlite.enc');
    encryptFile(plain, legacy, 'legacy-passphrase');
    expect(encryptedBackupFormat(legacy)).toBe('KG1');
    expect(encryptedBackupFormat(plain)).toBeNull();
  });
});
