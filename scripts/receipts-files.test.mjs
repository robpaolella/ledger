// Intent (receipt-storage): backups and restores copy receipt pictures only as plain files with
// Ledger's own names, whole or not at all, never over an existing file, and refuse links.
// Also runs db-backup.sh and db-restore.sh end to end on a scratch folder, on real SQLite files
// (including changes that exist only in the write-ahead log).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, listReceiptFiles } from './live/receipts.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Database = createRequire(path.join(repo, 'packages/server/package.json'))('better-sqlite3');
const hash = c => c.repeat(64);
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-copy-'));
const put = (root, sha, ext, text) => {
  fs.mkdirSync(path.join(root, sha.slice(0, 2)), { recursive: true });
  fs.writeFileSync(path.join(root, sha.slice(0, 2), `${sha}.${ext}`), text);
};

test('copies new picture files, keeps existing ones, skips writes in progress', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'one'); put(from, hash('a'), 'preview.jpg', 'one-preview'); put(from, hash('b'), 'pdf', 'two');
  fs.writeFileSync(path.join(from, 'aa', `${hash('a')}.jpg.123.partial`), 'half');
  assert.equal(copyReceiptFiles(from, to), 3);
  assert.equal(fs.readFileSync(path.join(to, 'aa', `${hash('a')}.jpg`), 'utf8'), 'one');
  assert.equal(fs.readdirSync(path.join(to, 'aa')).some(n => n.endsWith('.partial')), false);
  fs.writeFileSync(path.join(to, 'bb', `${hash('b')}.pdf`), 'kept');
  put(from, hash('c'), 'png', 'three');
  assert.equal(copyReceiptFiles(from, to), 1);
  assert.equal(fs.readFileSync(path.join(to, 'bb', `${hash('b')}.pdf`), 'utf8'), 'kept');
});

test('refuses links, stray files and a linked destination folder', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'one');
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(from, 'aa', `${hash('a')}.png`));
  assert.throws(() => listReceiptFiles(from), /not a link/);
  fs.rmSync(path.join(from, 'aa', `${hash('a')}.png`));
  fs.writeFileSync(path.join(from, 'aa', 'notes.txt'), 'x');
  assert.throws(() => listReceiptFiles(from), /Unexpected file/);
  fs.rmSync(path.join(from, 'aa', 'notes.txt'));
  fs.mkdirSync(path.join(dir, 'outside')); fs.mkdirSync(to);
  fs.symlinkSync(path.join(dir, 'outside'), path.join(to, 'aa'));
  assert.throws(() => copyReceiptFiles(from, to), /not a link/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'outside')), []);
});

function scripts(workdir) {
  fs.mkdirSync(path.join(workdir, 'scripts/live'), { recursive: true });
  for (const f of ['db-backup.sh', 'db-restore.sh', 'live/receipts.mjs', 'live/backup-tools.mjs']) fs.copyFileSync(path.join(repo, 'scripts', f), path.join(workdir, 'scripts', f));
  fs.mkdirSync(path.join(workdir, 'packages/server/data'), { recursive: true });
}
const env = { ...process.env, LEDGER_SQLITE_FROM: path.join(repo, 'packages/server/package.json') };
const run = (workdir, script, args = [], input = '') => spawnSync('bash', [`scripts/${script}`, ...args], { cwd: workdir, input, encoding: 'utf8', env });
/** Database whose newest rows stay in the WAL (the connection is left open, as a running app would). */
function liveDb(file, rows) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE t (v TEXT)');
  for (const r of rows) db.prepare('INSERT INTO t VALUES (?)').run(r);
  return db;
}
const values = file => { const db = new Database(file, { readonly: true }); try { return db.prepare('SELECT v FROM t ORDER BY rowid').all().map(r => r.v); } finally { db.close(); } };
const backupFile = dir => fs.readdirSync(path.join(dir, 'backups')).find(n => /^ledger-\d.*\.db$/.test(n));

test('backup captures rows still in the WAL, then restore brings database and pictures back', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const db = liveDb(path.join(data, 'ledger.db'), ['one', 'two']);
  put(path.join(data, 'receipts'), hash('d'), 'jpg', 'picture');
  assert.equal(fs.existsSync(path.join(data, 'ledger.db-wal')), true);
  const backup = run(dir, 'db-backup.sh');
  assert.equal(backup.status, 0, backup.stderr + backup.stdout);
  assert.match(backup.stdout, /Receipt files backed up .*\(1 new\)/);
  const file = backupFile(dir);
  assert.deepEqual(values(path.join(dir, 'backups', file)), ['one', 'two']);

  db.prepare('INSERT INTO t VALUES (?)').run('three'); db.close();
  fs.rmSync(path.join(data, 'receipts'), { recursive: true });
  const restored = run(dir, 'db-restore.sh', [`backups/${file}`], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.match(restored.stdout, /Database restored/);
  assert.match(restored.stdout, /Receipt files restored .*\(1 new\)/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['one', 'two']);
  assert.equal(fs.readFileSync(path.join(data, 'receipts', 'dd', `${hash('d')}.jpg`), 'utf8'), 'picture');
  const saved = fs.readdirSync(path.join(dir, 'backups')).find(n => n.startsWith('ledger-pre-restore-'));
  assert.deepEqual(values(path.join(dir, 'backups', saved)), ['one', 'two', 'three']);
});

test('backup refuses a database that is not SQLite, leaving no backup file', () => {
  const dir = scratch(); scripts(dir);
  fs.writeFileSync(path.join(dir, 'packages/server/data/ledger.db'), 'not a database at all, just text');
  const backup = run(dir, 'db-backup.sh');
  assert.notEqual(backup.status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).filter(n => n.endsWith('.db') || n.endsWith('.partial')).length : 0, 0);
});

test('a failed picture copy leaves the current database untouched', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const good = liveDb(path.join(dir, 'source.db'), ['restored']); good.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  fs.copyFileSync(path.join(dir, 'source.db'), path.join(dir, 'backups/ledger-1.db'));
  put(path.join(dir, 'backups/receipts'), hash('a'), 'jpg', 'picture');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']);
  fs.writeFileSync(path.join(data, 'receipts'), 'a file where the pictures folder must go');
  const failed = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout, /Database restored/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);
  assert.equal(fs.readdirSync(data).some(n => n.endsWith('.restoring')), false);
  current.close();
});

test('restore refuses a backup that fails its integrity check and unsafe pictures, changing nothing', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  fs.writeFileSync(path.join(dir, 'backups/ledger-bad.db'), 'garbage garbage garbage garbage');
  assert.notEqual(run(dir, 'db-restore.sh', ['backups/ledger-bad.db'], 'y\n').status, 0);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);

  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  fs.mkdirSync(path.join(dir, 'backups/receipts/aa'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'backups/receipts/aa', `${hash('a')}.jpg`));
  assert.notEqual(run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n').status, 0);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);
});

test('restore says when only the database came back', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const dbOnly = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(dbOnly.status, 0, dbOnly.stderr + dbOnly.stdout);
  assert.match(dbOnly.stdout, /Only the database was restored/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
});
