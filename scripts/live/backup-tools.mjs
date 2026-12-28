// Backup and restore of the database and receipt pictures for db-backup.sh and db-restore.sh.
// Run from the repository root. Order matters: pictures are copied first (they only ever add
// files named by their content, so a failure leaves nothing half-changed), and the database is
// replaced last, from a copy that was checked, after the current one was saved with its WAL.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, listReceiptFiles } from './receipts.mjs';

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

/** A consistent copy that includes changes still in the write-ahead log. */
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

async function backup() {
  plainFile(database);
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  const receipts = path.join(data, 'receipts');
  const added = fs.existsSync(receipts) ? copyReceiptFiles(receipts, path.join(backups, 'receipts')) : null;
  const target = path.join(backups, `ledger-${stamp()}.db`);
  await snapshot(database, target);
  console.log(`✓ Backed up to ${path.relative(process.cwd(), target)}`);
  if (added !== null) console.log(`✓ Receipt files backed up to backups/receipts (${added} new)`);
}

async function restore(file) {
  const source = path.resolve(file);
  plainFile(source);
  verified(source);
  const saved = path.join(path.dirname(source), 'receipts');
  const hasPictures = fs.existsSync(saved);
  if (hasPictures) listReceiptFiles(saved);
  let added = 0;
  if (hasPictures) added = copyReceiptFiles(saved, path.join(data, 'receipts'));

  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  if (fs.existsSync(database)) {
    plainFile(database);
    await snapshot(database, path.join(backups, `ledger-pre-restore-${stamp()}.db`));
    console.log('✓ Current database saved first');
  }
  const staged = `${database}.${process.pid}.restoring`;
  try {
    fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
    verified(staged);
    for (const suffix of ['-wal', '-shm']) fs.rmSync(`${database}${suffix}`, { force: true });
    fs.renameSync(staged, database);
  } finally { fs.rmSync(staged, { force: true }); }
  console.log(`✓ Database restored from ${file}`);
  if (hasPictures) console.log(`✓ Receipt files restored (${added} new)`);
  else console.log('Only the database was restored: no receipt files were found beside the backup, so receipts show "Picture missing" unless their pictures are still in the data folder.');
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
