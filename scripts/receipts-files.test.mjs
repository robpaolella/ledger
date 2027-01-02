// Intent (receipt-storage): backups and restores copy receipt pictures only as plain files with
// Ledger's own names, whole or not at all, never over an existing file, and refuse links.
// Also runs db-backup.sh and db-restore.sh end to end on a scratch folder, on real SQLite files
// (including changes that exist only in the write-ahead log).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertNoStagedConflict, copyReceiptFiles, copySetAside, listReceiptFiles, missingPictures, pictureShortfall, referencedPictures } from './live/receipts.mjs';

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
  fs.writeFileSync(path.join(to, 'bb', `${hash('b')}.pdf`), 'two');
  put(from, hash('c'), 'png', 'three');
  assert.equal(copyReceiptFiles(from, to), 1);
  assert.equal(fs.readFileSync(path.join(to, 'bb', `${hash('b')}.pdf`), 'utf8'), 'two');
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
  withPictureRow(db, hash('d'));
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
  // Read before anything opens the restored database: the staged copy was opened read-only, which leaves a log and an index beside it.
  assert.deepEqual(fs.readdirSync(data).sort(), ['ledger.db', 'ledger.db.owner-lock', 'ledger.db.restore-count', 'receipts'],
    'the restore leaves only the database, its pictures and the shared lock and restore count in the data folder');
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
  current.close();
  const failed = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout + failed.stderr, /in use/); // it reached the picture copy
  assert.doesNotMatch(failed.stdout, /Database restored/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);
  assert.equal(fs.readdirSync(data).some(n => n.endsWith('.restoring')), false);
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

const withPictureRow = (db, sha, kind = 'jpeg', preview = 0) => {
  db.exec('CREATE TABLE IF NOT EXISTS receipt_files (id INTEGER PRIMARY KEY, sha256 TEXT, kind TEXT, has_preview INTEGER)');
  db.prepare('INSERT INTO receipt_files (sha256, kind, has_preview) VALUES (?, ?, ?)').run(sha, kind, preview);
};

test('restore reads rows that exist only in the backup\'s write-ahead log', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.mkdirSync(path.join(dir, 'backups'));
  const live = liveDb(path.join(dir, 'crashed.db'), ['in main file']);
  live.prepare('INSERT INTO t VALUES (?)').run('only in the log');
  fs.copyFileSync(path.join(dir, 'crashed.db'), path.join(dir, 'backups/ledger-1.db'));
  fs.copyFileSync(path.join(dir, 'crashed.db-wal'), path.join(dir, 'backups/ledger-1.db-wal'));
  live.close();
  const log = fs.readFileSync(path.join(dir, 'backups/ledger-1.db-wal'));
  const restored = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['in main file', 'only in the log']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'backups/ledger-1.db-wal')), log, 'the log the backup came with stays beside it');
});

test('a failure while putting the restored database in place brings the old one back, including rows only in its log', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  // A database left by a crashed Ledger: one row in the file, one only in the write-ahead log.
  const crashed = liveDb(path.join(dir, 'crashed.db'), ['current']);
  crashed.prepare('INSERT INTO t VALUES (?)').run('current, only in the log');
  fs.copyFileSync(path.join(dir, 'crashed.db'), path.join(data, 'ledger.db'));
  fs.copyFileSync(path.join(dir, 'crashed.db-wal'), path.join(data, 'ledger.db-wal'));
  crashed.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const failed = spawnSync('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'after-aside' } });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current', 'current, only in the log']);
  assert.deepEqual(fs.readdirSync(data).filter(n => n.endsWith('.previous') || n.endsWith('.restoring')), []);
});

test('restore refuses a database that another process has open', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const open = liveDb(path.join(data, 'ledger.db'), ['current']);
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const refused = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /in use/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);
  open.close();
});

test('backup is not saved when a picture copy differs, and notes pictures that were already missing', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const db = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(db, hash('a')); withPictureRow(db, hash('b'));
  db.close();
  put(path.join(data, 'receipts'), hash('a'), 'jpg', 'picture');
  const first = run(dir, 'db-backup.sh');
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, /1 receipt picture file\(s\) were already missing/);
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(n => /^ledger-\d.*\.db$/.test(n)).length, 1);

  fs.writeFileSync(path.join(dir, 'backups/receipts/aa', `${hash('a')}.jpg`), 'short');
  const second = run(dir, 'db-backup.sh');
  assert.notEqual(second.status, 0);
  assert.match(second.stderr + second.stdout, /differs from the original/);
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(n => /^ledger-\d.*\.db$/.test(n)).length, 1);
});

test('a picture the original folder has but the copy lacks is reported as incomplete, one that neither has as already missing', async () => {
  const { pictureShortfall } = await import('./live/receipts.mjs');
  const dir = scratch();
  const original = path.join(dir, 'original'); const copy = path.join(dir, 'copy');
  put(original, hash('a'), 'jpg', 'one'); put(original, hash('a'), 'preview.jpg', 'p'); put(copy, hash('a'), 'jpg', 'one');
  const db = new Database(':memory:');
  withPictureRow(db, hash('a'), 'jpeg', 1); withPictureRow(db, hash('b'), 'pdf');
  assert.deepEqual(pictureShortfall(db, original, copy), {
    incomplete: [path.join('aa', `${hash('a')}.preview.jpg`)],
    absent: [path.join('bb', `${hash('b')}.pdf`)],
  });
  db.close();
});

test('the database stays offline from the start of a restore until it is swapped: a new connection cannot open and write meanwhile', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const marker = path.join(dir, 'staged.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(fs.existsSync(marker), true, output);
  try {
    const other = new Database(path.join(data, 'ledger.db'), { timeout: 0 });
    try { assert.throws(() => other.prepare('INSERT INTO t VALUES (?)').run('written during restore'), /SQLITE_BUSY|locked|busy/i); } finally { other.close(); }
  } finally {
    fs.writeFileSync(`${marker}.go`, ''); // never leave the restore waiting, whatever the check found
  }
  assert.equal(await exited, 0, output);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
});

// LEDG-104 review: a restore removes only its own staging files. The log and index beside the backup belong to
// whichever connection has the backup open, and may appear while the restore runs.
test('a restore leaves the log and index beside its backup alone, also ones another connection opened while it ran', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const source = path.join(dir, 'backups/ledger-1.db');
  const good = liveDb(source, ['restored']); good.close();
  assert.deepEqual(['-wal', '-shm'].filter(side => fs.existsSync(`${source}${side}`)), [], 'the backup starts with no log or index');
  const marker = path.join(dir, 'staged.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(fs.existsSync(marker), true, output);
  let other;
  try {
    other = new Database(source);
    assert.deepEqual(other.prepare('SELECT v FROM t').all().map(r => r.v), ['restored']);
  } finally {
    fs.writeFileSync(`${marker}.go`, ''); // never leave the restore waiting, whatever the check found
  }
  try {
    assert.equal(await exited, 0, output);
    assert.deepEqual(['-wal', '-shm'].filter(side => fs.existsSync(`${source}${side}`)), ['-wal', '-shm'], 'the open connection keeps its log and index');
    assert.deepEqual(other.prepare('SELECT v FROM t').all().map(r => r.v), ['restored']);
  } finally { other?.close(); }
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
});

test('a copy that has the same size but other bytes, or sits in a linked folder, is not accepted as the picture', () => {
  const dir = scratch();
  const original = path.join(dir, 'original'); const copy = path.join(dir, 'copy');
  put(original, hash('a'), 'jpg', 'one'); put(copy, hash('a'), 'jpg', 'two');
  assert.throws(() => copyReceiptFiles(original, copy), /differs from the original/);
  const db = new Database(':memory:');
  withPictureRow(db, hash('c'));
  put(original, hash('c'), 'jpg', 'x');
  fs.mkdirSync(path.join(dir, 'elsewhere'));
  fs.writeFileSync(path.join(dir, 'elsewhere', `${hash('c')}.jpg`), 'x');
  fs.mkdirSync(copy, { recursive: true });
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(copy, 'cc'));
  return import('./live/receipts.mjs').then(({ pictureShortfall }) => {
    assert.deepEqual(pictureShortfall(db, original, copy).incomplete, [path.join('cc', `${hash('c')}.jpg`)]);
    db.close();
  });
});

