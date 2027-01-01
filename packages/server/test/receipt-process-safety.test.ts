import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { CHILD_SOURCE, Sandbox, stopAllSandboxes } from '../src/services/receiptSandbox.js';
import { prepareFile, recoverStagedFiles, stageRemoval, writeReceiptFile, ReceiptFileError } from '../src/services/receiptFiles.js';

// Intent (receipt-storage review): the processes and files receipt handling starts or leaves behind
// are cleaned up when Ledger stops, however it stops; and the heaviest decoding runs one at a time.
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (done: () => boolean, ms: number) => { for (let t = 0; t < ms && !done(); t += 20) await new Promise((r) => setTimeout(r, 20)); };
/**
 * End a fixture server and whatever it started, whatever state the test failed in: the children are
 * listed first (when listing is impossible the pid the child printed, if any, is still ended, and its
 * own bounded loop ends it otherwise), then the server is killed without waiting.
 */
function reap(server: { pid?: number; kill: (signal: NodeJS.Signals) => boolean }, printed: string, lister = 'pgrep'): void {
  let kids: number[] = [];
  try { kids = (spawnSync(lister, ['-P', String(server.pid)], { encoding: 'utf8' }).stdout ?? '').split('\n').filter(Boolean).map(Number); } catch { /* enumeration unavailable */ }
  try { server.kill('SIGKILL'); } catch { /* already gone */ }
  if (/^\d+$/.test(printed.trim())) kids.push(Number(printed.trim()));
  for (const kid of kids) if (alive(kid)) { try { process.kill(kid, 'SIGKILL'); } catch { /* gone meanwhile */ } }
}
const BUSY = "process.on('message', () => { for (;;) { /* never yields */ } });";

