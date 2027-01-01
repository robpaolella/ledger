// Backup and restore of the database and receipt pictures for db-backup.sh and db-restore.sh.
// Run from the repository root. Backup: snapshot the database (WAL included), copy the pictures the
// snapshot refers to (never a file no receipt refers to), compare each with its original while copying,
// and publish the snapshot only once every one was copied or found identical in this run. Restore: hold the database offline, stage
// and check the restored copy, save the current database with its pictures (the pair is verified before the
// copy is kept), then check and copy in the backup's pictures (none may take the name of a picture a stopped
// deletion set aside), swap, and undo the swap if it fails. A database whose last restore did not finish
// (its marker file exists) is never backed up, imported or restored over, nor one a restore began on while it was
// being read (its restore count changed); a restore refused or failed before its swap takes back the pictures it installed.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { RECOVERY, RECOVERY_LAST, assertNoStagedConflict, assertRestoreFinished, copyReceiptFiles, listReceiptFiles, mirrorReceiptFiles, missingPictures, pictureShortfall, referencedPictures, restoreGeneration } from './receipts.mjs';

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
    for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${partial}${side}`, { force: true });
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
  const generation = restoreGeneration(database);
  assertRestoreFinished(database);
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
    const mirror = (only) => (fs.existsSync(receipts) ? mirrorReceiptFiles(receipts, copy, only, seen) : null);
    const missing = alreadyMissing(database, receipts);
    const first = mirror(referenced(database));
    await pauseAt('mirrored');
    await snapshot(database, staged);
    await pauseAt('snapshotted');
    const second = mirror(new Set([...referenced(staged), ...referenced(database)]));
    const added = first === null ? null : first + second;
    const { incomplete, absent } = shortfall(staged, receipts, copy, { missing, seen });
    if (incomplete.length) throw new Error(`The receipt pictures were not fully backed up (${incomplete.length} missing); no backup was saved.`);
    // A restore that began while this backup ran, even one that has finished since, may have left the snapshot half swapped.
    assertRestoreFinished(database, generation);
    fs.renameSync(staged, target);
    console.log(`✓ Backed up to ${path.relative(process.cwd(), target)}`);
    if (added !== null) console.log(`✓ Receipt files backed up to backups/receipts (${added} new)`);
    if (absent.length) console.log(`Note: ${absent.length} receipt picture file(s) were already missing from the data folder, so they are not in this backup.`);
  } finally { for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${staged}${side}`, { force: true }); }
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
  let standIn = false;
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    if (exists) db.exec('BEGIN IMMEDIATE; ROLLBACK;');
    else db.exec('CREATE TABLE restore_placeholder (x)'); // a first restore holds an empty database in the name's place
    // One an earlier first restore left (it stopped before swapping) is still only that stand-in: never saved as the current database.
    if (exists) {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
      standIn = tables.length === 1 && tables[0] === 'restore_placeholder';
    }
  } catch (error) {
    db.close();
    if (!exists) fs.rmSync(file, { force: true });
    throw new Error(`The database is in use (${error.code ?? error.message}). Stop Ledger before restoring.`);
  }
  return { db, placeholder: !exists || standIn };
}

/**
 * Keep every other start and restore away from the database name for the whole restore, also when no
 * database exists yet (see holdOffline). The hold is an exclusive SQLite lock on `<database>.owner-lock`,
 * the same one Ledger's server takes at start and keeps while it runs (services/restoreGuard.ts): the
 * operating system releases it when its owner's process ends, so a live owner is never taken for a dead
 * one by a process number or a file's age. A marker file `<database>.restore-lock` records that a swap
 * may be unfinished; it is removed once the swap is finished or undone, and kept when the rollback could
 * not finish or this process died, so Ledger does not start on a half-swapped database.
 */
