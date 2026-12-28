#!/bin/bash
# Backup the current database
set -e

DB_PATH="./packages/server/data/ledger.db"
BACKUP_DIR="./backups"
TIMESTAMP=$(date +%Y%m%d-%H%M%S)

if [ ! -f "$DB_PATH" ]; then
  echo "✗ No database found at $DB_PATH"
  exit 1
fi

mkdir -p "$BACKUP_DIR"
cp "$DB_PATH" "$BACKUP_DIR/ledger-$TIMESTAMP.db"
echo "✓ Backed up to $BACKUP_DIR/ledger-$TIMESTAMP.db"

# Receipt pictures live beside the database. Each file is named by its content and never changes,
# so the backup only adds files it does not already hold. A folder holding anything but plain
# receipt files is refused rather than copied.
RECEIPTS_DIR="$(dirname "$DB_PATH")/receipts"
if [ -d "$RECEIPTS_DIR" ]; then
  if ADDED=$(node scripts/live/receipts.mjs copy "$RECEIPTS_DIR" "$BACKUP_DIR/receipts"); then
    echo "✓ Receipt files backed up to $BACKUP_DIR/receipts ($ADDED)"
  else
    echo "✗ The database was backed up, but the receipt files were not."
    exit 1
  fi
fi
