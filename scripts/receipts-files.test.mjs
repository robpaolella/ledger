// Intent (receipt-storage): backups and restores copy receipt pictures only as plain files with
// Ledger's own names, whole or not at all, never over an existing file, and refuse links.
// Also runs db-backup.sh and db-restore.sh end to end on a scratch folder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyReceiptFiles, listReceiptFiles } from './live/receipts.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  for (const f of ['db-backup.sh', 'db-restore.sh', 'live/receipts.mjs']) fs.copyFileSync(path.join(repo, 'scripts', f), path.join(workdir, 'scripts', f));
  fs.mkdirSync(path.join(workdir, 'packages/server/data'), { recursive: true });
}
const run = (workdir, script, args = [], input = '') => spawnSync('bash', [`scripts/${script}`, ...args], { cwd: workdir, input, encoding: 'utf8' });

test('backup then restore brings the database and pictures back, and says what it did', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.writeFileSync(path.join(data, 'ledger.db'), 'database-v1');
  put(path.join(data, 'receipts'), hash('d'), 'jpg', 'picture');
  const backup = run(dir, 'db-backup.sh');
  assert.equal(backup.status, 0, backup.stderr + backup.stdout);
  assert.match(backup.stdout, /Receipt files backed up .*\(1 new\)/);
  const file = fs.readdirSync(path.join(dir, 'backups')).find(n => n.endsWith('.db'));
  fs.rmSync(path.join(data, 'receipts'), { recursive: true });
  fs.writeFileSync(path.join(data, 'ledger.db'), 'database-changed');
  const restored = run(dir, 'db-restore.sh', [`backups/${file}`], 'y\n');
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.match(restored.stdout, /Database restored/);
  assert.match(restored.stdout, /Receipt files restored .*\(1 new\)/);
  assert.equal(fs.readFileSync(path.join(data, 'ledger.db'), 'utf8'), 'database-v1');
  assert.equal(fs.readFileSync(path.join(data, 'receipts', 'dd', `${hash('d')}.jpg`), 'utf8'), 'picture');
});

test('restore changes nothing when the saved pictures are unsafe, and says when only the database came back', () => {
  const dir = scratch(); scripts(dir);
  const data = path.join(dir, 'packages/server/data');
  fs.writeFileSync(path.join(data, 'ledger.db'), 'current');
  fs.mkdirSync(path.join(dir, 'backups/receipts/aa'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'backups/receipts/aa', `${hash('a')}.jpg`));
  fs.writeFileSync(path.join(dir, 'backups/ledger-1.db'), 'backed-up');
  const refused = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(data, 'ledger.db'), 'utf8'), 'current');

  fs.rmSync(path.join(dir, 'backups/receipts'), { recursive: true });
  const dbOnly = run(dir, 'db-restore.sh', ['backups/ledger-1.db'], 'y\n');
  assert.equal(dbOnly.status, 0, dbOnly.stderr + dbOnly.stdout);
  assert.match(dbOnly.stdout, /Only the database was restored/);
});
