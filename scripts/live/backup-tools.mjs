// Backup and restore of the database and receipt pictures for db-backup.sh and db-restore.sh.
// Run from the repository root. Backup: snapshot the database (WAL included), copy the pictures the
// snapshot refers to (never a file no receipt refers to), compare each with its original while copying,
// and publish the snapshot only once every one was copied or found identical in this run. Restore: hold the database offline, stage
// and check the restored copy, copy the pictures, save the current database, swap, and undo the
// swap if it fails.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, copySetAside, listReceiptFiles, missingPictures, pictureShortfall, referencedPictures } from './receipts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const Database = createRequire(process.env.LEDGER_SQLITE_FROM ?? path.join(here, '../../packages/server/package.json'))('better-sqlite3');
const data = path.resolve('packages/server/data');
const database = path.join(data, 'ledger.db');
const backups = path.resolve('backups');
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

function plainFile(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Expected an ordinary file, not a link: ${file}`);
}

/** Open read-only and require SQLite's own integrity check to pass. */
function verified(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error(`The database file failed its integrity check: ${file}`);
  } finally { db.close(); }
}

/** A consistent copy of a database, including changes still in its write-ahead log, left at `to` once it has passed its integrity check. */
async function snapshot(from, to) {
  const partial = `${to}.${process.pid}.partial`;
  const db = new Database(from, { readonly: true, fileMustExist: true });
  try {
    await db.backup(partial);
    verified(partial);
    fs.chmodSync(partial, 0o600);
    fs.renameSync(partial, to);
  } finally {
    db.close();
    fs.rmSync(partial, { force: true });
  }
}

/** Pictures a database refers to that a copy lacks; see pictureShortfall. */
function shortfall(databaseFile, original, copy, known) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { return pictureShortfall(db, original, copy, known); } finally { db.close(); }
}

/** Names of the pictures a database refers to. */
function referenced(databaseFile) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { return new Set(referencedPictures(db)); } finally { db.close(); }
}

/** Pictures the live database already refers to that are not in the data folder, noted before anything is copied. */
function alreadyMissing(databaseFile, original) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { return new Set(missingPictures(db, original)); } finally { db.close(); }
}

/** Tests only: stop at a named point of a backup until `<file>.<stage>.go` exists, so a test can change the data folder there. */
async function pauseAt(stage) {
  const file = process.env.LEDGER_BACKUP_TOOLS_BACKUP_PAUSE;
  if (!file) return;
  fs.writeFileSync(`${file}.${stage}`, '');
  while (!fs.existsSync(`${file}.${stage}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
}

async function backup() {
  plainFile(database);
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  const receipts = path.join(data, 'receipts');
  const target = path.join(backups, `ledger-${stamp()}.db`);
  const staged = `${target}.${process.pid}.staged`;
  try {
    // Pictures a receipt refers to are copied once before the snapshot (one deleted meanwhile is still
    // kept) and once after (new ones); a file no receipt refers to, such as one an interrupted upload
    // left, is never copied. What was already missing is noted first: a picture the snapshot refers to
    // that this backup could not copy and that was not already missing was removed while it ran, so
    // the snapshot cannot be recovered completely and is not published.
    const copy = path.join(backups, 'receipts');
    const seen = new Set();
    const mirror = (only) => (fs.existsSync(receipts) ? copyReceiptFiles(receipts, copy, { only, seen }) : null);
    const missing = alreadyMissing(database, receipts);
    const first = mirror(referenced(database));
    await pauseAt('mirrored');
    await snapshot(database, staged);
    await pauseAt('snapshotted');
    const second = mirror(new Set([...referenced(staged), ...referenced(database)]));
    const added = first === null ? null : first + second;
    const { incomplete, absent } = shortfall(staged, receipts, copy, { missing, seen });
    if (incomplete.length) throw new Error(`The receipt pictures were not fully backed up (${incomplete.length} missing); no backup was saved.`);
    fs.renameSync(staged, target);
    console.log(`✓ Backed up to ${path.relative(process.cwd(), target)}`);
    if (added !== null) console.log(`✓ Receipt files backed up to backups/receipts (${added} new)`);
    if (absent.length) console.log(`Note: ${absent.length} receipt picture file(s) were already missing from the data folder, so they are not in this backup.`);
  } finally { fs.rmSync(staged, { force: true }); }
}