/** Run a script that pauses at named points; `steps` is called with each stage name and may change the folders before releasing it. */
async function pausedRun(dir, script, args, marker, pauseVar, stages, atStage) {
  const child = spawn('bash', [`scripts/${script}`, ...args], { cwd: dir, env: { ...env, [pauseVar]: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  try {
    for (const stage of stages) {
      const flag = `${marker}.${stage}`;
      for (let i = 0; i < 500 && !fs.existsSync(flag); i++) await new Promise(r => setTimeout(r, 20));
      assert.equal(fs.existsSync(flag), true, `${stage}: ${output}`);
      try { await atStage(stage); } finally { fs.writeFileSync(`${flag}.go`, ''); }
    }
  } finally {
    for (const stage of stages) fs.writeFileSync(`${marker}.${stage}.go`, ''); // never leave the child waiting
  }
  return { code: await exited, output: () => output };
}

test('a backup is not published when a picture was added and deleted between its two copies, and one already missing beforehand is only noted', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const live = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(live, hash('a')); // already missing before the backup starts
  const marker = path.join(dir, 'pause');
  const result = await pausedRun(dir, 'db-backup.sh', [], marker, 'LEDGER_BACKUP_TOOLS_BACKUP_PAUSE', ['mirrored', 'snapshotted'], stage => {
    if (stage === 'mirrored') { // after the first copy, before the snapshot: a picture arrives
      withPictureRow(live, hash('b'));
      put(path.join(data, 'receipts'), hash('b'), 'jpg', 'new picture');
    } else fs.rmSync(path.join(data, 'receipts/bb', `${hash('b')}.jpg`)); // deleted before the second copy
  });
  assert.notEqual(result.code, 0, result.output());
  assert.match(result.output(), /not fully backed up \(1 missing\)/);
  assert.equal(backupFileOrNone(dir), undefined);
  live.close();
});

const backupFileOrNone = dir => (fs.existsSync(path.join(dir, 'backups')) ? backupFile(dir) : undefined);

test('a picture that was already missing before the backup began does not stop it', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const live = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(live, hash('a')); live.close();
  const out = run(dir, 'db-backup.sh');
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.match(out.stdout, /1 receipt picture file\(s\) were already missing/);
});

test('a restore holds the database name from the start, also when there is no database yet, and a second restore or a server start waits', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const marker = path.join(dir, 'staged.marker');
  const lock = path.join(data, 'ledger.db.restore-lock');
  fs.mkdirSync(data, { recursive: true });
  fs.rmSync(path.join(data, 'ledger.db'), { force: true });
  for (const f of ['-wal', '-shm']) fs.rmSync(path.join(data, `ledger.db${f}`), { force: true });
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: marker + '2' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  for (let i = 0; i < 500 && !fs.existsSync(marker + '2'); i++) await new Promise(r => setTimeout(r, 20));
  try {
    assert.equal(fs.existsSync(lock), true, output);
    const second = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
    assert.notEqual(second.status, 0);
    assert.match(second.stderr + second.stdout, /another restore is running/);
    const start = startServer(path.join(data, 'ledger.db'));
    assert.equal(start.status, 1, start.stderr);
    assert.match(start.stderr, /running or starting on this database, or a restore is replacing it/);
  } finally {
    fs.writeFileSync(`${marker}2.go`, '');
  }
  assert.equal(await exited, 0, output);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
  assert.equal(fs.existsSync(lock), false, 'the lock is released at the end');
});

test('a lock left by a restore that died is taken over, and files kept by an earlier failed restore are not overwritten', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  fs.writeFileSync(path.join(data, 'ledger.db.restore-lock'), '999999'); // no such process
  fs.writeFileSync(path.join(data, 'ledger.db.previous'), 'kept from an earlier failed restore');
  const out = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.equal(fs.readFileSync(path.join(data, 'ledger.db.previous'), 'utf8'), 'kept from an earlier failed restore');
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
});

/** The server's real start-up (its own source, through tsx) against a scratch database name; a refused start exits 1 at once. */
function startServer(database) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(repo, 'packages/server'), encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, DATABASE_PATH: database, PORT: '0', JWT_SECRET: 'x'.repeat(48), NODE_ENV: 'test' },
  });
}

test('the server does not start after a restore died, and says to run the restore again', () => {
  const dir = scratch(); fs.mkdirSync(path.join(dir, 'data'));
  const database = path.join(dir, 'data', 'ledger.db');
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  const start = startServer(database);
  assert.equal(start.status, 1, start.stderr);
  assert.match(start.stderr, /earlier restore did not finish/);
});

test('a restore that died with the database set aside is not taken over: it names the kept files', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  fs.writeFileSync(path.join(data, 'ledger.db.restore-lock'), '999999');
  fs.writeFileSync(path.join(data, 'ledger.db.20260101-1.previous'), 'the old database');
  const out = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(out.status, 0);
  assert.match(out.stderr + out.stdout, /ledger\.db\.20260101-1\.previous/);
  assert.equal(fs.existsSync(path.join(data, 'ledger.db')), false);
});

test('a restore that took over a dead lock holds the name: two more restores are refused meanwhile, with the database untouched, and it then finishes alone', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  fs.writeFileSync(path.join(data, 'ledger.db.restore-lock'), '999999');
  const marker = path.join(dir, 'staged.marker');
  const before = fs.readFileSync(path.join(data, 'ledger.db'));
  const start = (extra) => {
    const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
    const result = { output: '' };
    child.stdout.on('data', c => { result.output += c; }); child.stderr.on('data', c => { result.output += c; });
    child.stdin.end('y\n');
    result.exited = new Promise(resolve => child.on('exit', resolve));
    return result;
  };
  const first = start({ LEDGER_BACKUP_TOOLS_PAUSE: marker });
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 20));
  try {
    assert.equal(fs.existsSync(marker), true, first.output);
    for (const other of [start({}), start({})]) {
      assert.notEqual(await other.exited, 0, other.output);
      assert.match(other.output, /another restore is running/, other.output);
    }
    assert.equal(fs.existsSync(path.join(data, 'ledger.db.restore-lock')), true);
    assert.deepEqual(fs.readFileSync(path.join(data, 'ledger.db')), before);
  } finally { fs.writeFileSync(`${marker}.go`, ''); }
  assert.equal(await first.exited, 0, first.output);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
  assert.equal(fs.existsSync(path.join(data, 'ledger.db.restore-lock')), false);
});

test('while a restore runs with no database yet, a connection that gets past the guard meets a locked file', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const marker = path.join(dir, 'staged.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 20));
  try {
    assert.equal(fs.existsSync(marker), true, output);
    assert.throws(() => { const other = new Database(path.join(data, 'ledger.db'), { timeout: 0 }); try { other.pragma('journal_mode = WAL'); other.exec('CREATE TABLE t (v TEXT)'); } finally { other.close(); } }, /SQLITE_BUSY|locked|busy/i);
  } finally { fs.writeFileSync(`${marker}.go`, ''); }
  assert.equal(await exited, 0, output);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored']);
});

test('a copy file nobody verified this time is not accepted, even when it has contents and the live file is gone', () => {
  const dir = scratch();
  const original = path.join(dir, 'original'); const copy = path.join(dir, 'copy');
  put(copy, hash('a'), 'jpg', 'older copy of other bytes');
  const db = new Database(':memory:');
  withPictureRow(db, hash('a'));
  const name = path.join('aa', `${hash('a')}.jpg`);
  assert.deepEqual(pictureShortfall(db, original, copy, { missing: new Set(), seen: new Set() }), { incomplete: [name], absent: [] });
  assert.deepEqual(pictureShortfall(db, original, copy, { missing: new Set(), seen: new Set([name]) }), { incomplete: [], absent: [] });
  db.close();
});

test('a picture set aside by a deletion that has not finished is not counted as already missing', () => {
  const dir = scratch(); const original = path.join(dir, 'original');
  put(original, hash('a'), 'jpg', 'x');
  const name = path.join('aa', `${hash('a')}.jpg`);
  fs.renameSync(path.join(original, name), path.join(original, 'aa', `${hash('a')}.jpg.99.removing.partial`));
  const db = new Database(':memory:');
  withPictureRow(db, hash('a'));
  assert.deepEqual(missingPictures(db, original), []);
  fs.rmSync(path.join(original, 'aa', `${hash('a')}.jpg.99.removing.partial`));
  assert.deepEqual(missingPictures(db, original), [name]);
  db.close();
});

test('a backup copies the pictures its database refers to, never a file an interrupted upload left behind', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const live = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(live, hash('a')); live.close();
  put(path.join(data, 'receipts'), hash('a'), 'jpg', 'kept');
  put(path.join(data, 'receipts'), hash('b'), 'jpg', 'orphan');
  const out = run(dir, 'db-backup.sh');
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.deepEqual(listReceiptFiles(path.join(dir, 'backups/receipts')), [path.join('aa', `${hash('a')}.jpg`)]);
});

/** Start the real server on a scratch database and stop it when `done()` holds (or after a minute); returns its output. */
async function runServer(database, done) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(repo, 'packages/server'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATABASE_PATH: database, PORT: '0', JWT_SECRET: 'x'.repeat(48), NODE_ENV: 'test' },
  });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  try {
    for (let i = 0; i < 3000 && !done() && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 20));
  } finally {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }
  await exited;
  return output;
}

