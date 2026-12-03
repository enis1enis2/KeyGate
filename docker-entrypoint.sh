#!/bin/sh
# Auto-backup before migration when user_version is older (opt-in via KEYGATE_BACKUP_BEFORE_MIGRATE=true)
if [ "${KEYGATE_BACKUP_BEFORE_MIGRATE:-false}" = "true" ]; then
  node -e "
    const Database = require('better-sqlite3');
    const fs = require('fs');
    const dbPath = process.env.KEYGATE_DB_PATH || '/app/data/keygate.sqlite';
    if (!fs.existsSync(dbPath)) process.exit(0);
    const db = new Database(dbPath, { readonly: true });
    const v = db.pragma('user_version', { simple: true });
    db.close();
    const { CURRENT_SCHEMA_VERSION } = require('./dist/db/migrations.js');
    if (v < CURRENT_SCHEMA_VERSION) {
      console.log('[Backup] Pre-migration backup triggered by entrypoint.');
      process.exit(0);
    }
    process.exit(1);
  " && node dist/backup-cli.js backup --out /app/data/backups || true
fi
exec node dist/index.js