/**
 * Take the destination database offline for the whole restore: an exclusive lock held until the
 * swap is finished or undone, so Ledger (or another restore) cannot open it in between. Refuses
 * when something already has it open. With no database yet it creates an empty one in the name's
 * place and holds that, so a Ledger that gets past its start-up check meets a locked file, not a free name.
 */
function holdOffline(file) {
  const exists = fs.existsSync(file);
  if (exists) plainFile(file);
  const db = new Database(file, { fileMustExist: exists, timeout: 0 });
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    if (exists) db.exec('BEGIN IMMEDIATE; ROLLBACK;');
    else db.exec('CREATE TABLE restore_placeholder (x)'); // a first restore holds an empty database in the name's place
  } catch (error) {
    db.close();
    if (!exists) fs.rmSync(file, { force: true });
    throw new Error(`The database is in use (${error.code ?? error.message}). Stop Ledger before restoring.`);
  }
  return { db, placeholder: !exists };
}

/**
 * Keep every other start and restore away from the database name for the whole restore: a lock
 * file created exclusively, held until the swap is finished or undone, also when no database
 * exists yet (see holdOffline). Ledger's server takes the same lock while it opens the database and
 * refuses to start while a restore holds it (services/restoreGuard.ts); a restore likewise waits for a
 * start. A lock whose restore died is cleared by one process at a time, and only if it is still the lock
 * that was read; if that restore had already moved the old database aside and not put it back, nothing is
 * touched and the kept files are named. A restore whose rollback could not finish keeps its lock.
 */
function claimName() {
  const lock = `${database}.restore-lock`;
  const mine = String(process.pid);
  // Only the owner's own text is ever removed: a delayed release can never take down a later owner's lock.
  const release = () => { try { if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true }); } catch { /* already gone */ } };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx', mode: 0o600 });
      return release;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let text;
    try { text = fs.readFileSync(lock, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const starting = text.startsWith('start '); // Ledger itself, while it opens the database (services/restoreGuard.ts)
    const holder = Number(starting ? text.slice(6) : text);
    let running = false;
    try { process.kill(holder, 0); running = true; } catch (error) { running = error.code === 'EPERM'; }
    // As in the server's guard: a start lock is only believed for two minutes (a process number can be reused).
    if (starting && Date.now() - fs.statSync(lock).mtimeMs > 120_000) running = false;
    if (running) throw new Error(starting ? `Ledger is starting (process ${holder}); wait for it to finish.` : `Another restore is running (process ${holder}); wait for it to finish.`);
    const kept = fs.readdirSync(data).filter(name => /^ledger\.db(-wal|-shm)?\..*\.previous$/.test(name));
    if (!starting && !fs.existsSync(database) && kept.length) {
      throw new Error(`An earlier restore stopped part-way and the previous database is kept as ${kept.map(name => path.join(data, name)).join(', ')}. Put it back by name (remove the ".<time>-<process>.previous" ending), delete ${lock}, and run the restore again.`);
    }
    // One process at a time clears a dead lock, and only if it is still the lock that was read:
    // nobody else can have replaced it meanwhile, as a new lock needs the name to be free.
    const mutex = `${lock}.takeover`;
    try { fs.writeFileSync(mutex, mine, { flag: 'wx', mode: 0o600 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(mutex).mtimeMs > 120_000) { fs.rmSync(mutex, { force: true }); continue; } } catch { continue; }
      throw new Error(`Another process is clearing a dead restore lock (${mutex}); try again in a moment.`);
    }
    try {
      let now = null;
      try { now = fs.readFileSync(lock, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (now !== null && now !== text) throw new Error('Another restore started just now; wait for it to finish.');
      if (now !== null) fs.rmSync(lock);
    } finally { fs.rmSync(mutex, { force: true }); }
  }
  throw new Error(`Could not take the restore lock ${lock}.`);
}

/** Put the staged database in place. The current files stay beside it until the new one is in, and come back if anything fails. */
function publish(staged) {
  const sides = ['', '-wal', '-shm'].map(suffix => `${database}${suffix}`);
  const aside = [];
  // A name of its own each time: files kept from an earlier failed restore are never overwritten.
  const tag = `${stamp()}-${process.pid}`;
  try {
    for (const file of sides) {
      if (!fs.existsSync(file)) continue;
      const to = `${file}.${tag}.previous`;
      fs.renameSync(file, to);
      aside.push([file, to]);
    }
    if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'after-aside') throw new Error('Injected failure (tests only)');
    if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'after-aside-stuck') { // tests only: the old name is taken, so it cannot be put back
      fs.mkdirSync(path.join(database, 'blocker'), { recursive: true });
      throw new Error('Injected failure (tests only)');
    }
    fs.renameSync(staged, database);
  } catch (error) {
    const stuck = [];
    for (const [file, to] of aside.reverse()) {
      try { fs.renameSync(to, file); } catch { stuck.push(to); }
    }
    if (stuck.length) throw Object.assign(new Error(`${error.message}. The previous database could not be put back by name; its files are kept as: ${stuck.join(', ')}`), { unresolved: true });
    throw error;
  }
  return aside.map(([, to]) => to);
}

