import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { extractText, getDocumentProxy } from 'unpdf';
import { createWorker, type Worker } from 'tesseract.js';
import { receiptFilePath, type ReceiptKind } from './receiptStorage.js';
import { parseReceiptText, type ParsedReceipt } from './receiptParser.js';
import { applyFields, hasTypedItems, replaceItems, type FieldValues, type FieldSource } from './receipts.js';
import { categorizeItems, readWithVision, visionConfig } from './receiptAi.js';

/**
 * Background reading of receipts, one at a time. The built-in reader is Tesseract with the
 * English language data that ships in this install (@tesseract.js-data/eng), so nothing is
 * downloaded; text PDFs are read directly. The local vision model only adds to that.
 */

/** Longest edge handed to the OCR engine: long receipts need more pixels than the viewer copy. */
const OCR_EDGE = 3200;

const require = createRequire(import.meta.url);
const langPath = (): string =>
  path.join(path.dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');

let worker: Promise<Worker> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
const IDLE_MS = 60_000;

function ocrWorker(): Promise<Worker> {
  // cacheMethod 'none' keeps the engine from writing or fetching language data anywhere.
  worker ??= createWorker('eng', 1, { langPath: langPath(), gzip: true, cacheMethod: 'none' });
  return worker;
}

/** Stop the OCR engine (it holds tens of MB); the next read starts it again. */
export async function stopOcrWorker(): Promise<void> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const w = worker; worker = null;
  if (w) await (await w).terminate().catch(() => undefined);
}

export async function ocrImage(image: Buffer): Promise<string> {
  const prepared = await sharp(image, { failOn: 'none' }).rotate().grayscale().normalize()
    .resize({ width: OCR_EDGE, height: OCR_EDGE, fit: 'inside', withoutEnlargement: true })
    // Without a stated density Tesseract guesses one from the picture and warns on low values.
    .withMetadata({ density: 300 }).png().toBuffer();
  const { data } = await (await ocrWorker()).recognize(prepared);
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { void stopOcrWorker(); }, IDLE_MS);
  idleTimer.unref();
  return data.text;
}

export async function pdfText(pdf: Buffer): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(doc, { mergePages: true });
  return text;
}

/** One page may not hold up the queue: after this the page is skipped and the OCR engine restarted. */
const PAGE_TIMEOUT_MS = 120_000;

async function withinPageTimeout<T>(work: Promise<T>, onTimeout: () => Promise<void>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { void onTimeout().finally(() => reject(new Error('timed out'))); }, PAGE_TIMEOUT_MS);
  });
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
}

interface FileRow { id: number; sha256: string; kind: ReceiptKind; page: number }

export interface ReaderDeps {
  fetchImpl?: typeof fetch;
}

