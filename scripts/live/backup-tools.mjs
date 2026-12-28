// Backup and restore of the database and receipt pictures for db-backup.sh and db-restore.sh.
// Run from the repository root. Backup: snapshot the database (WAL included), copy the pictures the
// snapshot refers to (they only ever get added, so they are still there), check every one is in the
// copy byte for byte, and only then publish the snapshot. Restore: hold the database offline, stage
// and check the restored copy, copy the pictures, save the current database, swap, and undo the
// swap if it fails.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, listReceiptFiles, missingPictures, pictureShortfall } from './receipts.mjs';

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
function shortfall(databaseFile, original, copy, knownMissing) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { return pictureShortfall(db, original, copy, knownMissing); } finally { db.close(); }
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
    // The snapshot comes first: pictures only ever get added, so every picture it refers to is
    // still there to copy afterwards. It appears as a backup only once the pictures are checked.
    const mirror = () => (fs.existsSync(receipts) ? copyReceiptFiles(receipts, path.join(backups, 'receipts')) : null);
    // Once before the snapshot (a picture deleted meanwhile is still kept) and once after (new ones).
    // What was already missing is noted first: a picture the snapshot refers to that is in neither
    // folder and was not among those was added and deleted in between, so the snapshot cannot be
    // recovered completely and is not published.
    const knownMissing = alreadyMissing(database, receipts);
    const first = mirror();
    await pauseAt('mirrored');
    await snapshot(database, staged);
    await pauseAt('snapshotted');
    const second = mirror();
    const added = first === null ? null : first + second;
    const { incomplete, absent } = shortfall(staged, receipts, path.join(backups, 'receipts'), knownMissing);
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
 * when something already has it open. Returns null when there is no database yet.
 */
function holdOffline(file) {
  if (!fs.existsSync(file)) return null;
  plainFile(file);
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  } catch (error) {
    db.close();
    throw new Error(`The database is in use (${error.code ?? error.message}). Stop Ledger before restoring.`);
  }
  return db;
}

/**
 * Keep every other start and restore away from the database name for the whole restore, also when
 * no database exists yet and also while the old file is moved aside and the new one renamed in
 * (an SQLite lock follows the file, not the name). Ledger's server checks the same file at start
 * (services/restoreGuard.ts). A lock left by a restore that died is taken over; one held by a
 * running process refuses. Returns a function that releases it.
 */
function claimName() {
  const lock = `${database}.restore-lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = Number(fs.readFileSync(lock, 'utf8'));
      let running = false;
      try { process.kill(holder, 0); running = true; } catch (e) { running = e.code === 'EPERM'; }
      if (running) throw new Error(`Another restore is running (process ${holder}); wait for it to finish.`);
      fs.rmSync(lock, { force: true });
    }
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
    fs.renameSync(staged, database);
  } catch (error) {
    const stuck = [];
    for (const [file, to] of aside.reverse()) {
      try { fs.renameSync(to, file); } catch { stuck.push(to); }
    }
    if (stuck.length) throw new Error(`${error.message}. The previous database could not be put back by name; its files are kept as: ${stuck.join(', ')}`);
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
  let offline = null;
  try { offline = holdOffline(database); } catch (error) { release(); throw error; }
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
    if (offline) {
      const savedCopy = path.join(backups, `ledger-pre-restore-${stamp()}.db`);
      await offline.backup(`${savedCopy}.partial`);
      verified(`${savedCopy}.partial`);
      fs.renameSync(`${savedCopy}.partial`, savedCopy);
      console.log('✓ Current database saved first');
    }
    previous = publish(staged);
    console.log(`✓ Database restored from ${file}`);
    if (!hasPictures) console.log('Only the database was restored: no receipt files were found beside the backup, so receipts show "Picture missing" unless their pictures are still in the data folder.');
    else if (absent.length) console.log(`✓ Receipt files copied (${added} new), but the restored database refers to ${absent.length} picture file(s) that are not in the data folder; those receipts show "Picture missing".`);
    else console.log(`✓ Receipt files restored (${added} new)`);
  } finally {
    // Closing writes the old database's last changes into its own (now set-aside) files, never into the new ones.
    offline?.close();
    for (const to of previous) fs.rmSync(to, { force: true });
    fs.rmSync(staged, { force: true });
    fs.rmSync(`${database}.partial`, { force: true });
    release();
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