test('an older database restored, Ledger started, then the saved database restored again: the pictures only the newer one had come back, also those a stopped deletion had set aside', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const receipts = path.join(data, 'receipts');
  // The real start-up creates the real tables; then rows are added to them the way an upload would.
  const database = path.join(data, 'ledger.db');
  await runServer(database, () => { try { const d = new Database(database, { readonly: true }); try { return d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'receipt_files'").get() !== undefined; } finally { d.close(); } } catch { return false; } });
  const live = new Database(database);
  live.pragma('journal_mode = WAL'); live.pragma('wal_autocheckpoint = 0');
  live.exec('CREATE TABLE t (v TEXT)'); live.prepare('INSERT INTO t VALUES (?)').run('older');
  const addReceipt = (sha, preview) => {
    const id = live.prepare('INSERT INTO receipts DEFAULT VALUES').run().lastInsertRowid;
    live.prepare("INSERT INTO receipt_files (receipt_id, sha256, kind, bytes, has_preview) VALUES (?, ?, 'jpeg', 1, ?)").run(id, sha, preview);
  };
  addReceipt(hash('a'), 0); put(receipts, hash('a'), 'jpg', 'older picture');
  assert.equal(run(dir, 'db-backup.sh').status, 0);
  const older = backupFile(dir);
  live.prepare('INSERT INTO t VALUES (?)').run('newer');
  addReceipt(hash('b'), 1); // added after the backup, so no backup has these pictures
  put(receipts, hash('b'), 'jpg', 'newer original'); put(receipts, hash('b'), 'preview.jpg', 'newer preview');
  addReceipt(hash('c'), 1); // its deletion stopped after setting the files aside and before committing
  put(receipts, hash('c'), 'jpg', 'staged original'); put(receipts, hash('c'), 'preview.jpg', 'staged preview');
  for (const ext of ['jpg', 'preview.jpg']) fs.renameSync(path.join(receipts, 'cc', `${hash('c')}.${ext}`), path.join(receipts, 'cc', `${hash('c')}.${ext}.4242.removing.partial`));
  live.close();

  const restored = run(dir, 'db-restore.sh', [`backups/${older}`], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.ok(fs.existsSync(path.join(dir, 'backups/receipts/bb', `${hash('b')}.preview.jpg`)), 'the saved database keeps its pictures');

  // The real start-up finishes the deletion the older database knows nothing of, and only lists pictures no receipt refers to.
  const output = await runServer(path.join(data, 'ledger.db'), () => !fs.readdirSync(path.join(receipts, 'cc')).some(n => n.endsWith('.removing.partial')));
  assert.deepEqual(fs.readdirSync(path.join(receipts, 'cc')), [], output);
  assert.equal(fs.existsSync(path.join(receipts, 'bb', `${hash('b')}.jpg`)), true, 'a picture no receipt refers to is kept, not deleted');
  assert.match(output, /not referenced by any receipt and were left in place/);
  assert.equal(fs.existsSync(path.join(receipts, 'aa', `${hash('a')}.jpg`)), true);

  const saved = fs.readdirSync(path.join(dir, 'backups')).find(n => n.startsWith('ledger-pre-restore-'));
  const back = run(dir, 'db-restore.sh', [`backups/${saved}`], 'y\n');
  assert.equal(back.status, 0, back.stderr + back.stdout);
  assert.equal(fs.readFileSync(path.join(receipts, 'bb', `${hash('b')}.jpg`), 'utf8'), 'newer original');
  assert.equal(fs.readFileSync(path.join(receipts, 'bb', `${hash('b')}.preview.jpg`), 'utf8'), 'newer preview');
  assert.equal(fs.readFileSync(path.join(receipts, 'cc', `${hash('c')}.jpg`), 'utf8'), 'staged original');
  assert.equal(fs.readFileSync(path.join(receipts, 'cc', `${hash('c')}.preview.jpg`), 'utf8'), 'staged preview');
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['older', 'newer']);
});

/** A real Ledger start-up as far as it takes the database name (its own guard module), left holding it; stopped with `stopHolder`. A holder that does not report in is killed here, never handed back half-started. */
async function startHolder(database) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./src/services/restoreGuard.ts'); console.log('held'); setTimeout(() => process.exit(0), 120000);"], {
    cwd: path.join(repo, 'packages/server'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DATABASE_PATH: database },
  });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.exited = new Promise(resolve => child.on('exit', resolve));
  try {
    for (let i = 0; i < 1500 && !/held/.test(output) && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 20));
    assert.match(output, /held/, output);
  } catch (error) { await stopHolder(child); throw error; }
  return child;
}
const stopHolder = async child => { child.kill('SIGKILL'); await child.exited; };

test('a Ledger that is alive keeps a restore and another start out however long it has held the name, and a killed one holds nothing', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const holder = await startHolder(database);
  try {
    // Neither the owner's age nor its process number says anything: only whether it still runs.
    const old = new Date(Date.now() - 3 * 3600_000); fs.utimesSync(`${database}.owner-lock`, old, old);
    process.kill(holder.pid, 'SIGSTOP'); // paused, as a start stuck before it opens SQLite
    const refused = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr + refused.stdout, /running or starting/);
    assert.deepEqual(values(database), ['current']);
    const start = startServer(database);
    assert.equal(start.status, 1, start.stderr);
    assert.match(start.stderr, /running or starting/);
    assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'a refused restore leaves no marker');
  } finally { await stopHolder(holder); }
  // Killed without a chance to clean up: the next restore and the next start need nothing cleared by hand.
  const restored = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.deepEqual(values(database), ['restored']);
  const second = await startHolder(database);
  await stopHolder(second);
  const again = await startHolder(database); // a restarted container: a new process taking the name its predecessor held
  await stopHolder(again);
});

test('a start or a second restore that arrives while a restore is between the swap and its cleanup does not touch the name', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const swapped = path.join(dir, 'swapped.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE_SWAPPED: swapped }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  for (let i = 0; i < 500 && !fs.existsSync(swapped); i++) await new Promise(r => setTimeout(r, 20));
  try {
    assert.equal(fs.existsSync(swapped), true, output);
    assert.deepEqual(values(database), ['restored']); // the swap is done; the old files are still set aside
    assert.ok(fs.readdirSync(data).some(n => n.endsWith('.previous')));
    const late = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
    assert.notEqual(late.status, 0);
    assert.match(late.stderr + late.stdout, /another restore is running/);
    const start = startServer(database);
    assert.equal(start.status, 1, start.stderr);
    assert.match(start.stderr, /running or starting/);
    assert.equal(fs.existsSync(`${database}.restore-lock`), true, 'the marker stays until the restore has finished');
  } finally { fs.writeFileSync(`${swapped}.go`, ''); }
  assert.equal(await exited, 0, output);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false);
  assert.equal(fs.readdirSync(data).some(n => n.endsWith('.previous')), false);
  const up = await startHolder(database);
  await stopHolder(up);
});

test('a restore that cannot put the old database back keeps its lock, so Ledger does not start on a half-swapped database', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const child = spawnSync('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'after-aside-stuck' } });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr + child.stdout, /could not be put back by name/);
  assert.equal(fs.existsSync(path.join(data, 'ledger.db.restore-lock')), true);
  const start = startServer(path.join(data, 'ledger.db'));
  assert.equal(start.status, 1, start.stderr);
  assert.match(start.stderr, /earlier restore did not finish/);
});

test('a picture that is empty in the data folder is not certified as backed up, in the copy helper both backups use', () => {
  const dir = scratch();
  const original = path.join(dir, 'original'); const copy = path.join(dir, 'copy');
  put(original, hash('a'), 'jpg', ''); put(original, hash('a'), 'preview.jpg', 'preview');
  const db = new Database(':memory:');
  withPictureRow(db, hash('a'), 'jpeg', 1);
  const seen = new Set();
  copyReceiptFiles(original, copy, { only: new Set(referencedPictures(db)), seen });
  const { incomplete } = pictureShortfall(db, original, copy, { missing: new Set(), seen });
  assert.deepEqual(incomplete, [path.join('aa', `${hash('a')}.jpg`)]);
  db.close();
});

test('the command-line backup is refused when a referenced picture or its preview is empty', () => {
  for (const emptyName of ['jpg', 'preview.jpg']) {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const live = liveDb(path.join(data, 'ledger.db'), ['one']);
    withPictureRow(live, hash('a'), 'jpeg', 1); live.close();
    put(path.join(data, 'receipts'), hash('a'), 'jpg', emptyName === 'jpg' ? '' : 'original');
    put(path.join(data, 'receipts'), hash('a'), 'preview.jpg', emptyName === 'jpg' ? 'preview' : '');
    const out = run(dir, 'db-backup.sh');
    assert.notEqual(out.status, 0, out.stdout);
    assert.equal(backupFileOrNone(dir), undefined);
  }
});

for (const variant of ['jpg', 'preview.jpg']) {
  test(`a set-aside ${variant === 'jpg' ? 'original' : 'preview'} that cannot be saved whole first stops the restore with the current database in place, and a retry succeeds once the saved copy is clean`, () => {
    for (const fault of ['other bytes', 'empty', 'linked folder']) {
      const dir = scratch(); scripts(dir);
      const data = path.join(dir, 'packages/server/data');
      const receipts = path.join(data, 'receipts');
      const current = liveDb(path.join(data, 'ledger.db'), ['current']);
      withPictureRow(current, hash('a'), 'jpeg', 1); current.close();
      put(receipts, hash('a'), 'jpg', 'original bytes'); put(receipts, hash('a'), 'preview.jpg', 'preview bytes');
      const name = `${hash('a')}.${variant}`;
      fs.renameSync(path.join(receipts, 'aa', name), path.join(receipts, 'aa', `${name}.4242.removing.partial`)); // its deletion stopped before committing
      fs.mkdirSync(path.join(dir, 'backups')); fs.mkdirSync(path.join(dir, 'from')); // the backup being restored has no pictures beside it
      const good = liveDb(path.join(dir, 'from/ledger-1.db'), ['restored']); good.close();
      const mirror = path.join(dir, 'backups/receipts');
      if (fault === 'linked folder') {
        fs.mkdirSync(path.join(dir, 'elsewhere')); fs.mkdirSync(mirror); fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(mirror, 'aa'));
      } else {
        put(mirror, hash('a'), variant, fault === 'empty' ? '' : 'something else entirely');
      }
      const first = run(dir, 'db-restore.sh', ['from/ledger-1.db'], 'y\n');
      assert.notEqual(first.status, 0, `${fault}: ${first.stdout}`);
      assert.deepEqual(values(path.join(data, 'ledger.db')), ['current'], fault);
      assert.equal(fs.existsSync(path.join(receipts, 'aa', `${name}.4242.removing.partial`)), true, `${fault}: the only bytes are still there`);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')), [], `${fault}: no saved database that its pictures cannot match`);
      assert.equal(fs.existsSync(`${path.join(data, 'ledger.db')}.restore-lock`), false, fault);
      // The copy is repaired by hand; the same restore then goes through.
      if (fault === 'linked folder') fs.rmSync(path.join(mirror, 'aa')); else fs.rmSync(path.join(mirror, 'aa', name));
      const second = run(dir, 'db-restore.sh', ['from/ledger-1.db'], 'y\n');
      assert.equal(second.status, 0, `${fault}: ${second.stderr}${second.stdout}`);
      assert.equal(fs.readFileSync(path.join(mirror, 'aa', name), 'utf8'), variant === 'jpg' ? 'original bytes' : 'preview bytes');
      assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')).length, 1, fault);
      assert.deepEqual(values(path.join(data, 'ledger.db')), ['restored'], fault);
    }
  });
}

