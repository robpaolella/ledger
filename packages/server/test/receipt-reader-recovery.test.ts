import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Sandbox } from '../src/services/receiptSandbox.js';

// Intent (receipt-storage review): a page that never finishes must not stop later receipts, and
// the work it held must really stop, not merely be forgotten. These run the real queue, reader
// and child process on a scratch database; only the child's program is swapped for one that hangs.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-recovery-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipts-recovery-secret';

const FIX = path.join(__dirname, 'fixtures/receipts');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Programs for the child that never answer: one idles forever (an engine that never finishes starting),
// one never returns control (parsing that cannot be interrupted from inside).
const IDLES = "process.on('message', () => { setInterval(() => undefined, 1000); });";
const SPINS = "process.on('message', () => { for (;;) { /* never yields */ } });";

const ECHO = "process.on('message', ({ id, op }) => { if (op === 'hang') { for (;;) { /* never yields */ } } process.send({ id, ok: true, result: { op } }); });";

let sqlite: Database.Database;
let reader: typeof import('../src/services/receiptReader.js');
let nextPicture = 0;

async function addReceipt(kind: 'png' | 'pdf'): Promise<number> {
  const { prepareFile, writeReceiptFile } = await import('../src/services/receiptStorage.js');
  const bytes = kind === 'png'
    ? await sharp(path.join(FIX, 'target-clean.png')).extend({ top: 100 + nextPicture++, background: '#ffffff' }).png().toBuffer()
    : Buffer.concat([fs.readFileSync(path.join(FIX, 'image-only.pdf')), Buffer.from('\n'.repeat(++nextPicture))]);
  const prepared = await prepareFile(bytes);
  writeReceiptFile(prepared);
  const id = Number(sqlite.prepare('INSERT INTO receipts (uploaded_by) VALUES (NULL)').run().lastInsertRowid);
  sqlite.prepare('INSERT INTO receipt_files (receipt_id, page, sha256, kind, bytes, has_preview) VALUES (?, 0, ?, ?, ?, ?)')
    .run(id, prepared.sha256, prepared.kind, prepared.stored.length, prepared.preview ? 1 : 0);
  return id;
}
const state = (id: number) => sqlite.prepare('SELECT read_status, total FROM receipts WHERE id = ?').get(id) as { read_status: string; total: number | null };

async function readThroughQueue(id: number, pageTimeoutMs: number): Promise<void> {
  reader.enqueueReceiptRead(sqlite, id, { pageTimeoutMs });
  await reader.receiptQueueIdle();
}

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  const { runMigrations } = await import('../src/db/migrate.js');
  runMigrations(sqlite);
  reader = await import('../src/services/receiptReader.js');
});
beforeEach(() => reader.useReaderSandboxSource());
afterAll(() => {
  reader.stopOcrWorker();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the reading process', () => {
  it.each([['idles', IDLES], ['never yields', SPINS]])('is killed when it %s past its deadline, and a new one then answers', async (_name, source) => {
    const stuck = new Sandbox(0, source);
    const waiting = stuck.call('ocr', {}, 300);
    await waitForPid(stuck);
    const pid = stuck.pid!;
    await expect(waiting).rejects.toThrow(/stopped/);
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);

    const fresh = new Sandbox();
    const out = await fresh.call<{ pages: number }>('pdf', { data: fs.readFileSync(path.join(FIX, 'image-only.pdf')), text: false }, 20_000);
    expect(out.pages).toBe(1);
    fresh.kill();
  });
});

describe('replacing a killed process', () => {
  it('answers the next request on the same sandbox even before the old process has finished exiting', async () => {
    const box = new Sandbox(0, ECHO);
    await expect(box.call('hang', {}, 200)).rejects.toThrow(/stopped/);
    const old = box.pid; // already forgotten: the sandbox started no new child yet
    expect(old).toBeUndefined();
    // The old process's exit is still on its way; the request that follows must not be failed by it.
    const results = await Promise.all([box.call<{ op: string }>('one', {}, 5_000), box.call<{ op: string }>('two', {}, 5_000)]);
    expect(results.map((r) => r.op)).toEqual(['one', 'two']);
    await new Promise((r) => setTimeout(r, 200)); // by now the old exit has been delivered
    expect((await box.call<{ op: string }>('three', {}, 5_000)).op).toBe('three');
    box.kill();
  });
});

async function waitForPid(box: Sandbox): Promise<void> {
  for (let i = 0; i < 50 && !box.pid; i++) await new Promise((r) => setTimeout(r, 10));
}

describe('a page that never finishes, through the real queue', () => {
  it.each([['an engine that never starts', IDLES], ['work that cannot be interrupted', SPINS]])('gives up on %s, stops its process, and reads the next receipt', async (_name, source) => {
    reader.useReaderSandboxSource(source);
    const stuck = await addReceipt('png');
    const started = Date.now();
    const reading = readThroughQueue(stuck, 400);
    await waitForReaderPid();
    const pid = reader.readerProcessId()!;
    await reading;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(state(stuck).read_status).toBe('unreadable');
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);

    reader.useReaderSandboxSource(); // the real engine
    const next = await addReceipt('png');
    await readThroughQueue(next, 60_000);
    expect(state(next)).toMatchObject({ read_status: 'read', total: 25.7 });
  }, 90_000);

  it('gives up on a PDF whose parsing never returns, and still reads a text-less scan afterwards', async () => {
    reader.useReaderSandboxSource(SPINS);
    const stuck = await addReceipt('pdf');
    const reading = readThroughQueue(stuck, 400);
    await waitForReaderPid();
    const pid = reader.readerProcessId()!;
    await reading;
    expect(state(stuck).read_status).toBe('unreadable');
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);

    reader.useReaderSandboxSource();
    const scan = await addReceipt('pdf');
    await readThroughQueue(scan, 30_000);
    expect(state(scan)).toMatchObject({ read_status: 'unreadable', total: null }); // opened and read: it just has no text
  }, 60_000);
});

async function waitForReaderPid(): Promise<void> {
  for (let i = 0; i < 100 && !reader.readerProcessId(); i++) await new Promise((r) => setTimeout(r, 10));
}