describe('reading processes end with the server', () => {
  it('stops a child stuck in work that cannot yield when the server is told to stop', async () => {
    const box = new Sandbox(0, BUSY);
    const stuck = box.call('busy', {}).catch((e: Error) => e.message);
    await until(() => box.pid !== undefined, 2000);
    const pid = box.pid!;
    expect(alive(pid)).toBe(true);
    stopAllSandboxes();
    await until(() => !alive(pid), 3000);
    expect(alive(pid)).toBe(false);
    expect(await stuck).toMatch(/stopped/);
  });

  it('stops a child that cannot yield when the server dies without a chance to clean up', async () => {
    // A parent that starts a child with the real reading-process program, then stuck in a busy loop, and is killed outright.
    const parent = spawn(process.execPath, ['-e', `
      const child = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1] + '\\nfor (;;) {}'], { stdio: 'ignore', env: { ...process.env, RECEIPT_PARENT_PID: String(process.pid) } });
      console.log(child.pid);
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 400);
    `, CHILD_SOURCE], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    parent.stdout.on('data', (c) => { out += c; });
    await new Promise((r) => parent.on('exit', r));
    const pid = Number(out.trim());
    expect(Number.isInteger(pid)).toBe(true);
    try {
      await until(() => !alive(pid), 6000);
      expect(alive(pid)).toBe(false);
    } finally {
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 20_000);
});

describe('a child that starts after its server has already gone', () => {
  it('stops itself at once: the server it was started by is named at launch, not looked up later', async () => {
    const gone = spawn(process.execPath, ['-e', '0']);
    await new Promise((r) => gone.on('exit', r));
    const child = spawn(process.execPath, ['-e', CHILD_SOURCE + '\nfor (;;) {}'], { stdio: 'ignore', env: { ...process.env, RECEIPT_PARENT_PID: String(gone.pid) } });
    try {
      await until(() => !alive(child.pid!), 4000);
      expect(alive(child.pid!)).toBe(false);
    } finally { if (alive(child.pid!)) process.kill(child.pid!, 'SIGKILL'); }
  }, 20_000);

  it('stops its reading children when the process is told to stop, through the handler the server installs', async () => {
    const script = `
      import { Sandbox, stopSandboxesOnSignals } from './src/services/receiptSandbox.ts';
      stopSandboxesOnSignals();
      const box = new Sandbox(0, "process.on('message', () => { const end = Date.now() + 20000; while (Date.now() < end) {} });");
      box.call('busy', {}).catch(() => undefined);
      setTimeout(() => { console.log(box.pid); }, 300);
      setInterval(() => undefined, 1000);
    `;
    const server = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    server.stdout.on('data', (c) => { out += c; });
    const exited = new Promise<number | null>((r) => server.on('exit', (code) => r(code)));
    const pid = () => Number(out.trim());
    try {
      await until(() => /\d+\s*$/.test(out), 15_000);
      expect(alive(pid())).toBe(true);
      server.kill('SIGTERM');
      expect(await exited).toBe(0);
      await until(() => !alive(pid()), 3000);
      expect(alive(pid())).toBe(false);
    } finally {
      // Whatever failed above, neither the server nor its stuck child may outlive the test.
      reap(server, out);
    }
  }, 30_000);
});

describe('cleaning up after a test that failed early', () => {
  // Both fixture processes end themselves after 30 s, so a test that dies before its cleanup leaves nothing running for long.
  const SERVER = "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }); %PRINT%; setTimeout(() => process.exit(0), 30000);";
  const start = (print: boolean) => {
    const server = spawn(process.execPath, ['-e', SERVER.replace('%PRINT%', print ? 'console.log(c.pid)' : '0')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    server.stdout.on('data', (chunk) => { out += chunk; });
    return { server, output: () => out };
  };

  it('still ends the server and the child it printed when processes cannot be listed', async () => {
    const { server, output } = start(true);
    let child = 0;
    try {
      await until(() => /\d+\s*$/.test(output()), 5000);
      child = Number(output().trim());
      expect(alive(server.pid!)).toBe(true);
      expect(alive(child)).toBe(true);
    } finally { reap(server, output(), 'no-such-process-lister'); }
    await until(() => !alive(server.pid!) && !alive(child), 3000);
    expect(alive(server.pid!)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('still ends the server when the child pid was never printed and processes cannot be listed', async () => {
    const { server, output } = start(false);
    try { expect(output()).toBe(''); } finally { reap(server, output(), 'no-such-process-lister'); }
    await until(() => !alive(server.pid!), 3000);
    expect(alive(server.pid!)).toBe(false);
  });
});

describe('files left half-done by a stop', () => {
  const sha = (c: string) => c.repeat(64);
  const prepared = (c: string) => ({ sha256: sha(c), kind: 'jpeg' as const, stored: Buffer.from(`original ${c}`), preview: Buffer.from(`preview ${c}`), width: 1, height: 1 });

  it('puts back a set-aside picture a receipt still refers to, removes one whose deletion committed, half-written files, and finished files no receipt refers to are listed and kept', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-recover-'));
    writeReceiptFile(root, prepared('a')); // its receipt still exists
    writeReceiptFile(root, prepared('b')); // its receipt was deleted
    stageRemoval(root, [{ sha256: sha('a'), kind: 'jpeg' }, { sha256: sha('b'), kind: 'jpeg' }]); // the server stops here, before commit or rollback
    fs.mkdirSync(path.join(root, 'cc'));
    fs.writeFileSync(path.join(root, 'cc', `${sha('c')}.jpg.4242.partial`), 'half');
    expect(fs.existsSync(path.join(root, 'aa', `${sha('a')}.jpg`))).toBe(false);
    writeReceiptFile(root, prepared('d')); // an upload stopped after writing its files, before saving its receipt
    writeReceiptFile(root, prepared('e')); // a saved receipt's files stay

    const result = recoverStagedFiles(root, (s) => s === sha('a') || s === sha('e'));
    expect(result).toEqual({ restored: 2, removed: 3, strays: [path.join('dd', `${sha('d')}.jpg`), path.join('dd', `${sha('d')}.preview.jpg`)].sort() });
    expect(fs.readdirSync(path.join(root, 'dd')).sort()).toEqual([`${sha('d')}.jpg`, `${sha('d')}.preview.jpg`]);
    expect(fs.readdirSync(path.join(root, 'ee')).sort()).toEqual([`${sha('e')}.jpg`, `${sha('e')}.preview.jpg`]);
    expect(fs.readFileSync(path.join(root, 'aa', `${sha('a')}.jpg`), 'utf8')).toBe('original a');
    expect(fs.readFileSync(path.join(root, 'aa', `${sha('a')}.preview.jpg`), 'utf8')).toBe('preview a');
    expect(fs.readdirSync(path.join(root, 'bb'))).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'cc'))).toEqual([]);
  });
});

describe('decoding', () => {
  const jpeg = (seed: number) => sharp({ create: { width: 5000, height: 4000, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: 'gaussian', mean: 128 + seed, sigma: 30 } } }).jpeg({ quality: 70 }).toBuffer();

  it('runs one large decode at a time however many uploads arrive together', async () => {
    const pictures = await Promise.all([1, 2, 3].map(jpeg));
    let widest = 0;
    const timer = setInterval(() => { widest = Math.max(widest, sharp.counters().process); }, 1);
    try {
      const done = await Promise.all(pictures.map((p) => prepareFile(p)));
      expect(done.map((d) => d.kind)).toEqual(['jpeg', 'jpeg', 'jpeg']);
    } finally { clearInterval(timer); }
    expect(widest).toBeLessThanOrEqual(1);
  }, 120_000);

  it('refuses a picture that would decode to more pixels than the limit', async () => {
    const huge = await sharp({ create: { width: 8200, height: 8200, channels: 3, background: '#fff' } }).png({ compressionLevel: 9 }).toBuffer();
    await expect(prepareFile(huge)).rejects.toBeInstanceOf(ReceiptFileError);
  }, 60_000);
});