test('a set-aside picture that is empty cannot be saved, so the restore stops before the database is replaced', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const receipts = path.join(data, 'receipts');
  const current = liveDb(path.join(data, 'ledger.db'), ['current']);
  withPictureRow(current, hash('a'), 'jpeg', 0); current.close();
  put(receipts, hash('a'), 'jpg.4242.removing.partial', '');
  fs.mkdirSync(path.join(dir, 'from'));
  const good = liveDb(path.join(dir, 'from/ledger-1.db'), ['restored']); good.close();
  const out = run(dir, 'db-restore.sh', ['from/ledger-1.db'], 'y\n');
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr + out.stdout, /could not all be saved first/);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['current']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')), []);
});

test('a failed backup over an empty picture leaves nothing wrong in the backup folder, and a retry succeeds once the picture is repaired', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const live = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(live, hash('a'), 'jpeg', 1); live.close();
  put(path.join(data, 'receipts'), hash('a'), 'jpg', '');
  put(path.join(data, 'receipts'), hash('a'), 'preview.jpg', 'preview');
  const first = run(dir, 'db-backup.sh');
  assert.notEqual(first.status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'backups/receipts/aa', `${hash('a')}.jpg`)), false, 'an empty picture is not copied');
  put(path.join(data, 'receipts'), hash('a'), 'jpg', 'repaired original');
  const second = run(dir, 'db-backup.sh');
  assert.equal(second.status, 0, second.stderr + second.stdout);
  assert.equal(fs.readFileSync(path.join(dir, 'backups/receipts/aa', `${hash('a')}.jpg`), 'utf8'), 'repaired original');
});

