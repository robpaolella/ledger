#!/bin/bash
# Backup the current database and receipt pictures
set -e

if [ ! -f "./packages/server/data/ledger.db" ]; then
  echo "✗ No database found at ./packages/server/data/ledger.db"
  exit 1
fi

# Pictures are copied first, then the database is saved with its recent changes (SQLite's backup API),
# so a backup that appears is complete. Anything but plain receipt files stops the backup.
exec node scripts/live/backup-tools.mjs backup