function claimName() {
  const marker = `${database}.restore-lock`;
  const owner = new Database(`${database}.owner-lock`, { timeout: 0 });
  let existed = false;
  try { owner.exec('BEGIN EXCLUSIVE'); } catch (error) {
    owner.close();
    throw new Error(`Ledger is running or starting, or another restore is running (${error.code ?? error.message}); stop it or wait for it to finish.`);
  }
  try {
    existed = fs.existsSync(marker);
    const kept = fs.readdirSync(data).filter(name => /^ledger\.db(-wal|-shm)?\..*\.previous$/.test(name));
    if (existed && kept.length) {
      throw new Error(`An earlier restore stopped part-way and files of the previous database are kept as ${kept.map(name => path.join(data, name)).join(', ')}. ${RECOVERY}${RECOVERY_LAST}`);
    }
    // Read under the lock and before any marker exists: a failed read then leaves nothing that would stop Ledger starting on an untouched database.
    const count = `${database}.restore-count`;
    const previous = restoreGeneration(database);
    const next = previous === '' ? 1 : Number.isInteger(Number(previous)) ? Number(previous) + 1 : Date.now();
    const temp = `${count}.${process.pid}.partial`;
    // Only what this run created is taken back, so ownership starts when a file is opened for exclusive creation, before anything is written to it.
    let madeMarker = false; let madeTemp = false;
    const create = (file, text, made, hook) => {
      const fd = fs.openSync(file, 'wx', 0o600);
      made();
      // The write error is the one reported: a failed close must not replace it.
      let failure = null;
      try {
        if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'write-close' && hook === 'write-temp') { fs.closeSync(fd); throw new Error('Injected failure (tests only)'); }
        if (process.env.LEDGER_BACKUP_TOOLS_FAIL === hook) throw new Error('Injected failure (tests only)');
        fs.writeFileSync(fd, text);
      } catch (error) { failure = error; }
      try { fs.closeSync(fd); } catch (error) { failure ??= error; }
      if (failure) throw failure;
    };
    try {
      if (!existed) create(marker, String(process.pid), () => { madeMarker = true; }, 'write-marker');
      // The count is published whole or not at all, so a failed write leaves the previous value (never an empty file a retry would count from zero).
      create(temp, String(next), () => { madeTemp = true; }, 'write-temp');
      if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'count') throw new Error('Injected failure (tests only)');
      if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'count-stuck') { // tests only: the marker this run wrote cannot be removed again
        fs.rmSync(marker); fs.mkdirSync(path.join(marker, 'inner'), { recursive: true });
        throw new Error('Injected failure (tests only)');
      }
      fs.renameSync(temp, count);
    } catch (error) {
      // Nothing was swapped. A cleanup that fails never hides why the restore stopped, but is named: a marker left here stops Ledger starting.
      const left = [];
      if (madeTemp) try { fs.rmSync(temp, { force: true }); } catch { left.push(temp); }
      if (madeMarker) try { fs.rmSync(marker, { force: true }); } catch { left.push(marker); }
      if (left.length) error.message += `. Cleanup could not remove ${left.join(' and ')}${left.includes(marker) ? '; Ledger will not start until that marker is removed' : ''}`;
      throw error;
    }
  } catch (error) { owner.close(); throw error; }
  // `keep`: leave the marker (an unfinished swap, or one an earlier restore left that this run never began to replace).
  const release = (keep) => { if (!keep) fs.rmSync(marker, { force: true }); owner.close(); };
  return { release, existed };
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

/**
 * Remove exactly the files a refused restore installed and the folders it made for them, once empty. A removal
 * that fails does not stop the rest or hide why the restore was refused: what is left is returned for the caller to name.
 */
