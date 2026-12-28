// Intent (receipt-storage): backups and restores copy receipt pictures only as plain files with
// Ledger's own names, whole or not at all, never over an existing file, and refuse links.
// Also runs db-backup.sh and db-restore.sh end to end on a scratch folder, on real SQLite files
// (including changes that exist only in the write-ahead log).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  const restored = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.deepEqual(values(path.join(data, 'ledger.db')), ['in main file', 'only in the log']);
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
    assert.match(second.stderr + second.stdout, /Another restore is running/);
    // The server's start-up guard refuses too while the lock is held by a running restore.
    const guard = spawnSync(process.execPath, ['--experimental-strip-types', '-e', `import(${JSON.stringify(path.join(repo, 'packages/server/src/services/restoreGuard.ts'))})`], { env: { ...process.env, DATABASE_PATH: path.join(data, 'ledger.db') }, encoding: 'utf8' });
    assert.equal(guard.status, 1, guard.stderr);
    assert.match(guard.stderr, /restore is replacing the database/);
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