/** Read one receipt now; never throws (a failure is recorded on the receipt). */
export async function readReceipt(sqlite: Database.Database, receiptId: number, deps: ReaderDeps = {}): Promise<void> {
  const set = (status: string, error: string | null = null, reader: string | null = null) =>
    sqlite.prepare('UPDATE receipts SET read_status = ?, read_error = ?, reader = COALESCE(?, reader), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, error, reader, receiptId);
  try {
    const exists = sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(receiptId);
    if (!exists) return;
    set('reading');
    const files = sqlite.prepare('SELECT id, sha256, kind, page FROM receipt_files WHERE receipt_id = ? ORDER BY page, id')
      .all(receiptId) as FileRow[];

    const texts: string[] = [];
    const images: Buffer[] = [];
    let source: FieldSource = 'builtin';
    for (const f of files) {
      const file = receiptFilePath(f.sha256, f.kind, 'original');
      if (!fs.existsSync(file)) continue;
      const bytes = fs.readFileSync(file);
      try {
        if (f.kind === 'pdf') {
          texts.push(await withinPageTimeout(pdfText(bytes), async () => undefined));
          source = 'pdf';
        } else {
          images.push(bytes);
          texts.push(await withinPageTimeout(ocrImage(bytes), stopOcrWorker));
        }
      } catch (err) {
        console.error(`Receipt ${receiptId} page ${f.page}: reading failed:`, err instanceof Error ? err.message : err);
      }
    }
    const text = texts.join('\n');
    sqlite.prepare('UPDATE receipts SET ocr_text = ? WHERE id = ?').run(text || null, receiptId);

    let parsed: ParsedReceipt = parseReceiptText(text);
    let readBy = source === 'pdf' ? 'pdf' : 'builtin';
    const vision = visionConfig(sqlite);

    // Built-in result has no total: the model gets a turn on the pictures.
    if (parsed.total === null && vision && images.length) {
      const sharper = await sharp(images[0]).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      const ai = await readWithVision(vision, sharper, deps.fetchImpl);
      if (ai) {
        parsed = { ...parseReceiptText(''), ...ai, isRefund: false, confidence: Object.fromEntries(Object.keys(ai).map((k) => [k, 0.6])) } as ParsedReceipt;
        source = 'ai';
        readBy = 'ollama';
      }
    }

    const values: FieldValues = {};
    for (const name of ['storeName', 'purchaseDate', 'total', 'subtotal', 'tax', 'tip', 'cardCharge', 'cardLastFour'] as const) {
      if (parsed[name] !== null && parsed[name] !== undefined) values[name] = parsed[name];
    }
    if (parsed.isRefund) values.isRefund = true;
    applyFields(sqlite, receiptId, values, source, parsed.confidence);

    if (parsed.items.length && !hasTypedItems(sqlite, receiptId)) replaceItems(sqlite, receiptId, parsed.items, source);

    if (vision) {
      const rows = sqlite.prepare(
        "SELECT id, description, amount FROM receipt_items WHERE receipt_id = ? AND category_id IS NULL AND source != 'typed' ORDER BY position",
      ).all(receiptId) as { id: number; description: string; amount: number }[];
      const store = (sqlite.prepare('SELECT store_name FROM receipts WHERE id = ?').get(receiptId) as { store_name: string | null }).store_name;
      const picks = await categorizeItems(sqlite, vision, store, rows.map((r) => ({ key: r.id, ...r })), deps.fetchImpl);
      const update = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'ai' WHERE id = ?");
      for (const [itemId, categoryId] of picks) update.run(categoryId, itemId);
    }

    const total = (sqlite.prepare('SELECT total FROM receipts WHERE id = ?').get(receiptId) as { total: number | null }).total;
    if (total !== null) set('read', null, readBy);
    else set('unreadable', files.length ? 'Could not find a total on this receipt.' : 'No picture was found for this receipt.', readBy);
  } catch (err) {
    console.error(`Receipt ${receiptId}: reading failed:`, err instanceof Error ? err.message : err);
    sqlite.prepare("UPDATE receipts SET read_status = 'unreadable', read_error = 'Reading this receipt failed.' WHERE id = ?").run(receiptId);
  }
}

const queue: number[] = [];
let draining: Promise<void> | null = null;

/** Queue a receipt for reading; the worker handles one at a time so a batch cannot swamp the host. */
export function enqueueReceiptRead(sqlite: Database.Database, receiptId: number, deps: ReaderDeps = {}): void {
  if (!queue.includes(receiptId)) queue.push(receiptId);
  draining ??= (async () => {
    while (queue.length) await readReceipt(sqlite, queue.shift()!, deps);
  })().finally(() => { draining = null; });
}

/** Resolves when the queue is empty (tests, and shutdown). */
export async function receiptQueueIdle(): Promise<void> {
  while (draining) await draining;
}

export function pendingReads(): number {
  return queue.length + (draining ? 1 : 0);
}

/** On startup: anything left queued or mid-read when the server stopped is read again. */
export function resumeReceiptReads(sqlite: Database.Database): void {
  sqlite.prepare("UPDATE receipts SET read_status = 'queued' WHERE read_status = 'reading'").run();
  const ids = sqlite.prepare("SELECT id FROM receipts WHERE read_status = 'queued' ORDER BY id").all() as { id: number }[];
  for (const { id } of ids) enqueueReceiptRead(sqlite, id);
}