test('stopping the real server with a reading child active ends the child with it, through the entry point itself', async () => {
  const dir = scratch(); const data = path.join(dir, 'data'); fs.mkdirSync(data);
  const database = path.join(data, 'ledger.db');
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const serverRequire = createRequire(path.join(repo, 'packages/server/package.json'));
  const jwt = serverRequire('jsonwebtoken'); const sharp = serverRequire('sharp');
  const secret = 'x'.repeat(48);
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(repo, 'packages/server'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATABASE_PATH: database, PORT: String(port), JWT_SECRET: secret, NODE_ENV: 'test' },
  });
  let output = '';
  server.stdout.on('data', c => { output += c; }); server.stderr.on('data', c => { output += c; });
  const exited = new Promise(resolve => server.on('exit', (code, signal) => resolve({ code, signal })));
  // Listing can fail (no pgrep): that must never stop the cleanup below from ending the server.
  const kids = () => { try { return (spawnSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' }).stdout ?? '').split('\n').filter(Boolean).map(Number); } catch { return []; } };
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let spawned = [];
  try {
    for (let i = 0; i < 1500 && !/running|listening|Server/i.test(output) && server.exitCode === null; i++) await new Promise(r => setTimeout(r, 20));
    const db = new Database(database);
    const id = Number(db.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('t','x','t','owner')").run().lastInsertRowid);
    db.close();
    const token = jwt.sign({ userId: id, username: 't', displayName: 't', role: 'owner' }, secret, { expiresIn: '1h' });
    // A large noisy picture keeps the reading child busy for a long time.
    const picture = await sharp({ create: { width: 5000, height: 5000, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 50 } } }).jpeg({ quality: 60 }).toBuffer();
    const form = new FormData(); form.append('files', new Blob([new Uint8Array(picture)]), 'busy.jpg');
    const res = await fetch(`http://127.0.0.1:${port}/api/receipts`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    assert.equal(res.status, 201, output);
    for (let i = 0; i < 1500 && !kids().length; i++) await new Promise(r => setTimeout(r, 20));
    spawned = kids();
    assert.ok(spawned.length > 0, `no reading child started: ${output}`);
    server.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 0, output);
    // The server's own exit stopped the child; the child's own watchdog would only notice a second later.
    for (let i = 0; i < 15 && spawned.some(alive); i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(spawned.filter(alive), []);
  } finally {
    const stragglers = [...spawned, ...kids()]; // listed while the server still exists, then the server goes unconditionally
    server.kill('SIGKILL');
    for (const pid of [...stragglers, ...kids()]) if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('a failed retry keeps the marker an earlier unfinished restore left, until a restore has completed', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  fs.writeFileSync(`${database}.restore-lock`, '999999'); // an earlier restore died before replacing anything
  const failed = spawnSync('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'after-aside' } });
  assert.notEqual(failed.status, 0);
  assert.equal(fs.existsSync(`${database}.restore-lock`), true, 'nothing resolved the earlier restore, so its marker stays');
  const start = startServer(database);
  assert.equal(start.status, 1, start.stderr);
  assert.match(start.stderr, /earlier restore did not finish/);
  const retry = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(retry.status, 0, retry.stderr + retry.stdout);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'a completed restore removes it');
  assert.deepEqual(values(database), ['restored']);
});

test('a picture row that is not a fingerprint and a known kind is refused before anything is copied', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const live = liveDb(path.join(data, 'ledger.db'), ['one']);
  withPictureRow(live, `../../../../${'f'.repeat(50)}`, 'jpeg', 0);
  live.close();
  put(path.join(data, 'receipts'), hash('a'), 'jpg', 'fine');
  const out = run(dir, 'db-backup.sh');
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr + out.stdout, /malformed fingerprint or kind/);
  assert.equal(backupFileOrNone(dir), undefined);
  for (const kind of ['exe', '../x']) {
    const bad = new Database(path.join(data, 'ledger.db'));
    bad.prepare('DELETE FROM receipt_files').run();
    bad.prepare('INSERT INTO receipt_files (sha256, kind, has_preview) VALUES (?, ?, 0)').run(hash('b'), kind);
    bad.close();
    assert.notEqual(run(dir, 'db-backup.sh').status, 0, kind);
  }
  assert.equal(fs.existsSync(path.join(dir, 'backups/receipts')), false, 'nothing was copied');
});

for (const variant of ['jpg', 'preview.jpg']) {
  test(`an incoming ${variant === 'jpg' ? 'original' : 'preview'} under the name of a staged one the current database owns is refused, from a shared folder or one of its own`, () => {
    for (const beside of [false, true]) {
      const dir = scratch(); scripts(dir);
      const data = path.join(dir, 'packages/server/data');
      const receipts = path.join(data, 'receipts');
      const database = path.join(data, 'ledger.db');
      const current = liveDb(database, ['current']);
      withPictureRow(current, hash('a'), 'jpeg', 1); current.close();
      put(receipts, hash('a'), 'jpg', 'current original'); put(receipts, hash('a'), 'preview.jpg', 'current preview');
      const name = `${hash('a')}.${variant}`;
      const staged = path.join(receipts, 'aa', `${name}.4242.removing.partial`);
      fs.renameSync(path.join(receipts, 'aa', name), staged); // its deletion stopped before committing
      // The backup restored is in the folder whose "receipts" sibling is also where saved copies go (backups/), or in a folder of its own.
      const from = beside ? path.join(dir, 'from') : path.join(dir, 'backups');
      fs.mkdirSync(from, { recursive: true });
      const good = liveDb(path.join(from, 'ledger-1.db'), ['restored']); good.close();
      put(path.join(from, 'receipts'), hash('a'), variant, 'incoming bytes under the same name');
      const out = run(dir, 'db-restore.sh', [path.relative(dir, path.join(from, 'ledger-1.db'))], 'y\n');
      const mirror = path.join(dir, 'backups/receipts', 'aa', name);
      if (!beside) {
        assert.notEqual(out.status, 0, out.stdout);
        assert.equal(fs.readFileSync(mirror, 'utf8'), 'incoming bytes under the same name');
      } else {
        // From a folder of its own the same conflicting bytes are refused too, before anything is installed or saved.
        assert.notEqual(out.status, 0, out.stdout);
        assert.match(out.stderr + out.stdout, /still owns/);
        assert.equal(fs.existsSync(mirror), false);
      }
      assert.deepEqual(values(database), ['current']);
      assert.equal(fs.readFileSync(staged, 'utf8'), variant === 'jpg' ? 'current original' : 'current preview', 'the only bytes are untouched');
      assert.equal(fs.existsSync(path.join(receipts, 'aa', name)), false, 'the incoming file was not installed');
      assert.deepEqual(fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')) : [], []);
      assert.equal(fs.existsSync(`${database}.restore-lock`), false);
    }
  });

  test(`the command-line backup saves a staged ${variant === 'jpg' ? 'original' : 'preview'} still owned by a receipt`, () => {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const receipts = path.join(data, 'receipts');
    const live = liveDb(path.join(data, 'ledger.db'), ['one']);
    withPictureRow(live, hash('a'), 'jpeg', 1); live.close();
    put(receipts, hash('a'), 'jpg', 'original bytes'); put(receipts, hash('a'), 'preview.jpg', 'preview bytes');
    const name = `${hash('a')}.${variant}`;
    fs.renameSync(path.join(receipts, 'aa', name), path.join(receipts, 'aa', `${name}.4242.removing.partial`));
    const out = run(dir, 'db-backup.sh');
    assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.equal(fs.readFileSync(path.join(dir, 'backups/receipts/aa', name), 'utf8'), variant === 'jpg' ? 'original bytes' : 'preview bytes');
    assert.deepEqual(values(path.join(dir, 'backups', backupFile(dir))), ['one']);
  });
}

for (const variant of ['jpg', 'preview.jpg']) {
  test(`a backup in a folder of its own whose ${variant === 'jpg' ? 'original' : 'preview'} has other bytes than the staged one the current database owns is refused, and startup then puts the current bytes back`, async () => {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const receipts = path.join(data, 'receipts');
    const database = path.join(data, 'ledger.db');
    await runServer(database, () => { try { const d = new Database(database, { readonly: true }); try { return d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'receipt_files'").get() !== undefined; } finally { d.close(); } } catch { return false; } });
    const live = new Database(database);
    live.pragma('journal_mode = WAL'); live.pragma('wal_autocheckpoint = 0');
    live.exec('CREATE TABLE t (v TEXT)'); live.prepare('INSERT INTO t VALUES (?)').run('current');
    const id = live.prepare('INSERT INTO receipts DEFAULT VALUES').run().lastInsertRowid;
    live.prepare("INSERT INTO receipt_files (receipt_id, sha256, kind, bytes, has_preview) VALUES (?, ?, 'jpeg', 1, 1)").run(id, hash('a'));
    live.close();
    put(receipts, hash('a'), 'jpg', 'current original'); put(receipts, hash('a'), 'preview.jpg', 'current preview');
    const name = `${hash('a')}.${variant}`;
    const canonical = path.join(receipts, 'aa', name);
    const staged = `${canonical}.4242.removing.partial`;
    const currentBytes = variant === 'jpg' ? 'current original' : 'current preview';
    fs.renameSync(canonical, staged);
    fs.mkdirSync(path.join(dir, 'backups')); fs.mkdirSync(path.join(dir, 'from'));
    const good = liveDb(path.join(dir, 'from/ledger-1.db'), ['restored']); good.close();
    put(path.join(dir, 'from/receipts'), hash('a'), variant, 'incoming bytes under the same name');
    const refused = run(dir, 'db-restore.sh', ['from/ledger-1.db'], 'y\n');
    assert.notEqual(refused.status, 0, refused.stdout);
    assert.match(refused.stderr + refused.stdout, /still owns/);
    assert.equal(fs.existsSync(canonical), false, 'the incoming file was not installed');
    assert.equal(fs.readFileSync(staged, 'utf8'), currentBytes);
    assert.deepEqual(values(database), ['current']);
    assert.equal(fs.existsSync(`${database}.restore-lock`), false);
    // Startup finishes what the stopped deletion began: the current receipt's own bytes come back.
    await runServer(database, () => fs.existsSync(canonical));
    assert.equal(fs.readFileSync(canonical, 'utf8'), currentBytes);

    // The same bytes under the name are no conflict: the restore goes through and can be reversed.
    fs.renameSync(canonical, staged);
    fs.rmSync(path.join(dir, 'from/receipts'), { recursive: true });
    put(path.join(dir, 'from/receipts'), hash('a'), variant, currentBytes);
    const ok = run(dir, 'db-restore.sh', ['from/ledger-1.db'], 'y\n');
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.equal(fs.readFileSync(canonical, 'utf8'), currentBytes);
    const saved = fs.readdirSync(path.join(dir, 'backups')).find(n => n.startsWith('ledger-pre-restore-'));
    const back = run(dir, 'db-restore.sh', [`backups/${saved}`], 'y\n');
    assert.equal(back.status, 0, back.stderr + back.stdout);
    assert.deepEqual(values(database), ['current']);
    assert.equal(fs.readFileSync(canonical, 'utf8'), currentBytes);
  });
}

/** A database whose last restore died after setting its write-ahead log aside: the rows exist only in that log, which is copied from a live database. */
function unfinishedRestore(dir, { picture = false } = {}) {
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const origin = path.join(dir, 'origin'); fs.mkdirSync(origin);
  const live = liveDb(path.join(origin, 'ledger.db'), ['before the log']);
  if (picture) withPictureRow(live, hash('c'));
  live.pragma('wal_checkpoint(TRUNCATE)');
  live.prepare('INSERT INTO t VALUES (?)').run('only in the log');
  fs.copyFileSync(path.join(origin, 'ledger.db'), database);
  fs.copyFileSync(path.join(origin, 'ledger.db-wal'), `${database}-wal.20260101-1.previous`);
  live.close();
  assert.deepEqual(values(database), ['before the log'], 'the main file alone lacks the row');
  const together = path.join(dir, 'together'); fs.mkdirSync(together);
  fs.copyFileSync(database, path.join(together, 'ledger.db'));
  fs.copyFileSync(`${database}-wal.20260101-1.previous`, path.join(together, 'ledger.db-wal'));
  assert.deepEqual(values(path.join(together, 'ledger.db')), ['before the log', 'only in the log'], 'the kept log holds the row');
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  return { database, data, kept: `${database}-wal.20260101-1.previous` };
}
const bytesOf = (...files) => files.map(f => fs.readFileSync(f).toString('hex'));

test('a database that is unfinished-restore marked, with rows only in its kept log, is not backed up, restored over or used as a restore source, and its recovery files keep their bytes', () => {
  const dir = scratch(); scripts(dir);
  const { database, data, kept } = unfinishedRestore(dir, { picture: true });
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  put(path.join(data, 'receipts'), hash('c'), 'jpg', 'a picture a receipt owns');
  const before = bytesOf(database, kept, `${database}.restore-lock`);
  const names = fs.readdirSync(data).filter(n => !n.endsWith('.owner-lock')).sort();
  const backup = run(dir, 'db-backup.sh');
  assert.notEqual(backup.status, 0, backup.stdout);
  assert.match(backup.stderr, /did not finish/);
  assert.equal(fs.existsSync(path.join(dir, 'backups/receipts')), false, 'no picture was copied before the refusal');
  const restore = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(restore.status, 0);
  assert.match(restore.stderr, /stopped part-way/);
  assert.match(restore.stderr, /complete matching set/);
  assert.doesNotMatch(restore.stderr, /put it back by name|Put one/i);
  // As a restore source it is refused before SQLite opens it: a main file that is no database still gives the marker's refusal.
  const source = path.join(dir, 'source'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'ledger.db'), 'not a database');
  fs.copyFileSync(kept, path.join(source, 'ledger.db-wal.20260101-1.previous'));
  fs.writeFileSync(path.join(source, 'ledger.db.restore-lock'), '999999');
  const fresh = scratch(); scripts(fresh);
  const live = liveDb(path.join(fresh, 'packages/server/data/ledger.db'), ['fresh']); live.close();
  const inputs = [path.join(source, 'ledger.db'), path.join(source, 'ledger.db-wal.20260101-1.previous'), path.join(source, 'ledger.db.restore-lock')];
  const inputBefore = bytesOf(...inputs);
  const fromIt = run(fresh, 'db-restore.sh', [path.join(source, 'ledger.db')], 'y\n');
  assert.deepEqual(bytesOf(...inputs), inputBefore, 'the marked input and its kept log keep their bytes');
  assert.notEqual(fromIt.status, 0);
  assert.match(fromIt.stderr, /did not finish/);
  assert.deepEqual(values(path.join(fresh, 'packages/server/data/ledger.db')), ['fresh']);
  assert.deepEqual(bytesOf(database, kept, `${database}.restore-lock`), before, 'the recovery files keep their bytes');
  assert.deepEqual(fs.readdirSync(data).filter(n => !n.endsWith('.owner-lock')).sort(), names);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.endsWith('.db') && n !== 'ledger-1.db'), [], 'nothing usable-looking was published');
});

test('a restore that replaces the database while a backup runs is seen before the backup is published', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['only in the log']); // the main file alone holds no rows: they are in its write-ahead log
  const together = path.join(dir, 'together'); fs.mkdirSync(together);
  fs.copyFileSync(database, path.join(together, 'ledger.db'));
  fs.copyFileSync(`${database}-wal`, path.join(together, 'ledger.db-wal'));
  assert.deepEqual(values(path.join(together, 'ledger.db')), ['only in the log'], 'the old log belongs to the old database');
  const elsewhere = scratch();
  const replacement = liveDb(path.join(elsewhere, 'ledger.db'), ['replacement']); replacement.close();
  const marker = path.join(dir, 'pause');
  const kept = `${database}-wal.20260101-1.previous`;
  let after = null; let oldLog = null;
  const result = await pausedRun(dir, 'db-backup.sh', [], marker, 'LEDGER_BACKUP_TOOLS_BACKUP_PAUSE', ['mirrored', 'snapshotted'], stage => {
    if (stage !== 'mirrored') return;
    // The backup has begun but not read the database; a restore replaces the name now and stops before its cleanup finishes.
    for (const side of ['', '-wal', '-shm']) if (fs.existsSync(`${database}${side}`)) fs.renameSync(`${database}${side}`, `${database}${side}.20260101-1.previous`);
    fs.copyFileSync(path.join(elsewhere, 'ledger.db'), database);
    fs.writeFileSync(`${database}.restore-lock`, '999999');
    fs.writeFileSync(`${database}.restore-count`, '1');
    fs.rmSync(`${database}.20260101-1.previous`); // the interrupted cleanup removed the old main file first
    oldLog = fs.readFileSync(kept);
    assert.deepEqual(oldLog, fs.readFileSync(path.join(together, 'ledger.db-wal')), 'the log kept is the old database\'s own');
    after = bytesOf(database, kept, `${database}.restore-lock`);
  });
  assert.notEqual(result.code, 0, result.output());
  assert.match(result.output(), /did not finish/);
  assert.equal(backupFileOrNone(dir), undefined);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.includes('.staged')), []);
  assert.deepEqual(bytesOf(database, kept, `${database}.restore-lock`), after, 'the marker and recovery files are as the restore left them');
  live.close();
});

