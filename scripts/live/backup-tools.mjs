// Backup and restore of the database and receipt pictures for db-backup.sh and db-restore.sh.
// Run from the repository root. Order matters: pictures are copied first (they only ever add
// files named by their content, so a failure leaves nothing half-changed), and the database is
// replaced last, from a copy that was checked, after the current one was saved with its WAL.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, listReceiptFiles, pictureShortfall } from './receipts.mjs';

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
function shortfall(databaseFile, original, copy) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { return pictureShortfall(db, original, copy); } finally { db.close(); }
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
    await snapshot(database, staged);
    const added = fs.existsSync(receipts) ? copyReceiptFiles(receipts, path.join(backups, 'receipts')) : null;
    const { incomplete, absent } = shortfall(staged, receipts, path.join(backups, 'receipts'));
    if (incomplete.length) throw new Error(`The receipt pictures were not fully backed up (${incomplete.length} missing); no backup was saved.`);
    fs.renameSync(staged, target);
    console.log(`✓ Backed up to ${path.relative(process.cwd(), target)}`);
    if (added !== null) console.log(`✓ Receipt files backed up to backups/receipts (${added} new)`);
    if (absent.length) console.log(`Note: ${absent.length} receipt picture file(s) were already missing from the data folder, so they are not in this backup.`);
  } finally { fs.rmSync(staged, { force: true }); }
}

/** Refuse to replace a database another process has open. Looking takes an exclusive lock for an instant. */
function assertNotInUse(file) {
  if (!fs.existsSync(file)) return;
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    db.pragma('locking_mode = EXCLUSIVE');
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  } catch (error) {
    throw new Error(`The database is in use (${error.code ?? error.message}). Stop Ledger before restoring.`);
  } finally { db.close(); }
}

/** Put the staged database in place. The current files stay beside it until the new one is in, and come back if anything fails. */
function publish(staged) {
  const sides = ['', '-wal', '-shm'].map(suffix => `${database}${suffix}`);
  const aside = [];
  try {
    for (const file of sides) {
      if (!fs.existsSync(file)) continue;
      const to = `${file}.previous`;
      fs.renameSync(file, to);
      aside.push([file, to]);
    }
    if (process.env.LEDGER_BACKUP_TOOLS_FAIL === 'after-aside') throw new Error('Injected failure (tests only)');
    fs.renameSync(staged, database);
  } catch (error) {
    for (const [file, to] of aside.reverse()) fs.renameSync(to, file);
    throw error;
  }
  for (const [, to] of aside) fs.rmSync(to, { force: true });
}

async function restore(file) {
  const source = path.resolve(file);
  plainFile(source);
  verified(source);
  assertNotInUse(database);
  const saved = path.join(path.dirname(source), 'receipts');
  const hasPictures = fs.existsSync(saved);
  if (hasPictures) listReceiptFiles(saved);

  // Everything that can fail is done before the database is touched: a staged, checked copy of the
  // backup (with any changes still in its write-ahead log), the pictures, and the current database saved.
  const staged = `${database}.${process.pid}.restoring`;
  fs.mkdirSync(data, { recursive: true });
  try {
    await snapshot(source, staged);
    const added = hasPictures ? copyReceiptFiles(saved, path.join(data, 'receipts')) : 0;
    const { absent } = shortfall(staged, null, path.join(data, 'receipts'));
    fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
    if (fs.existsSync(database)) {
      plainFile(database);
      await snapshot(database, path.join(backups, `ledger-pre-restore-${stamp()}.db`));
      console.log('✓ Current database saved first');
    }
    publish(staged);
    console.log(`✓ Database restored from ${file}`);
    if (hasPictures) console.log(`✓ Receipt files restored (${added} new)`);
    else console.log('Only the database was restored: no receipt files were found beside the backup, so receipts show "Picture missing" unless their pictures are still in the data folder.');
    if (absent.length) console.log(`Note: ${absent.length} receipt picture file(s) are not in the data folder and will show "Picture missing".`);
  } finally { fs.rmSync(staged, { force: true }); }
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
