import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Imported first by the server, so it holds the database name before it opens the database, and keeps
 * holding it as long as it runs. The hold is an exclusive SQLite lock on a small file beside the
 * database (`<database>.owner-lock`); a restore (scripts/live/backup-tools.mjs) takes the same lock for
 * the whole swap and rollback. The operating system drops that lock when its owner's process ends,
 * however it ends, and no other process can mistake a live owner for a dead one, because nobody judges
 * by a process number or a file's age (both of which fail in a container, where Ledger is always
 * process 1). A restore that died part-way leaves `<database>.restore-lock` as a marker: the swap may be
 * unfinished, so Ledger refuses to start until the restore has been run again.
 */
const dbPath = process.env.DATABASE_PATH || path.join(path.resolve(process.cwd(), 'data'), 'ledger.db');
const marker = `${dbPath}.restore-lock`;

// Same words as RECOVERY and RECOVERY_LAST in scripts/live/receipts.mjs (a test compares them).
const recovery = "Keep the marker and every kept file as they are, and change nothing while a restore may still be running. A kept ledger.db file together with the -wal and -shm files that share its ending is the previous database; a kept -wal or -shm file alone is not usable, and a kept database holding only a table named restore_placeholder is just the empty stand-in a first restore held, not data. Recover the previous database only from a complete matching set whose database is not that stand-in, or from the saved copy backups/ledger-pre-restore-*.db made by that same restore if it got that far. If neither exists, move the kept files and the marker into a folder of your own (do not delete them) and run the restore again from the backup file you chose.";

const refuse = (message: string): never => { console.error(message); process.exit(1); };

let owner: Database.Database | null = null;
if (dbPath !== ':memory:') {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  owner = new Database(`${dbPath}.owner-lock`, { timeout: 0 });
  try { owner.exec('BEGIN EXCLUSIVE'); } catch {
    refuse(`Another Ledger is running or starting on this database, or a restore is replacing it (${dbPath}.owner-lock). Start Ledger again when it has finished.`);
  }
  if (fs.existsSync(marker)) refuse(`An earlier restore did not finish (${marker}); the database may be half swapped. Do not start Ledger on a mix of old and new files. ${recovery}`);
}

/** Kept referenced for the life of the process: closing or collecting the connection would drop the lock. */
export const databaseOwner: { close(): unknown } | null = owner;
