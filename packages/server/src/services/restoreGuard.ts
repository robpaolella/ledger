import fs from 'node:fs';
import path from 'node:path';

/**
 * Imported first by the server. While a restore is replacing the database (see
 * scripts/live/backup-tools.mjs) it holds a lock file beside it, and a server that opened the
 * database then would race the swap. The restore also holds the database file itself locked (an
 * empty one, when none existed), so a server that gets past this check by a hair still fails to
 * open it. A lock left by a restore that died means a swap may be unfinished: the server does not
 * start until the restore is run again.
 */
const dbPath = process.env.DATABASE_PATH || path.join(path.resolve(process.cwd(), 'data'), 'ledger.db');
const lock = `${dbPath}.restore-lock`;
if (fs.existsSync(lock)) {
  const running = (() => {
    try { process.kill(Number(fs.readFileSync(lock, 'utf8')), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  })();
  console.error(running
    ? `A restore is replacing the database (${lock}). Start Ledger again when it has finished.`
    : `An earlier restore did not finish (${lock}); the database may be half swapped. Run the restore again before starting Ledger.`);
  process.exit(1);
}
