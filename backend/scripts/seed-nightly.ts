import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';
import { encryptSecret } from '../src/crypto.js';

const target = process.argv[2];
if (!target) {
  console.error('Usage: tsx scripts/seed-nightly.ts <database path>');
  process.exit(2);
}

fs.mkdirSync(path.dirname(target), { recursive: true });
fs.rmSync(target, { force: true });
const db = new Database(target);
db.pragma('journal_mode = WAL');
db.exec(SCHEMA_SQL);
db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);

const providers = ['openai', 'anthropic', 'local'];
for (const id of providers) {
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    id,
    id,
    `nightly ${id}`,
    `name: ${id}\nbase_url: https://${id}.invalid/v1`
  );
}

const keys: Array<{ id: string; provider: string }> = [];
for (let i = 0; i < 6; i += 1) {
  const id = `key-${i}`;
  const provider = providers[i % providers.length]!;
  const sealed = encryptSecret(`sk-nightly-${i}`);
  db.prepare(
    `INSERT INTO api_keys (id, provider_id, key_name, encrypted_key, iv, tag, key_prefix, key_suffix)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, provider, `nightly key ${i}`, sealed.encrypted, sealed.iv, sealed.tag, 'sk-nig', `ht${i}`);
  keys.push({ id, provider });
}

db.prepare(
  `INSERT INTO model_aliases (id, alias_name, strategy, targets_json, description)
   VALUES (?, ?, ?, ?, ?)`
).run(
  'alias-1',
  'nightly-chat',
  'weighted-by-health',
  JSON.stringify([
    { provider_id: 'openai', model: 'gpt-4o-mini', weight: 1 },
    { provider_id: 'anthropic', model: 'claude-3-5-haiku', weight: 1 },
  ]),
  'nightly alias'
);

db.prepare(
  `INSERT INTO gateway_keys (id, name, token_hash, token_prefix, token_suffix)
   VALUES (?, ?, ?, ?, ?)`
).run(
  'gw-1',
  'nightly gateway key',
  crypto.createHash('sha256').update('kg-nightly-fixture').digest('hex'),
  'kg-live-',
  'nightly'
);

const insertLog = db.prepare(
  `INSERT INTO request_logs
   (id, trace_id, gateway_key_id, alias_name, pool_name, provider_id, key_id, model, status, status_code,
    latency_ms, prompt_tokens, completion_tokens, endpoint, cost)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const insertMany = db.transaction(() => {
  for (let i = 0; i < 500; i += 1) {
    const key = keys[i % keys.length]!;
    const failed = i % 11 === 0;
    insertLog.run(
      `req-${i}`,
      `trace-${i}`,
      'gw-1',
      'nightly-chat',
      'nightly-chat',
      key.provider,
      key.id,
      i % 2 === 0 ? 'gpt-4o-mini' : 'claude-3-5-haiku',
      failed ? 'error' : 'success',
      failed ? 502 : 200,
      50 + (i % 900),
      100 + (i % 400),
      50 + (i % 200),
      i % 5 === 0 ? 'embeddings' : 'chat',
      (i % 100) / 100_000
    );
  }
});
insertMany();
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();

console.log(`Seeded ${target}: ${providers.length} providers, ${keys.length} keys, 1 alias, 1 gateway key, 500 logs.`);