test('a backup is refused when a whole restore ran while it read the database, with nothing published', async () => {
  const dir = scratch(); scripts(dir);
  const database = path.join(dir, 'packages/server/data/ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const marker = path.join(dir, 'pause');
  let restored = null;
  const result = await pausedRun(dir, 'db-backup.sh', [], marker, 'LEDGER_BACKUP_TOOLS_BACKUP_PAUSE', ['mirrored', 'snapshotted'], stage => {
    if (stage !== 'snapshotted') return;
    restored = run(dir, 'db-restore.sh', ['backups/older.db'], 'y\n'); // began and finished after the snapshot read the database
  });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'the restore finished: no marker is left to see');
  assert.notEqual(result.code, 0, result.output());
  assert.match(result.output(), /ran while it was being read/);
  assert.equal(backupFileOrNone(dir), undefined, 'no partial result is published');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.includes('.staged')), []);
});

test('an interrupted first restore whose only kept file is the empty stand-in is refused with guidance that does not name it as the old database, and nothing is touched', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const restored = liveDb(database, ['restored']); restored.close();
  const stand = new Database(`${database}.20260101-1.previous`); stand.exec('CREATE TABLE restore_placeholder (x)'); stand.close();
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  fs.mkdirSync(path.join(dir, 'backups'));
  const other = liveDb(path.join(dir, 'backups/ledger-1.db'), ['again']); other.close();
  const files = [database, `${database}.20260101-1.previous`, `${database}.restore-lock`];
  const before = bytesOf(...files);
  const out = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /restore_placeholder is just|table named restore_placeholder/);
  assert.match(out.stderr, /move the kept files and the marker into a folder of your own/);
  assert.deepEqual(bytesOf(...files), before);
  assert.deepEqual(values(database), ['restored']);
});

test('a restore source whose marker is removed is accepted again, and one that still carries it is refused before it is opened', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const source = path.join(dir, 'backups/ledger-1.db');
  const good = liveDb(source, ['restored']); good.close();
  fs.writeFileSync(`${source}.restore-lock`, '999999');
  const refused = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /did not finish/);
  assert.deepEqual(values(database), ['current']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')), []);
  fs.rmSync(`${source}.restore-lock`);
  const accepted = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(values(database), ['restored']);
});

test('a staged name startup would not recognize is neither compared, copied nor counted as set aside, and a linked shard is refused before it is listed', () => {
  const dir = scratch();
  const live = path.join(dir, 'live'); const incoming = path.join(dir, 'incoming'); const backup = path.join(dir, 'copy');
  for (const root of [live, incoming]) fs.mkdirSync(path.join(root, 'aa'), { recursive: true });
  const name = path.join('aa', `${hash('a')}.jpg`);
  fs.writeFileSync(path.join(live, 'aa', `${hash('a')}.jpg.notanumber.removing.partial`), 'not a deletion start-up recognizes');
  fs.writeFileSync(path.join(incoming, name), 'incoming');
  assertNoStagedConflict(incoming, live, [name]); // nothing is set aside under this name, so nothing conflicts
  assert.equal(copySetAside(live, backup, [name]), 0);
  const db = new Database(':memory:'); withPictureRow(db, hash('a'));
  assert.deepEqual(missingPictures(db, live), [name]);
  db.close();
  fs.writeFileSync(path.join(live, 'aa', `${hash('a')}.jpg.4242.removing.partial`), 'set aside');
  assert.throws(() => assertNoStagedConflict(incoming, live, [name]), /still owns/);
  fs.rmSync(path.join(live, 'aa'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'elsewhere')); fs.writeFileSync(path.join(dir, 'elsewhere', `${hash('a')}.jpg.4242.removing.partial`), 'outside the store');
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(live, 'aa'));
  assert.throws(() => assertNoStagedConflict(incoming, live, [name]), /ordinary folder/);
  assert.throws(() => copySetAside(live, backup, [name]), /ordinary folder/);
});

test('a restore source that enters an unfinished restore while it is being staged and copied is refused before the swap, the database untouched', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const source = path.join(dir, 'backups/ledger-1.db');
  const good = liveDb(source, ['restored']); good.close();
  const marker = path.join(dir, 'staged.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(fs.existsSync(marker), true, output);
    fs.writeFileSync(`${source}.restore-lock`, '999999');
  } finally { fs.writeFileSync(`${marker}.go`, ''); }
  assert.notEqual(await exited, 0, output);
  assert.match(output, /did not finish/);
  assert.deepEqual(values(database), ['current']);
  assert.equal(fs.existsSync(`${source}.restore-lock`), true, 'the source marker is not touched');
  assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'this restore removed its own marker');
});

/** A restore that stops once everything is staged and copied, before its last source check, so a test can change the source there. */
async function restorePausedBeforeSwap(dir, backupArg, during) {
  const flag = path.join(dir, 'staged.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', backupArg], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE: flag }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    for (let i = 0; i < 500 && !fs.existsSync(flag); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(fs.existsSync(flag), true, output);
    during();
  } finally { fs.writeFileSync(`${flag}.go`, ''); }
  return { code: await exited, output };
}

for (const variant of ['a marker appears', 'a restore of the source began and ended']) {
  test(`${variant} while a restore reads its source: the refusal installs none of the incoming pictures`, async () => {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const database = path.join(data, 'ledger.db');
    const current = liveDb(database, ['current']); current.close();
    const rootExists = variant !== 'a marker appears';
    if (rootExists) put(path.join(data, 'receipts'), hash('a'), 'jpg', 'already here');
    fs.mkdirSync(path.join(dir, 'backups'));
    const source = path.join(dir, 'backups/ledger-1.db');
    const good = liveDb(source, ['restored']); good.close();
    put(path.join(dir, 'backups/receipts'), hash('b'), 'jpg', 'incoming');
    const result = await restorePausedBeforeSwap(dir, 'backups/ledger-1.db', () => {
      fs.writeFileSync(`${source}.restore-lock`, '999999');
      fs.writeFileSync(`${source}.restore-count`, '1');
      if (rootExists) fs.rmSync(`${source}.restore-lock`); // its recovery cleared the marker meanwhile
    });
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, rootExists ? /ran while it was being read/ : /did not finish/);
    assert.deepEqual(values(database), ['current']);
    const live = path.join(data, 'receipts');
    if (rootExists) assert.deepEqual(listReceiptFiles(live), [path.join('aa', `${hash('a')}.jpg`)], 'only what was there before');
    else assert.equal(fs.existsSync(live), false, 'the folder this restore made for them is gone too');
    assert.equal(fs.existsSync(`${database}.restore-lock`), false);
  });
}

test('a settled restore source replaced between its verification and its snapshot, with its matched old log set aside, and then recovered before the last check, is refused with the destination and its pictures intact', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  put(path.join(data, 'receipts'), hash('a'), 'jpg', 'already here');
  const pictureBefore = fs.readFileSync(path.join(data, 'receipts', 'aa', `${hash('a')}.jpg`));
  fs.mkdirSync(path.join(dir, 'backups'));
  const source = path.join(dir, 'backups/ledger-1.db');
  const old = liveDb(source, ['staged from this']);
  old.prepare('INSERT INTO t VALUES (?)').run('only in the old log');
  put(path.join(dir, 'backups/receipts'), hash('b'), 'jpg', 'incoming');
  const replacement = scratch();
  const swapped = liveDb(path.join(replacement, 'ledger.db'), ['replacement']); swapped.close();
  const logBytes = fs.readFileSync(`${source}-wal`);
  const proof = scratch();
  fs.copyFileSync(source, path.join(proof, 'pair.db')); fs.writeFileSync(path.join(proof, 'pair.db-wal'), logBytes);
  const pair = new Database(path.join(proof, 'pair.db'));
  assert.deepEqual(pair.prepare('SELECT v FROM t').all().map(r => r.v), ['staged from this', 'only in the old log'], 'the log holds a row the main file lacks');
  pair.close();
  const verified = path.join(dir, 'verified.flag'); const staged = path.join(dir, 'staged.flag');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE_BEFORE_SNAPSHOT: verified, LEDGER_BACKUP_TOOLS_PAUSE: staged }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  const waitFor = async flag => { for (let i = 0; i < 500 && !fs.existsSync(flag); i++) await new Promise(r => setTimeout(r, 20)); assert.equal(fs.existsSync(flag), true, output); };
  try {
    await waitFor(verified);
    // The source was verified as settled; now a restore of the source runs: old pair set aside, replacement in, marker and count written.
    for (const side of ['', '-wal', '-shm']) if (fs.existsSync(`${source}${side}`)) fs.renameSync(`${source}${side}`, `${source}${side}.20260101-1.previous`);
    fs.copyFileSync(path.join(replacement, 'ledger.db'), source);
    fs.writeFileSync(`${source}.restore-lock`, '999999');
    fs.writeFileSync(`${source}.restore-count`, '1');
    fs.writeFileSync(`${verified}.go`, '');
    await waitFor(staged);
    // The restore staged the replacement, not the old database, and the old log is still kept whole beside it.
    const copy = fs.readdirSync(data).find(n => n.endsWith('.restoring'));
    assert.ok(copy, 'a staged copy exists at the pause');
    assert.deepEqual(values(path.join(data, copy)), ['replacement']);
    assert.equal(fs.readFileSync(`${source}-wal.20260101-1.previous`).equals(logBytes), true, 'the kept log is the old pair\'s, byte for byte');
    // Recovery finishes: everything it kept and the marker go before the restore's last check.
    for (const side of ['', '-wal', '-shm']) fs.rmSync(`${source}${side}.20260101-1.previous`, { force: true });
    fs.rmSync(`${source}.restore-lock`);
  } finally { fs.writeFileSync(`${verified}.go`, ''); fs.writeFileSync(`${staged}.go`, ''); }
  assert.notEqual(await exited, 0, output);
  assert.match(output, /ran while it was being read/);
  assert.deepEqual(values(database), ['current']);
  assert.equal(fs.readFileSync(path.join(data, 'receipts', 'aa', `${hash('a')}.jpg`)).equals(pictureBefore), true);
  assert.deepEqual(listReceiptFiles(path.join(data, 'receipts')), [path.join('aa', `${hash('a')}.jpg`)], 'only the picture that was there before');
  assert.equal(fs.existsSync(`${database}.restore-lock`), false);
  old.close();
});

