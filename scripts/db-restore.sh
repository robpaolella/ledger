#!/bin/bash
# Restore database from a backup
# Usage: ./scripts/db-restore.sh backups/ledger-20250221-143000.db
set -e

if [ -z "$1" ]; then
  echo "Usage: ./scripts/db-restore.sh <backup-file>"
  echo ""
  echo "Available backups:"
  ls -lh ./backups/*.db 2>/dev/null || echo "  No backups found"
  exit 1
fi

if [ ! -f "$1" ]; then
  echo "✗ Backup file not found: $1"
  exit 1
fi

DB_PATH="./packages/server/data/ledger.db"
BACKUP_RECEIPTS="$(dirname "$1")/receipts"

# Check the pictures before anything is replaced: a backup with links or stray files is refused whole.
if [ -d "$BACKUP_RECEIPTS" ] && ! node scripts/live/receipts.mjs check "$BACKUP_RECEIPTS" >/dev/null; then
  echo "✗ The receipt files beside this backup are not safe to restore. Nothing was changed."
  exit 1
fi

echo "⚠️  This will replace the current database with: $1"
read -p "Are you sure? (y/N): " confirm

if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
  echo "Cancelled."
  exit 0
fi

# Safety: backup current before restoring
if [ -f "$DB_PATH" ]; then
  TIMESTAMP=$(date +%Y%m%d-%H%M%S)
  mkdir -p ./backups
  cp "$DB_PATH" "./backups/ledger-pre-restore-$TIMESTAMP.db"
  echo "✓ Current database backed up first"
fi

rm -f "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm"
cp "$1" "$DB_PATH"
echo "✓ Database restored from $1"

# Bring back the receipt pictures the backup holds; files already present are kept. A receipt whose
# picture is in neither place shows "Picture missing" in Ledger rather than failing.
if [ -d "$BACKUP_RECEIPTS" ]; then
  mkdir -p "$(dirname "$DB_PATH")"
  if ADDED=$(node scripts/live/receipts.mjs copy "$BACKUP_RECEIPTS" "$(dirname "$DB_PATH")/receipts"); then
    echo "✓ Receipt files restored from $BACKUP_RECEIPTS ($ADDED)"
  else
    echo "✗ The database was restored, but copying the receipt files failed. Receipts will show \"Picture missing\" until they are copied back."
    exit 1
  fi
else
  echo "Only the database was restored: no receipt files were found beside the backup, so receipts show \"Picture missing\" unless their pictures are still in the data folder."
fi
