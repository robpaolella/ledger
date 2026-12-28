#!/bin/bash
# Backup the current database and receipt pictures
set -e

if [ ! -f "./packages/server/data/ledger.db" ]; then
  echo "✗ No database found at ./packages/server/data/ledger.db"
  exit 1
fi

# The database is saved with its recent changes (SQLite's backup API), the pictures it refers to are
# copied (once before the snapshot, so a picture deleted meanwhile is still kept, and once after, for new
# ones), and the backup appears only when every one of them is in the copy. Anything but plain receipt
# files stops the backup.
exec node scripts/live/backup-tools.mjs backup