test('a retry after a first restore that stopped before its swap does not save the empty stand-in as the current database', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const stand = new Database(database); stand.exec('CREATE TABLE restore_placeholder (x)'); stand.close();
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const out = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')), [], 'the stand-in is not offered as a pre-restore copy');
  assert.deepEqual(values(database), ['restored']);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false);
});

test('a retry that stops after its swap keeps the stand-in under its kept name, with no pre-restore copy, and a later restore is refused without naming it as the old database', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const stand = new Database(database); stand.exec('CREATE TABLE restore_placeholder (x)'); stand.close();
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  const flag = path.join(dir, 'swapped.marker');
  const child = spawn('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, env: { ...env, LEDGER_BACKUP_TOOLS_PAUSE_SWAPPED: flag }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end('y\n');
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    for (let i = 0; i < 500 && !fs.existsSync(flag); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(fs.existsSync(flag), true);
  } finally { child.kill('SIGKILL'); }
  await exited;
  const kept = fs.readdirSync(data).filter(n => n.endsWith('.previous'));
  assert.equal(kept.length, 1, kept.join(', '));
  const standKept = new Database(path.join(data, kept[0]), { readonly: true });
  assert.deepEqual(standKept.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name), ['restore_placeholder']);
  standKept.close();
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.startsWith('ledger-pre-restore')), [], 'no copy of the stand-in was saved as the current database');
  assert.equal(fs.existsSync(`${database}.restore-lock`), true);
  const files = [database, path.join(data, kept[0]), `${database}.restore-lock`];
  const before = bytesOf(...files);
  const again = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /table named restore_placeholder/);
  assert.match(again.stderr, /not that stand-in/);
  assert.deepEqual(bytesOf(...files), before);
  assert.deepEqual(values(database), ['restored']);
});

test('an interrupted generation write keeps the previous count, so a backup that read across the failed and the completed restore is refused', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.writeFileSync(`${database}.restore-count`, '1'); // an earlier restore completed
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const marker = path.join(dir, 'pause');
  let failed = null; let retried = null;
  const result = await pausedRun(dir, 'db-backup.sh', [], marker, 'LEDGER_BACKUP_TOOLS_BACKUP_PAUSE', ['mirrored', 'snapshotted'], stage => {
    if (stage !== 'snapshotted') return;
    // A restore claims the name but stops while it writes its count; the retry then completes, all after the backup's read.
    failed = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'count' } });
    assert.equal(fs.readFileSync(`${database}.restore-count`, 'utf8'), '1', 'the previous count is still there, whole');
    assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'a restore that never swapped leaves no unfinished-restore marker');
    assert.deepEqual(values(database), ['one'], 'the database was not touched');
    retried = run(dir, 'db-restore.sh', ['backups/older.db'], 'y\n');
  });
  assert.notEqual(failed.status, 0);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(fs.readFileSync(`${database}.restore-count`, 'utf8'), '2', 'the retry counted past the value the backup started from');
  assert.notEqual(result.code, 0, result.output());
  assert.match(result.output(), /ran while it was being read/);
  assert.equal(backupFileOrNone(dir), undefined, 'no partial snapshot is published');
});

test('a count write that fails during a retry keeps the marker an earlier unfinished restore left', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.writeFileSync(`${database}.restore-lock`, '999999');
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'count' } });
  assert.notEqual(out.status, 0);
  assert.equal(fs.existsSync(`${database}.restore-lock`), true);
  assert.deepEqual(values(database), ['one']);
});

test('a matched old log read through a restore interruption, then recovered before the last check, is refused with nothing published', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['only in the log']);
  const elsewhere = scratch();
  const replacement = liveDb(path.join(elsewhere, 'ledger.db'), ['replacement']); replacement.close();
  const marker = path.join(dir, 'pause');
  const kept = `${database}-wal.20260101-1.previous`;
  let logBytes = null;
  const result = await pausedRun(dir, 'db-backup.sh', [], marker, 'LEDGER_BACKUP_TOOLS_BACKUP_PAUSE', ['mirrored', 'snapshotted'], stage => {
    if (stage === 'mirrored') {
      // The row that exists only in the old log: a copy of the old pair has it, the main file alone does not.
      logBytes = fs.readFileSync(`${database}-wal`);
      const proof = scratch();
      fs.copyFileSync(database, path.join(proof, 'pair.db')); fs.writeFileSync(path.join(proof, 'pair.db-wal'), logBytes);
      fs.copyFileSync(database, path.join(proof, 'alone.db'));
      const pair = new Database(path.join(proof, 'pair.db')); const alone = new Database(path.join(proof, 'alone.db'));
      assert.deepEqual(pair.prepare('SELECT v FROM t').all().map(r => r.v), ['only in the log']);
      assert.throws(() => alone.prepare('SELECT v FROM t').all(), /no such table/);
      pair.close(); alone.close();
      for (const side of ['', '-wal', '-shm']) if (fs.existsSync(`${database}${side}`)) fs.renameSync(`${database}${side}`, `${database}${side}.20260101-1.previous`);
      fs.copyFileSync(path.join(elsewhere, 'ledger.db'), database);
      fs.writeFileSync(`${database}.restore-lock`, '999999');
      fs.writeFileSync(`${database}.restore-count`, '1');
      fs.rmSync(`${database}.20260101-1.previous`);
    } else {
      // The snapshot has read the half-swapped database: the staged copy holds the replacement, not the old log's row, and that log is still in place unchanged.
      const staged = fs.readdirSync(path.join(dir, 'backups')).find(n => n.endsWith('.staged'));
      assert.ok(staged, 'a staged snapshot exists at the pause');
      assert.deepEqual(values(path.join(dir, 'backups', staged)), ['replacement']);
      assert.equal(fs.readFileSync(kept).equals(logBytes), true, 'the kept log is the old pair\'s, byte for byte');
      // Recovery now finishes and clears everything.
      fs.rmSync(kept); fs.rmSync(`${database}.restore-lock`);
    }
  });
  assert.notEqual(result.code, 0, result.output());
  assert.match(result.output(), /ran while it was being read/);
  assert.equal(backupFileOrNone(dir), undefined, 'no partial snapshot is published');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(n => n.includes('.staged')), []);
  live.close();
});

test('a late refusal keeps an empty receipts folder that was already there, removes the one it made, and says when a picture could not be removed', async () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(data, 'receipts', 'bb'), { recursive: true }); // empty, from before
  fs.mkdirSync(path.join(dir, 'backups'));
  const source = path.join(dir, 'backups/ledger-1.db');
  const good = liveDb(source, ['restored']); good.close();
  put(path.join(dir, 'backups/receipts'), hash('b'), 'jpg', 'goes into the existing folder');
  put(path.join(dir, 'backups/receipts'), hash('c'), 'jpg', 'needs a new folder');
  const result = await restorePausedBeforeSwap(dir, 'backups/ledger-1.db', () => {
    fs.writeFileSync(`${source}.restore-lock`, '999999');
  });
  assert.notEqual(result.code, 0, result.output);
  assert.equal(fs.existsSync(path.join(data, 'receipts', 'bb')), true, 'a folder that was there stays');
  assert.deepEqual(fs.readdirSync(path.join(data, 'receipts', 'bb')), []);
  assert.equal(fs.existsSync(path.join(data, 'receipts', 'cc')), false, 'a folder this restore made is removed');
  // A picture that cannot be removed: the refusal is still the one reported, and the leftover is named.
  const again = scratch(); scripts(again);
  const d2 = path.join(again, 'packages/server/data');
  const c2 = liveDb(path.join(d2, 'ledger.db'), ['current']); c2.close();
  fs.mkdirSync(path.join(again, 'backups'));
  const s2 = path.join(again, 'backups/ledger-1.db');
  const g2 = liveDb(s2, ['restored']); g2.close();
  put(path.join(again, 'backups/receipts'), hash('c'), 'jpg', 'will be stuck');
  put(path.join(again, 'backups/receipts'), hash('d'), 'jpg', 'removable, listed after the stuck one');
  const shard = path.join(d2, 'receipts', 'cc');
  const stuck = await restorePausedBeforeSwap(again, 'backups/ledger-1.db', () => {
    fs.writeFileSync(`${s2}.restore-lock`, '999999');
    fs.chmodSync(shard, 0o500);
  });
  fs.chmodSync(shard, 0o700);
  assert.notEqual(stuck.code, 0, stuck.output);
  assert.match(stuck.output, /did not finish/, 'the original refusal is still reported');
  assert.match(stuck.output, /could not all be removed again/);
  assert.match(stuck.output, new RegExp(hash('c')));
  assert.doesNotMatch(stuck.output, new RegExp(hash('d')), 'the second picture was removed, so it is not named');
  assert.equal(fs.existsSync(path.join(d2, 'receipts', 'dd')), false, 'cleanup went on past the picture it could not remove');
  assert.deepEqual(values(path.join(d2, 'ledger.db')), ['current']);
});

