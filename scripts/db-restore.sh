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

echo "⚠️  This will replace the current database with: $1"
read -p "Are you sure? (y/N): " confirm

if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
  echo "Cancelled."
  exit 0
fi

# The backup is checked, its pictures are copied, the current database is saved (with its recent
# changes) and only then replaced. If any step fails the current database is left as it was.
exec node scripts/live/backup-tools.mjs restore "$1"
