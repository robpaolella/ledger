import { spawn } from 'node:child_process';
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
      const child = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1] + '\\nfor (;;) {}'], { stdio: 'ignore' });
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

describe('files left half-done by a stop', () => {
  const sha = (c: string) => c.repeat(64);
  const prepared = (c: string) => ({ sha256: sha(c), kind: 'jpeg' as const, stored: Buffer.from(`original ${c}`), preview: Buffer.from(`preview ${c}`), width: 1, height: 1 });

  it('puts back a set-aside picture a receipt still refers to, removes one whose deletion committed, and removes half-written files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-recover-'));
    writeReceiptFile(root, prepared('a')); // its receipt still exists
    writeReceiptFile(root, prepared('b')); // its receipt was deleted
    stageRemoval(root, [{ sha256: sha('a'), kind: 'jpeg' }, { sha256: sha('b'), kind: 'jpeg' }]); // the server stops here, before commit or rollback
    fs.mkdirSync(path.join(root, 'cc'));
    fs.writeFileSync(path.join(root, 'cc', `${sha('c')}.jpg.4242.partial`), 'half');
    expect(fs.existsSync(path.join(root, 'aa', `${sha('a')}.jpg`))).toBe(false);

    const result = recoverStagedFiles(root, (s) => s === sha('a'));
    expect(result).toEqual({ restored: 2, removed: 3 });
    expect(fs.readFileSync(path.join(root, 'aa', `${sha('a')}.jpg`), 'utf8')).toBe('original a');
    expect(fs.readFileSync(path.join(root, 'aa', `${sha('a')}.preview.jpg`), 'utf8')).toBe('preview a');
    expect(fs.readdirSync(path.join(root, 'bb'))).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'cc'))).toEqual([]);
  });
});

describe('decoding', () => {
  const jpeg = (seed: number) => sharp({ create: { width: 5000, height: 4000, channels: 3, noise: { type: 'gaussian', mean: 128 + seed, sigma: 30 } } }).jpeg({ quality: 70 }).toBuffer();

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