for (const kind of ['link', 'fifo']) {
  test(`an incoming picture is not compared with a staged one that is a ${kind}: the restore stops before reading it, and a staged picture the current database does not own is ignored`, () => {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const receipts = path.join(data, 'receipts');
    const database = path.join(data, 'ledger.db');
    const current = liveDb(database, ['current']);
    withPictureRow(current, hash('a'), 'jpeg', 0); current.close();
    fs.mkdirSync(path.join(receipts, 'aa'), { recursive: true });
    const staged = path.join(receipts, 'aa', `${hash('a')}.jpg.4242.removing.partial`);
    const outside = path.join(dir, 'outside-secret'); fs.writeFileSync(outside, 'outside the store');
    if (kind === 'link') fs.symlinkSync(outside, staged);
    else assert.equal(spawnSync('mkfifo', [staged]).status, 0);
    fs.mkdirSync(path.join(dir, 'backups'));
    const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
    put(path.join(dir, 'backups/receipts'), hash('a'), 'jpg', 'incoming');
    const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/ledger-1.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env, timeout: 20000 });
    assert.notEqual(out.status, 0, out.stdout);
    assert.notEqual(out.signal, 'SIGTERM', 'a special file must not stall the restore while it holds the database name');
    assert.match(out.stderr, /ordinary file/);
    assert.deepEqual(values(database), ['current']);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside the store');
  });
}

test('a staged picture no receipt of the current database owns does not stop a restore', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const receipts = path.join(data, 'receipts');
  const database = path.join(data, 'ledger.db');
  const current = liveDb(database, ['current']); current.close();
  fs.mkdirSync(path.join(receipts, 'aa'), { recursive: true });
  fs.writeFileSync(path.join(receipts, 'aa', `${hash('a')}.jpg.4242.removing.partial`), 'a committed deletion left this');
  fs.mkdirSync(path.join(dir, 'backups'));
  const good = liveDb(path.join(dir, 'backups/ledger-1.db'), ['restored']); good.close();
  put(path.join(dir, 'backups/receipts'), hash('a'), 'jpg', 'incoming');
  const out = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.deepEqual(values(database), ['restored']);
});

test('a count that cannot be read stops the restore before any marker is written, and says why', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.mkdirSync(`${database}.restore-count`); // reading it fails with something other than "missing"
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const out = run(dir, 'db-restore.sh', ['backups/older.db'], 'y\n');
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /EISDIR/);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'no marker would stop Ledger starting on an untouched database');
  assert.deepEqual(values(database), ['one']);
});

test('a temporary count file this run did not create is left alone, the marker it wrote is removed, and the refusal names the file', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  // `exec` keeps the shell's process number, so the folder can take the temporary file's name before the restore starts.
  const out = spawnSync('bash', ['-c', `echo kept > "${database}.restore-count.$$.partial" && exec node scripts/live/backup-tools.mjs restore backups/older.db`], { cwd: dir, encoding: 'utf8', env });
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr, /EEXIST/, 'the error that stopped the restore is the one reported');
  const stale = fs.readdirSync(data).filter(n => n.startsWith('ledger.db.restore-count.') && n.endsWith('.partial'));
  assert.equal(stale.length, 1, 'what was already at the temporary name is still there');
  assert.equal(fs.readFileSync(path.join(data, stale[0]), 'utf8'), 'kept\n');
  assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'the marker this run wrote is gone');
  assert.deepEqual(values(database), ['one']);
});

test('a marker this run wrote that cannot be removed again is named beside the original error', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'count-stuck' } });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /Injected failure/);
  assert.match(out.stderr, new RegExp(`could not remove ${database.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.restore-lock`));
  assert.match(out.stderr, /Ledger will not start until that marker is removed/);
  assert.deepEqual(values(database), ['one']);
});

for (const [hook, what] of [['write-marker', 'marker'], ['write-temp', 'temporary count file']]) {
  test(`a ${what} created by this restore is removed when writing to it fails right after it was created`, () => {
    const dir = scratch(); scripts(dir);
    const data = path.join(dir, 'packages/server/data');
    const database = path.join(data, 'ledger.db');
    const live = liveDb(database, ['one']); live.close();
    fs.mkdirSync(path.join(dir, 'backups'));
    const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
    const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: hook } });
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /Injected failure/, 'the error that stopped the restore is the one reported');
    assert.equal(fs.existsSync(`${database}.restore-lock`), false, 'no marker is left to stop Ledger starting');
    assert.deepEqual(fs.readdirSync(data).filter(n => n.endsWith('.partial')), [], 'no temporary count file is left');
    assert.deepEqual(values(database), ['one']);
  });
}

test('a write error stays the one reported when closing the same temporary count file also fails', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); older.close();
  const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env: { ...env, LEDGER_BACKUP_TOOLS_FAIL: 'write-close' } });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /Injected failure/);
  assert.doesNotMatch(out.stderr, /EBADF/);
  assert.equal(fs.existsSync(`${database}.restore-lock`), false);
  assert.deepEqual(fs.readdirSync(data).filter(n => n.endsWith('.partial')), []);
});

test('a picture published but whose temporary name cannot be removed is recorded as made, so a refusal can take it back', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'source');
  const final = path.join(to, 'aa', `${hash('a')}.jpg`);
  const real = fs.rmSync;
  fs.rmSync = (file, ...rest) => { if (String(file).endsWith('.partial')) throw new Error('cannot remove'); return real(file, ...rest); };
  const created = { files: [], dirs: [] };
  try {
    assert.throws(() => copyReceiptFiles(from, to, { created }), /cannot remove[\s\S]*could not be removed/);
  } finally { fs.rmSync = real; }
  assert.deepEqual(created.files, [final], 'the installed picture is known to the caller');
  assert.equal(fs.readFileSync(final, 'utf8'), 'source');
});

test('a refused restore leaves a file already named like the database with .partial alone', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  const database = path.join(data, 'ledger.db');
  const live = liveDb(database, ['one']); live.close();
  put(path.join(data, 'receipts'), hash('c'), 'jpg', 'already here');
  fs.mkdirSync(path.join(dir, 'backups'));
  const older = liveDb(path.join(dir, 'backups/older.db'), ['older']); withPictureRow(older, hash('c')); older.close();
  put(path.join(dir, 'backups/receipts'), hash('c'), 'jpg', 'a different picture');
  fs.writeFileSync(`${database}.partial`, 'not ours');
  const out = spawnSync('bash', ['scripts/db-restore.sh', 'backups/older.db'], { cwd: dir, input: 'y\n', encoding: 'utf8', env });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /differs from the original/, 'the restore was refused inside its work, not before it');
  assert.equal(fs.readFileSync(`${database}.partial`, 'utf8'), 'not ours');
});

test('a file that appears at a picture name after the check and before publication is never replaced', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'source');
  const name = path.join(to, 'aa', `${hash('a')}.jpg`);
  const real = fs.linkSync;
  fs.linkSync = (a, b) => { fs.writeFileSync(b, 'someone else'); return real(a, b); };
  const created = { files: [], dirs: [] };
  try {
    assert.throws(() => copyReceiptFiles(from, to, { created }), /differs from the original/);
  } finally { fs.linkSync = real; }
  assert.equal(fs.readFileSync(name, 'utf8'), 'someone else', 'the file that won the name keeps its bytes');
  assert.deepEqual(created.files, [], 'a file this run did not publish is not recorded as its own');
  assert.deepEqual(fs.readdirSync(path.dirname(name)).filter(n => n.endsWith('.partial')), [], 'the partial copy is removed');
});

test('a file with the same bytes that appears at a picture name before publication counts as already copied', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'source');
  const name = path.join(to, 'aa', `${hash('a')}.jpg`);
  const real = fs.linkSync;
  fs.linkSync = (a, b) => { fs.writeFileSync(b, fs.readFileSync(path.join(from, 'aa', `${hash('a')}.jpg`))); return real(a, b); };
  const created = { files: [], dirs: [] }; const seen = new Set();
  let added;
  try { added = copyReceiptFiles(from, to, { created, seen }); } finally { fs.linkSync = real; }
  assert.equal(added, 0);
  assert.deepEqual(created.files, []);
  assert.deepEqual([...seen], [path.join('aa', `${hash('a')}.jpg`)]);
  assert.equal(fs.readFileSync(name, 'utf8'), 'source');
});

test('a folder is recorded as made only once it exists, with its new parents, and an existing one is not', () => {
  const dir = scratch(); const from = path.join(dir, 'from');
  put(from, hash('a'), 'jpg', 'one');
  const created = { files: [], dirs: [] };
  copyReceiptFiles(from, path.join(dir, 'new', 'receipts'), { created });
  assert.deepEqual(created.dirs, [path.join(dir, 'new'), path.join(dir, 'new', 'receipts'), path.join(dir, 'new', 'receipts', 'aa')]);
  assert.deepEqual(created.files, [path.join(dir, 'new', 'receipts', 'aa', `${hash('a')}.jpg`)]);
  const again = { files: [], dirs: [] };
  put(from, hash('b'), 'jpg', 'two');
  copyReceiptFiles(from, path.join(dir, 'new', 'receipts'), { created: again });
  assert.deepEqual(again.dirs, [path.join(dir, 'new', 'receipts', 'bb')]);
  // A folder that cannot be made is never recorded as one the copy owns.
  fs.writeFileSync(path.join(dir, 'blocker'), 'file');
  const refused = { files: [], dirs: [] };
  assert.throws(() => copyReceiptFiles(from, path.join(dir, 'blocker', 'receipts'), { created: refused }), /ENOTDIR/);
  assert.deepEqual(refused, { files: [], dirs: [] });
});

test('a partial file already at the copy name is refused and left alone, never removed as this copy\'s own', () => {
  const dir = scratch(); const from = path.join(dir, 'from'); const to = path.join(dir, 'to');
  put(from, hash('a'), 'jpg', 'one');
  fs.mkdirSync(path.join(to, 'aa'), { recursive: true });
  const stale = path.join(to, 'aa', `${hash('a')}.jpg.${process.pid}.partial`);
  fs.writeFileSync(stale, 'someone else\'s file');
  const created = { files: [], dirs: [] };
  assert.throws(() => copyReceiptFiles(from, to, { created }), /EEXIST/);
  assert.equal(fs.readFileSync(stale, 'utf8'), 'someone else\'s file');
  assert.deepEqual(created, { files: [], dirs: [] });
});
