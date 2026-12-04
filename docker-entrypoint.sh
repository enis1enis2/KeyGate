#!/bin/sh
set -eu

DB_PATH="${KEYGATE_DB_PATH:-/app/data/keygate.sqlite}"
DB_DIR="${DB_PATH%/*}"
[ "$DB_DIR" = "$DB_PATH" ] && DB_DIR=.

# Opt-in gate: take a pre-migration backup before the process starts. The runtime gate in
# getDb() checks the same freshness window, so a failed backup here fails closed instead of
# letting the container boot and then reject the migration on every restart.
if [ "${KEYGATE_BACKUP_REQUIRED_BEFORE_MIGRATE:-false}" = "true" ]; then
  needs_backup="$(node -e '
    const Database = require("better-sqlite3");
    const fs = require("fs");
    const dbPath = process.env.KEYGATE_DB_PATH || "/app/data/keygate.sqlite";
    if (!fs.existsSync(dbPath)) { console.log("no"); process.exit(0); }
    const db = new Database(dbPath, { readonly: true });
    const v = db.pragma("user_version", { simple: true });
    db.close();
    const { CURRENT_SCHEMA_VERSION } = require("./dist/db/migrations.js");
    console.log(v < CURRENT_SCHEMA_VERSION ? "yes" : "no");
  ')"
  if [ "$needs_backup" = "yes" ]; then
    echo '[Backup] Pre-migration backup triggered by entrypoint.'
    node dist/backup-cli.js backup --out "$DB_DIR/backups"
  fi
fi

exec node dist/index.js
