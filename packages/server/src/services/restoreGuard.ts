import fs from 'node:fs';
import path from 'node:path';

/**
 * Imported first by the server. While a restore is replacing the database (see
 * scripts/live/backup-tools.mjs) it holds a lock file beside it; opening the database then would
 * race the swap, so the server does not start. A lock left by a restore that is no longer
 * running is ignored.
 */
const dbPath = process.env.DATABASE_PATH || path.join(path.resolve(process.cwd(), 'data'), 'ledger.db');
const lock = `${dbPath}.restore-lock`;
if (fs.existsSync(lock)) {
  const running = (() => {
    try { process.kill(Number(fs.readFileSync(lock, 'utf8')), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  })();
  if (running) {
    console.error(`A restore is replacing the database (${lock}). Start Ledger again when it has finished.`);
    process.exit(1);
  }
}