async function restore(file) {
  const source = path.resolve(file);
  plainFile(source);
  verified(source);
  const saved = path.join(path.dirname(source), 'receipts');
  const hasPictures = fs.existsSync(saved);
  if (hasPictures) listReceiptFiles(saved);

  fs.mkdirSync(data, { recursive: true });
  const release = claimName();
  let held = null;
  try { held = holdOffline(database); } catch (error) { release(); throw error; }
  let published = false;
  let unresolved = false;
  const staged = `${database}.${process.pid}.restoring`;
  let previous = [];
  try {
    // Everything that can fail is done before the database is replaced: a staged, checked copy of the
    // backup (with any changes still in its write-ahead log), the pictures, and the current database saved.
    await snapshot(source, staged);
    if (process.env.LEDGER_BACKUP_TOOLS_PAUSE) {
      fs.writeFileSync(process.env.LEDGER_BACKUP_TOOLS_PAUSE, 'staged'); // tests only: lets a test try to open the database now
      while (!fs.existsSync(`${process.env.LEDGER_BACKUP_TOOLS_PAUSE}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    const added = hasPictures ? copyReceiptFiles(saved, path.join(data, 'receipts')) : 0;
    const { absent } = shortfall(staged, null, path.join(data, 'receipts'));
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    if (!held.placeholder) {
      const savedCopy = path.join(backups, `ledger-pre-restore-${stamp()}.db`);
      await held.db.backup(`${savedCopy}.partial`);
      verified(`${savedCopy}.partial`);
      fs.renameSync(`${savedCopy}.partial`, savedCopy);
      // The saved database must come back with its pictures: the restored (older) database may not refer to
      // pictures only the current one does, and Ledger removes pictures no receipt refers to when it starts.
      const live = path.join(data, 'receipts');
      if (fs.existsSync(live)) {
        const names = referencedPictures(held.db);
        copyReceiptFiles(live, path.join(backups, 'receipts'), { only: new Set(names) });
        copySetAside(live, path.join(backups, 'receipts'), names); // a deletion stopped before it committed: its receipt still needs them
      }
      console.log('✓ Current database and its receipt pictures saved first');
    }
    try { previous = publish(staged); } catch (error) { unresolved = Boolean(error.unresolved); throw error; }
    published = true;
    console.log(`✓ Database restored from ${file}`);
    if (!hasPictures) console.log('Only the database was restored: no receipt files were found beside the backup, so receipts show "Picture missing" unless their pictures are still in the data folder.');
    else if (absent.length) console.log(`✓ Receipt files copied (${added} new), but the restored database refers to ${absent.length} picture file(s) that are not in the data folder; those receipts show "Picture missing".`);
    else console.log(`✓ Receipt files restored (${added} new)`);
  } finally {
    // Closing writes the old database's last changes into its own (now set-aside) files, never into the new ones.
    held.db.close();
    if (held.placeholder && !published) for (const side of ['', '-journal']) fs.rmSync(`${database}${side}`, { force: true });
    for (const to of previous) fs.rmSync(to, { force: true });
    fs.rmSync(staged, { force: true });
    fs.rmSync(`${database}.partial`, { force: true });
    if (!unresolved) release(); // an unresolved rollback keeps the lock (its owner is then gone), so Ledger does not start on it
  }
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === 'backup') await backup();
  else if (command === 'restore' && argument) await restore(argument);
  else throw new Error('Usage: backup-tools.mjs backup | restore <backup-file>');
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