function undoCopies(created) {
  const left = [];
  for (const file of created.files) { try { fs.rmSync(file, { force: true }); } catch { left.push(file); } }
  for (const dir of created.dirs.reverse()) { try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') left.push(dir); } }
  return left;
}

/**
 * Reading the backup read-only leaves an empty log and index beside it. Those this run made are removed at the end;
 * a log the backup came with may hold its last changes and stays.
 */
async function restore(file) {
  const source = path.resolve(file);
  const made = ['-wal', '-shm'].filter(side => !fs.existsSync(`${source}${side}`));
  try { await restoreBackup(file); } finally {
    for (const side of made) {
      const name = `${source}${side}`;
      if (fs.existsSync(name) && (side === '-shm' || fs.statSync(name).size === 0)) fs.rmSync(name, { force: true });
    }
  }
}

async function restoreBackup(file) {
  const source = path.resolve(file);
  plainFile(source);
  const generation = restoreGeneration(source);
  assertRestoreFinished(source); // refused before SQLite opens it: its main file may lack changes set aside with it
  verified(source);
  const saved = path.join(path.dirname(source), 'receipts');
  const hasPictures = fs.existsSync(saved);
  // The backup's pictures as they are now: saving the current ones (below) may add to this same folder, and those are not part of it.
  const incoming = hasPictures ? new Set(listReceiptFiles(saved)) : null;

  fs.mkdirSync(data, { recursive: true });
  const { release, existed } = claimName();
  let held = null;
  try { held = holdOffline(database); } catch (error) { release(existed); throw error; }
  let published = false;
  let unresolved = false;
  const staged = `${database}.${process.pid}.restoring`;
  let previous = [];
  const created = { files: [], dirs: [] };
  const liveRoot = path.join(data, 'receipts');
  try {
    // Everything that can fail is done before the database is replaced: a staged, checked copy of the
    // backup (with any changes still in its write-ahead log), the pictures, and the current database saved.
    if (process.env.LEDGER_BACKUP_TOOLS_PAUSE_BEFORE_SNAPSHOT) { // tests only: the source was verified and is not read yet
      fs.writeFileSync(process.env.LEDGER_BACKUP_TOOLS_PAUSE_BEFORE_SNAPSHOT, 'verified');
      while (!fs.existsSync(`${process.env.LEDGER_BACKUP_TOOLS_PAUSE_BEFORE_SNAPSHOT}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    await snapshot(source, staged);
    // Only pictures the current database owns can be set aside for it: one a committed deletion left is removed at start-up.
    if (incoming && !held.placeholder && fs.existsSync(path.join(data, 'receipts'))) {
      const owned = new Set(referencedPictures(held.db));
      assertNoStagedConflict(saved, path.join(data, 'receipts'), [...incoming].filter(name => owned.has(name)));
    }
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    // The current database and its pictures are saved before any picture from the backup is installed: an
    // incoming picture under the same name as one the current database still owns (also one set aside by a
    // deletion that never committed) must not stand in for it, and a refusal here leaves everything as it was.
    if (!held.placeholder) {
      const savedCopy = path.join(backups, `ledger-pre-restore-${stamp()}.db`);
      try {
        await held.db.backup(`${savedCopy}.partial`);
        verified(`${savedCopy}.partial`);
        // The saved database must come back with its pictures: the restored (older) database may not refer to
        // pictures only the current one does. The pair is checked before the database copy is kept and before
        // the current database is replaced, so a picture the copy cannot hold whole stops the restore here.
        const live = path.join(data, 'receipts');
        if (fs.existsSync(live)) {
          const copy = path.join(backups, 'receipts');
          const seen = new Set();
          const missing = new Set(missingPictures(held.db, live));
          mirrorReceiptFiles(live, copy, new Set(referencedPictures(held.db)), seen);
          const { incomplete } = shortfall(`${savedCopy}.partial`, live, copy, { missing, seen });
          if (incomplete.length) throw new Error(`The current receipt pictures could not all be saved first (${incomplete.length} missing or unusable); the database was not replaced.`);
        }
        fs.renameSync(`${savedCopy}.partial`, savedCopy);
      } finally { for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${savedCopy}.partial${side}`, { force: true }); }
      console.log('✓ Current database and its receipt pictures saved first');
    }
    const added = hasPictures ? copyReceiptFiles(saved, liveRoot, { only: incoming, created }) : 0;
    const { absent } = shortfall(staged, null, path.join(data, 'receipts'));
    if (process.env.LEDGER_BACKUP_TOOLS_PAUSE) {
      fs.writeFileSync(process.env.LEDGER_BACKUP_TOOLS_PAUSE, 'staged'); // tests only: everything is staged and copied, the swap has not begun
      while (!fs.existsSync(`${process.env.LEDGER_BACKUP_TOOLS_PAUSE}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    // Still settled after its last read, so what was staged and copied is what is published; also when a restore of the source began and ended meanwhile.
    assertRestoreFinished(source, generation);
    try { previous = publish(staged); } catch (error) { unresolved = Boolean(error.unresolved); throw error; }
    published = true;
    if (process.env.LEDGER_BACKUP_TOOLS_PAUSE_SWAPPED) { // tests only: stop after the swap, before the old files are cleaned up
      fs.writeFileSync(process.env.LEDGER_BACKUP_TOOLS_PAUSE_SWAPPED, 'swapped');
      while (!fs.existsSync(`${process.env.LEDGER_BACKUP_TOOLS_PAUSE_SWAPPED}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    console.log(`✓ Database restored from ${file}`);
    if (!hasPictures) console.log('Only the database was restored: no receipt files were found beside the backup, so receipts show "Picture missing" unless their pictures are still in the data folder.');
    else if (absent.length) console.log(`✓ Receipt files copied (${added} new), but the restored database refers to ${absent.length} picture file(s) that are not in the data folder; those receipts show "Picture missing".`);
    else console.log(`✓ Receipt files restored (${added} new)`);
  } finally {
    // Closing writes the old database's last changes into its own (now set-aside) files, never into the new ones.
    held.db.close();
    // A refused or failed restore leaves the data folder as it found it: the pictures this run installed are taken back
    // (not when the swap could not be undone, which keeps everything as it is).
    if (!published && !unresolved) {
      const left = undoCopies(created);
      if (left.length) console.error(`Note: the pictures this restore had installed could not all be removed again; these are still in the data folder: ${left.join(', ')}`);
    }
    if (held.placeholder && !published) for (const side of ['', '-journal']) fs.rmSync(`${database}${side}`, { force: true });
    for (const to of previous) fs.rmSync(to, { force: true });
    // Reading the staged copy read-only leaves an empty log and an index beside it; every page is in the copy itself.
    for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${staged}${side}`, { force: true });
    // The marker stays while a swap is unresolved, and an earlier restore's marker stays until a swap has completed here.
    release(unresolved || (existed && !published));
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
