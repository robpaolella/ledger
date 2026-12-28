import fs from 'node:fs';
import path from 'node:path';

/**
 * Imported first by the server, so it holds the database name while it opens the database. A restore
 * (scripts/live/backup-tools.mjs) keeps the same lock file beside the database from before it touches
 * the database until it has swapped or undone, and also refuses while this lock is held, so neither can
 * open or replace the database in the middle of the other. Ledger's lock reads "start <pid>"; a
 * restore's is its bare pid. A restore that died leaves its lock, which stops Ledger from starting until
 * the restore is run again (its swap may be unfinished). The restore also holds the database file itself
 * locked (an empty one when none existed), as a second barrier.
 */
const dbPath = process.env.DATABASE_PATH || path.join(path.resolve(process.cwd(), 'data'), 'ledger.db');
const lock = `${dbPath}.restore-lock`;
const mine = `start ${process.pid}`;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
// Opening the database takes moments. A start lock that names this very process was left by an earlier
// life of it (a container's Ledger is always process 1, so a restart finds its own number), and one older
// than this belongs to a process whose number may since have been given to another.
const START_LOCK_MAX_AGE_MS = 120_000;
const staleStart = (holder: number): boolean => {
  if (holder === process.pid) return true;
  try { return Date.now() - fs.statSync(lock).mtimeMs > START_LOCK_MAX_AGE_MS; } catch { return false; }
};

const refuse = (message: string): never => { console.error(message); process.exit(1); };

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
for (let attempt = 0; ; attempt++) {
  try { fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 }); break; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  let text: string;
  try { text = fs.readFileSync(lock, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 5) continue;
    throw error;
  }
  const starting = text.startsWith('start ');
  const holder = Number(starting ? text.slice(6) : text);
  if (!(starting && staleStart(holder)) && alive(holder)) refuse(starting ? `Another Ledger is starting on this database (${lock}).` : `A restore is replacing the database (${lock}). Start Ledger again when it has finished.`);
  if (!starting) refuse(`An earlier restore did not finish (${lock}); the database may be half swapped. Run the restore again before starting Ledger.`);
  // A start that died while opening left its lock behind; one process at a time clears it, only if it is still that lock.
  const mutex = `${lock}.takeover`;
  try { fs.writeFileSync(mutex, mine, { flag: 'wx', mode: 0o600 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Clearing takes a moment; a mutex left by a process that died doing it is cleared by whoever finds it old.
    try { if (Date.now() - fs.statSync(mutex).mtimeMs > START_LOCK_MAX_AGE_MS) { fs.rmSync(mutex, { force: true }); continue; } } catch { continue; }
    refuse(`Another process is clearing a dead lock (${mutex}); start Ledger again in a moment.`);
  }
  let changed = false;
  try {
    const now = fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : null;
    if (now !== null && now !== text) changed = true;
    else if (now !== null) fs.rmSync(lock);
  } finally { fs.rmSync(mutex, { force: true }); }
  if (changed) refuse('A restore started just now. Start Ledger again when it has finished.');
}

/** Called once the database is open: from then on the open database itself keeps a restore out. */
export function releaseStartLock(): void {
  try { if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true }); } catch { /* already gone */ }
}
