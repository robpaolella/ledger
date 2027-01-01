import * as fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { lanUrls } from './network.mjs';
import { assertRestoreFinished, copyReceiptFiles, copySetAside, missingPictures, mirrorReceiptFiles, pictureShortfall, referencedPictures, restoreGeneration } from './receipts.mjs';

process.umask(0o077);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.env.LEDGER_LIVE_DIR || path.join(os.homedir(), 'ledger-live/live'));
const checkout = path.resolve(process.env.LEDGER_LIVE_CHECKOUT || '/git/ledger-worktrees/live-instance');
const backups = path.join(path.dirname(dir), 'backups');
const stateFile = path.join(dir, 'live-process.json');
const database = path.join(dir, 'ledger.db');
const entry = path.join(checkout, 'packages/server/dist/index.js');
const port = Number(process.env.LEDGER_LIVE_PORT || 3001);
const [command, source, ...extra] = process.argv.slice(2);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = message => { throw new Error(message); };
const cleanEnv = { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production' };
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function processInfo(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
  return { identity: `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${stat[19]}`,
    // A zombie main thread can still have exiting threads holding shared sockets.
    exited: ['Z', 'X'].includes(stat[0]) && Number(stat[17]) === 1 };
}
const identity = pid => processInfo(pid).identity;
function alive(state) {
  try {
    const current = processInfo(state.pid);
    return current.identity === state.identity && !current.exited;
  } catch { return false; }
}
function owned(state) {
  try {
    return Number.isInteger(state.pid) && state.pid > 1 && identity(state.pid) === state.identity
      && fs.readFileSync(`/proc/${state.pid}/cmdline`, 'utf8') === `${state.execPath}\0${entry}\0`
      && fs.readlinkSync(`/proc/${state.pid}/cwd`) === dir
      && fs.readFileSync(`/proc/${state.pid}/environ`, 'utf8').split('\0').includes(`DATABASE_PATH=${database}`);
  } catch { return false; }
}
function listens(pid) {
  const sockets = new Set(fs.readdirSync(`/proc/${pid}/fd`).flatMap(fd => {
    try { return [fs.readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return []; }
  }));
  return ['tcp', 'tcp6'].some(table => fs.readFileSync(`/proc/${pid}/net/${table}`, 'utf8').trim().split('\n').slice(1).some(line => {
    const fields = line.trim().split(/\s+/);
    return fields[3] === '0A' && parseInt(fields[1].split(':')[1], 16) === port && sockets.has(`socket:[${fields[9]}]`);
  }));
}
function readState() {
  if (!fs.existsSync(stateFile)) return null;
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { fail('Process record is unreadable; refusing to start or stop.'); }
}
function assertPlain(target, directory = false) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) fail('Expected ordinary files and folders, not links.');
}
function copyPrivate(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { mode: 0o700 });
    for (const name of fs.readdirSync(from)) copyPrivate(path.join(from, name), path.join(to, name));
  } else {
    assertPlain(from);
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, 0o600);
  }
}
function initialize() {
  if (fs.existsSync(dir)) {
    if (source) fail('Working folder already exists; source was not copied.');
    assertPlain(dir, true);
    return;
  }
  if (!source) fail('First start needs an offline source folder: start <source-folder>.');
  const original = path.resolve(source);
  assertPlain(original, true);
  assertPlain(path.join(original, 'ledger.db'));
  try { assertRestoreFinished(path.join(original, 'ledger.db')); } catch (error) { fail(error.message); }
  assertPlain(path.join(original, '.jwt-secret'));
  assertPlain(path.join(original, 'uploads'), true);
  const staging = fs.mkdtempSync(`${dir}.initializing-`);
  try {
    for (const name of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm', '.jwt-secret', 'uploads']) {
      if (fs.existsSync(path.join(original, name))) copyPrivate(path.join(original, name), path.join(staging, name));
    }
    if (fs.existsSync(path.join(original, 'receipts'))) {
      // A picture set aside by a deletion that stopped before it committed comes along under its own name
      // only while the copied database still has its receipt: a committed deletion is not brought back, and a
      // copy that dropped a still-owned picture would lose the only bytes.
      const Database = createRequire(path.join(checkout, 'packages/server/package.json'))('better-sqlite3');
      const db = new Database(path.join(staging, 'ledger.db'), { readonly: true, fileMustExist: true });
      try {
        copyReceiptFiles(path.join(original, 'receipts'), path.join(staging, 'receipts'));
        copySetAside(path.join(original, 'receipts'), path.join(staging, 'receipts'), referencedPictures(db));
      } catch (error) { fail(error.message); }
      finally { db.close(); }
    }
    fs.renameSync(staging, dir);
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
function validateCheckout(refresh = false) {
  const branch = process.env.LEDGER_LIVE_BRANCH ?? 'feature/platform-retheme';
  try {
    if (git('check-ref-format', '--branch', branch) !== branch) throw new Error();
  } catch { fail('LEDGER_LIVE_BRANCH must be a valid branch name.'); }
  const ref = `refs/remotes/origin/${branch}`;
  if (refresh || !fs.existsSync(checkout)) {
    try { git('fetch', 'origin', `+refs/heads/${branch}:${ref}`); }
    catch { fail(`Could not fetch tracked branch "${branch}" from origin; it may be missing or unreachable.`); }
  }
  try { git('rev-parse', '--verify', `${ref}^{commit}`); }
  catch { fail(`Tracked branch "${branch}" is missing from local origin refs.`); }
  if (!fs.existsSync(checkout)) git('worktree', 'add', '--detach', checkout, ref);
  const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  try {
    if (git('-C', checkout, 'rev-parse', '--show-toplevel') !== checkout
      || git('-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common) throw new Error();
  } catch { fail('Live checkout is not a worktree of this repository.'); }
  try { git('merge-base', '--is-ancestor', git('-C', checkout, 'rev-parse', 'HEAD'), ref); }
  catch { fail(`Live checkout HEAD is not on tracked branch "${branch}".`); }
  return git('rev-parse', ref);
}
function prepareBuild() {
  validateCheckout();
  if (fs.existsSync(entry) && fs.existsSync(path.join(checkout, 'packages/client/dist/index.html'))
    && fs.existsSync(path.join(checkout, 'node_modules'))) return;
  for (const args of [['ci'], ['run', 'build']]) {
    execFileSync('npm', args, { cwd: checkout, env: { PATH: process.env.PATH, HOME: os.homedir() }, stdio: 'inherit' });
  }
}
// Receipt files are named by their content and never change, so the backup is a mirror that only
// adds what is missing; a receipt the person later deletes stays in the backup.
function mirrorReceipts(only, seen) {
  const from = path.join(dir, 'receipts');
  if (!fs.existsSync(from)) return 0;
  try { return mirrorReceiptFiles(from, path.join(backups, 'receipts'), only, seen); }
  catch (error) { fail(error.message); }
}
async function backup() {
  assertPlain(database);
  const generation = restoreGeneration(database);
  try { assertRestoreFinished(database); } catch (error) { fail(error.message); }
  fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
  assertPlain(backups, true);
  const target = path.join(backups, `ledger-${new Date().toISOString().replaceAll(':', '-')}-${process.pid}.db`);
  const Database = createRequire(path.join(checkout, 'packages/server/package.json'))('better-sqlite3');
  const db = new Database(database, { readonly: true, fileMustExist: true });
  // Pictures once before the snapshot (one deleted meanwhile is still kept) and once after (new ones).
  // Only pictures a receipt refers to are copied. A picture the snapshot refers to that this backup
  // could not copy and that was not already missing was removed while it ran: no backup is saved then.
  const seen = new Set();
  const missing = new Set(missingPictures(db, path.join(dir, 'receipts')));
  let receipts = mirrorReceipts(new Set(referencedPictures(db)), seen);
  try {
    await db.backup(`${target}.partial`);
    if (process.env.LEDGER_LIVE_TEST_PAUSE) { // tests only: wait here, with the snapshot taken, until `<file>.go` exists
      fs.writeFileSync(process.env.LEDGER_LIVE_TEST_PAUSE, 'snapshotted');
      while (!fs.existsSync(`${process.env.LEDGER_LIVE_TEST_PAUSE}.go`)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    // The snapshot only appears, and older ones are only dropped, once the pictures are safe too.
    const copied = new Database(`${target}.partial`, { readonly: true });
    try {
      receipts += mirrorReceipts(new Set([...referencedPictures(copied), ...referencedPictures(db)]), seen);
      const { incomplete, absent } = pictureShortfall(copied, path.join(dir, 'receipts'), path.join(backups, 'receipts'), { missing, seen });
      if (incomplete.length) fail(`The receipt pictures were not fully backed up (${incomplete.length} missing); no backup was saved.`);
      if (absent.length) console.log(`Note: ${absent.length} receipt picture file(s) were already missing, so they are not in this backup.`);
    } finally { copied.close(); }
    try { assertRestoreFinished(database, generation); } catch (error) { fail(error.message); } // a restore that began during the backup, even one finished since
    fs.renameSync(`${target}.partial`, target);
  } finally {
    db.close();
    // Opening the snapshot read-only above leaves an empty -wal and an -shm beside it; every page is in the snapshot itself.
    for (const side of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${target}.partial${side}`, { force: true });
  }
  const files = fs.readdirSync(backups).filter(name => /^ledger-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-\d+\.db$/.test(name)).sort().reverse();
  for (const name of files.slice(30)) fs.unlinkSync(path.join(backups, name));
  console.log('Pre-start backup saved (newest 30 retained).');
  if (receipts) console.log(`Receipt files backed up (${receipts} new).`);
  return target;
}
async function stop(state) {
  if (!state || !owned(state)) { console.log('Ledger is not running; no process was stopped.'); return; }
  process.kill(state.pid, 'SIGTERM');
  // cwd/cmdline can disappear before Linux closes the listening socket on exit.
  // We already verified ownership before signalling; now wait for that exact identity.
  for (let i = 0; i < 100 && alive(state); i++) await wait(100);
  if (alive(state)) fail('Ledger has not stopped yet; no other process was signalled.');
  fs.rmSync(stateFile, { force: true });
  console.log('Ledger stopped.');
}
async function assertAvailablePort() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('Choose a port between 1 and 65535 with LEDGER_LIVE_PORT.');
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', error => reject(new Error(`Port ${port} is busy or unavailable (${error.code}); Ledger was not started.`)));
    probe.listen(port, () => probe.close(resolve));
  });
}
async function start(state, prepared = false) {
  if (state && owned(state)) { console.log(`Ledger is already running on port ${state.port}.`); return; }
  await assertAvailablePort();
  if (!prepared) {
    prepareBuild();
    initialize();
    await backup(); // No app process (and therefore no migration) before a successful backup.
  }
  assertPlain(path.join(dir, '.jwt-secret'));
  assertPlain(path.join(dir, 'uploads'), true);
  if (fs.existsSync(path.join(dir, 'receipts'))) assertPlain(path.join(dir, 'receipts'), true);
  const tokenPath = path.join(path.dirname(dir), 'logodev-token/token.txt');
  const token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
  const logPath = path.join(dir, 'server.log');
  const log = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  const child = spawn(process.execPath, [entry], {
    cwd: dir, detached: true, stdio: ['ignore', log, log],
    env: { ...cleanEnv, PORT: String(port), DATABASE_PATH: database, LOGODEV_TOKEN: token },
  });
  fs.closeSync(log);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const record = { pid: child.pid, identity: identity(child.pid), execPath: process.execPath, port };
  try {
    const stateFd = fs.openSync(stateFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(stateFd, JSON.stringify(record)); } finally { fs.closeSync(stateFd); }
    for (let i = 0; i < 150; i++) {
      if (!owned(record)) fail('Ledger exited during startup; check the private server log.');
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
        if (response.ok && owned(record) && listens(record.pid)) {
          child.unref();
          console.log(`Ledger started: ${lanUrls(os.networkInterfaces(), port)}`);
          return;
        }
      } catch { /* Wait for migrations and listening. */ }
      await wait(200);
    }
    fail('Ledger did not become healthy; startup was stopped.');
  } catch (error) {
    // This ChildProcess is ours even if a path/metadata check unexpectedly fails.
    child.kill('SIGTERM');
    await stop(record);
    throw error;
  }
}
async function update(state) {
  if (!fs.existsSync(dir) || !fs.existsSync(checkout)) fail('Start Ledger once before updating it.');
  // Refuse local work before fetching, stopping or touching the database.
  if (git('-C', checkout, 'status', '--porcelain')) fail('Live checkout has local changes; update refused.');
  const next = validateCheckout(true);
  const previous = git('-C', checkout, 'rev-parse', 'HEAD');
  if (previous === next) { console.log('Ledger is already up to date; nothing changed.'); return; }
  const wasRunning = state && owned(state);
  if (wasRunning && state.port !== port) fail('Use the running instance port for LEDGER_LIVE_PORT before updating.');
  // A missing/stale record must not let us update files underneath an unknown server.
  if (!wasRunning) await assertAvailablePort();
  await stop(state);
  let saved;
  try { saved = await backup(); }
  catch {
    if (wasRunning) {
      try { await start(null, true); }
      catch (error) { fail(`Backup failed and the previous instance could not restart: ${error.message} Code and data were not changed.`); }
    }
    fail('Backup failed; update refused, code and data were not changed.');
  }
  // Keep every workspace's dependencies and build output, not just the root modules.
  const artifacts = ['node_modules', ...['shared', 'server', 'client'].flatMap(name =>
    [`packages/${name}/node_modules`, `packages/${name}/dist`, `packages/${name}/tsconfig.tsbuildinfo`])];
  let holding;
  const moved = [];
  let installed = false;
  let starting = false;
  let phase = 'preserving the previous build';
  try {
    holding = fs.mkdtempSync(path.join(path.dirname(checkout), '.ledger-update-'));
    for (const name of artifacts) {
      const original = path.join(checkout, name);
      if (!fs.existsSync(original)) continue;
      const target = path.join(holding, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(original, target);
      moved.push(name);
    }
    phase = 'updating the checkout';
    git('-C', checkout, 'merge', '--ff-only', next);
    installed = true;
    for (const args of [['ci'], ['run', 'build']]) {
      phase = args[0] === 'ci' ? 'installing dependencies' : 'building';
      execFileSync('npm', args, { cwd: checkout, env: { PATH: process.env.PATH, HOME: os.homedir() }, stdio: 'inherit' });
    }
    phase = 'starting and checking health';
    starting = true;
    await start(null, true);
    console.log(`Ledger updated: ${previous} -> ${next}.${wasRunning ? '' : ' Previously stopped instance was started.'}`);
  } catch {
    try {
      const failedState = readState();
      if (failedState && owned(failedState)) await stop(failedState);
      git('-C', checkout, 'reset', '--hard', previous);
      for (const name of installed ? artifacts : moved) fs.rmSync(path.join(checkout, name), { recursive: true, force: true });
      for (const name of moved) fs.renameSync(path.join(holding, name), path.join(checkout, name));
      if (starting) {
        // The failed version may have migrated data. Never retain its WAL/SHM.
        const restored = `${database}.restoring`;
        fs.copyFileSync(saved, restored, fs.constants.COPYFILE_EXCL);
        for (const suffix of ['-wal', '-shm']) fs.rmSync(`${database}${suffix}`, { force: true });
        fs.renameSync(restored, database);
      }
      if (wasRunning || starting) await start(null, true);
    } catch {
      const retained = holding && moved.some(name => fs.existsSync(path.join(holding, name)));
      fail(`ROLLBACK FAILED: Ledger needs recovery. Database backup: ${saved}.${retained ? ` Saved build/dependencies: ${holding}.` : ''}`);
    }
    if (holding) fs.rmSync(holding, { recursive: true, force: true });
    fail(`Update failed during ${phase}; rolled back to ${previous}. Ledger ${wasRunning || starting ? 'is running again' : 'remains stopped'}. Database backup: ${saved}.`);
  }
  fs.rmSync(holding, { recursive: true, force: true });
}
try {
  if (!['start', 'stop', 'status', 'update'].includes(command) || extra.length || (source && command !== 'start')) fail('Usage: start [offline-source-folder] | stop | status | update');
  const state = readState();
  if (command === 'start') await start(state);
  else if (command === 'stop') await stop(state);
  else if (command === 'update') await update(state);
  else console.log(state && owned(state) ? `Ledger is running on port ${state.port}.` : 'Ledger is not running.');
} catch (error) {
  // Never include subprocess output, environment values or file contents in failures.
  console.error(error.message?.startsWith('Command failed') ? 'Checkout/build failed; Ledger was not started.' : error.message);
  process.exitCode = 1;
}
