import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Intent (receipt-storage review): a page that never finishes must not stop later receipts, and
// the engine or document it held must be released without waiting on it. These run the real queue
// and reader against a controlled OCR engine and PDF library, on a scratch database.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-recovery-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipts-recovery-secret';

interface FakeWorker { recognize: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }
const h = vi.hoisted(() => ({
  starts: 0,
  next: (() => Promise.reject(new Error('no engine scripted'))) as () => Promise<unknown>,
  pdf: { destroy: undefined as undefined | (() => void), openDelayMs: 0 },
}));
vi.mock('tesseract.js', () => ({ createWorker: vi.fn(() => { h.starts++; return h.next(); }) }));
vi.mock('unpdf', () => ({
  getResolvedPDFJS: async () => {
    if (h.pdf.openDelayMs) await new Promise((r) => setTimeout(r, h.pdf.openDelayMs));
    return { getDocument: () => ({ promise: new Promise(() => undefined), destroy: async () => { h.pdf.destroy?.(); } }) };
  },
  extractText: async () => ({ text: '' }),
}));

const FIX = path.join(__dirname, 'fixtures/receipts');
let sqlite: Database.Database;
let reader: typeof import('../src/services/receiptReader.js');
let nextPicture = 0;

const goodWorker = (): FakeWorker => ({
  recognize: vi.fn(async () => ({ data: { text: fs.readFileSync(path.join(FIX, 'target-clean.txt'), 'utf8') } })),
  terminate: vi.fn(async () => undefined),
});
const hungWorker = (): FakeWorker => ({ recognize: vi.fn(() => new Promise(() => undefined)), terminate: vi.fn(async () => undefined) });

async function addReceipt(kind: 'png' | 'pdf'): Promise<number> {
  const { prepareFile, fingerprint, writeReceiptFile } = await import('../src/services/receiptStorage.js');
  const sharp = (await import('sharp')).default;
  const prepared = kind === 'png'
    ? await prepareFile(await sharp(path.join(FIX, 'target-clean.png')).extend({ top: 100 + nextPicture++, background: '#ffffff' }).png().toBuffer())
    : (() => { const bytes = Buffer.from(`%PDF-1.4 recovery ${nextPicture++}`); return { sha256: fingerprint(bytes), kind: 'pdf' as const, stored: bytes, preview: null, width: null, height: null }; })();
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
afterAll(async () => {
  await reader.stopOcrWorker();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('a page that never finishes', () => {
  beforeEach(async () => { await reader.stopOcrWorker(); h.starts = 0; });

  it('gives up on an engine that never starts, reads the next receipt on a fresh one, and terminates the late engine unused', async () => {
    let lateStart!: (w: FakeWorker) => void;
    const late = goodWorker();
    h.next = () => new Promise((resolve) => { lateStart = resolve as (w: FakeWorker) => void; });
    const stuck = await addReceipt('png');
    const started = Date.now();
    await readThroughQueue(stuck, 300);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(state(stuck)).toMatchObject({ read_status: 'unreadable', total: null });

    const fresh = goodWorker();
    h.next = async () => fresh;
    const next = await addReceipt('png');
    await readThroughQueue(next, 5_000);
    expect(state(next)).toMatchObject({ read_status: 'read', total: 25.7 });

    lateStart(late); // the first start finally finishes, long after it was abandoned
    await vi.waitFor(() => expect(late.terminate).toHaveBeenCalled());
    expect(late.recognize).not.toHaveBeenCalled();
    expect(h.starts).toBe(2);
  });

  it('drops an engine whose recognition hangs, repeatedly, and still reads the receipt after', async () => {
    const hung = [hungWorker(), hungWorker()];
    let n = 0;
    h.next = async () => hung[n++];
    for (const worker of hung) {
      const id = await addReceipt('png');
      await readThroughQueue(id, 300);
      expect(state(id).read_status).toBe('unreadable');
      expect(worker.terminate).toHaveBeenCalled();
    }
    const good = goodWorker();
    h.next = async () => good;
    const id = await addReceipt('png');
    await readThroughQueue(id, 5_000);
    expect(state(id)).toMatchObject({ read_status: 'read', total: 25.7 });
  });

  it('destroys a PDF that never opens, and one whose library was still loading when the time ran out', async () => {
    const destroyed = vi.fn();
    h.pdf.destroy = destroyed;
    const stuck = await addReceipt('pdf');
    await readThroughQueue(stuck, 200);
    expect(state(stuck).read_status).toBe('unreadable');
    expect(destroyed).toHaveBeenCalledTimes(1);

    h.pdf.openDelayMs = 600; // the deadline passes before the document is even requested
    const slow = await addReceipt('pdf');
    await readThroughQueue(slow, 200);
    expect(state(slow).read_status).toBe('unreadable');
    await vi.waitFor(() => expect(destroyed).toHaveBeenCalledTimes(2));
    h.pdf.openDelayMs = 0;
  });
});
