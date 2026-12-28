import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { extractText, getDocumentProxy } from 'unpdf';
import { createWorker, type Worker } from 'tesseract.js';
import { receiptFilePath, type ReceiptKind } from './receiptStorage.js';
import { parseReceiptText, type ParsedItem, type ParsedReceipt } from './receiptParser.js';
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
let busy = 0;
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
  if (w) await w.then((x) => x.terminate()).catch(() => undefined);
}

/** Drop a worker that may be hung without waiting for it; the next read starts a fresh one. */
function abandonOcrWorker(): void {
  void stopOcrWorker();
}

export async function ocrImage(image: Buffer): Promise<string> {
  const prepared = await sharp(image, { failOn: 'none' }).rotate().grayscale().normalize()
    .resize({ width: OCR_EDGE, height: OCR_EDGE, fit: 'inside', withoutEnlargement: true })
    // Without a stated density Tesseract guesses one from the picture and warns on low values.
    .withMetadata({ density: 300 }).png().toBuffer();
  // The idle stop must not fire while a read is using the engine.
  busy++;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  try {
    const { data } = await (await ocrWorker()).recognize(prepared);
    return data.text;
  } finally {
    busy--;
    if (busy === 0 && worker) {
      idleTimer = setTimeout(() => { void stopOcrWorker(); }, IDLE_MS);
      idleTimer.unref();
    }
  }
}

/** Read the text layer of a PDF. `track` receives the open document so a caller that gives up can destroy it. */
export async function pdfText(pdf: Buffer, track?: (destroy: () => Promise<void>) => void): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  track?.(() => doc.loadingTask.destroy());
  try {
    const { text } = await extractText(doc, { mergePages: true });
    return text;
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

/** One page may not hold up the queue: after this the page is skipped and its engine let go, without waiting on it. */
const PAGE_TIMEOUT_MS = 120_000;
const MAX_VISION_PAGES = 3;

async function withinPageTimeout<T>(work: Promise<T>, onTimeout: () => void, ms = PAGE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { onTimeout(); reject(new Error('timed out')); }, ms);
  });
  // The abandoned work may still settle later; its outcome is no longer wanted.
  work.catch(() => undefined);
  try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
}

interface FileRow { id: number; sha256: string; kind: ReceiptKind; page: number }

/** The receipt's current pages, as one string; a read applies only if this is unchanged when it finishes. */
const pageSet = (sqlite: Database.Database, receiptId: number): string | null => {
  if (!sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(receiptId)) return null;
  return (sqlite.prepare('SELECT id FROM receipt_files WHERE receipt_id = ? ORDER BY id').all(receiptId) as { id: number }[])
    .map((f) => f.id).join(',');
};

export interface ReaderDeps {
  fetchImpl?: typeof fetch;
  /** Replaces the OCR engine (tests of a stuck page). */
  ocr?: (image: Buffer) => Promise<string>;
  pageTimeoutMs?: number;
}

const FIELD_NAMES = ['storeName', 'purchaseDate', 'total', 'subtotal', 'tax', 'tip', 'cardCharge', 'cardLastFour'] as const;

/** Read one receipt now; never throws (a failure is recorded on the receipt). */
export async function readReceipt(sqlite: Database.Database, receiptId: number, deps: ReaderDeps = {}): Promise<void> {
  const set = (status: string, error: string | null = null, reader: string | null = null) =>
    sqlite.prepare('UPDATE receipts SET read_status = ?, read_error = ?, reader = COALESCE(?, reader), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, error, reader, receiptId);
  let pages: string | null = null;
  try {
    pages = pageSet(sqlite, receiptId);
    if (pages === null) return;
    set('reading');
    const files = sqlite.prepare('SELECT id, sha256, kind, page FROM receipt_files WHERE receipt_id = ? ORDER BY page, id')
      .all(receiptId) as FileRow[];
    const ocr = deps.ocr ?? ocrImage;
    const ms = deps.pageTimeoutMs ?? PAGE_TIMEOUT_MS;

    const texts: string[] = [];
    const images: Buffer[] = [];
    let source: FieldSource = 'builtin';
    for (const f of files) {
      const file = receiptFilePath(f.sha256, f.kind, 'original');
      if (!fs.existsSync(file)) continue;
      const bytes = fs.readFileSync(file);
      try {
        if (f.kind === 'pdf') {
          let destroyOpen: (() => Promise<void>) | undefined;
          texts.push(await withinPageTimeout(pdfText(bytes, (destroy) => { destroyOpen = destroy; }), () => { void destroyOpen?.().catch(() => undefined); }, ms));
          source = 'pdf';
        } else {
          images.push(bytes);
          texts.push(await withinPageTimeout(ocr(bytes), abandonOcrWorker, ms));
        }
      } catch (err) {
        console.error(`Receipt ${receiptId} page ${f.page}: reading failed:`, err instanceof Error ? err.message : err);
      }
    }
    // Parsed in memory only: the raw text of a receipt is not kept.
    const parsed: ParsedReceipt = parseReceiptText(texts.join('\n'));
    let readBy = source === 'pdf' ? 'pdf' : 'builtin';
    const vision = visionConfig(sqlite);

    // No total from the built-in reader: the local model reads the pictures and fills only what is missing.
    const aiFields: FieldValues = {};
    let aiItems: ParsedItem[] = [];
    if (parsed.total === null && vision && images.length) {
      for (const image of images.slice(0, MAX_VISION_PAGES)) {
        const sharper = await sharp(image).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        const ai = await readWithVision(vision, sharper, deps.fetchImpl);
        if (!ai) continue;
        for (const name of FIELD_NAMES) {
          if (parsed[name] === null && aiFields[name] === undefined && ai[name] !== undefined && ai[name] !== null) aiFields[name] = ai[name];
        }
        aiItems = aiItems.concat(ai.items ?? []);
      }
      if (Object.keys(aiFields).length || aiItems.length) readBy = 'ollama';
    }

    // The pictures may have changed while this read ran; a newer read is already queued for them.
    if (pageSet(sqlite, receiptId) !== pages) return;

    const values: FieldValues = {};
    for (const name of FIELD_NAMES) {
      if (parsed[name] !== null && parsed[name] !== undefined) values[name] = parsed[name];
    }
    if (parsed.isRefund) values.isRefund = true;
    sqlite.transaction(() => {
      applyFields(sqlite, receiptId, values, source, parsed.confidence);
      applyFields(sqlite, receiptId, aiFields, 'ai', Object.fromEntries(Object.keys(aiFields).map((k) => [k, 0.6])));
      if (!hasTypedItems(sqlite, receiptId)) {
        if (parsed.items.length) replaceItems(sqlite, receiptId, parsed.items, source);
        else if (aiItems.length) replaceItems(sqlite, receiptId, aiItems, 'ai');
      }
    })();

    if (vision) {
      const rows = sqlite.prepare(
        "SELECT id, description, amount FROM receipt_items WHERE receipt_id = ? AND category_id IS NULL AND source != 'typed' ORDER BY position",
      ).all(receiptId) as { id: number; description: string; amount: number }[];
      const store = (sqlite.prepare('SELECT store_name FROM receipts WHERE id = ?').get(receiptId) as { store_name: string | null }).store_name;
      const picks = await categorizeItems(sqlite, vision, store, rows.map((r) => ({ key: r.id, ...r })), deps.fetchImpl);
      if (pageSet(sqlite, receiptId) !== pages) return;
      const update = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'ai' WHERE id = ?");
      for (const [itemId, categoryId] of picks) update.run(categoryId, itemId);
    }

    const total = (sqlite.prepare('SELECT total FROM receipts WHERE id = ?').get(receiptId) as { total: number | null }).total;
    if (total !== null) set('read', null, readBy);
    else set('unreadable', files.length ? 'Could not find a total on this receipt.' : 'No picture was found for this receipt.', readBy);
  } catch (err) {
    console.error(`Receipt ${receiptId}: reading failed:`, err instanceof Error ? err.message : err);
    if (pageSet(sqlite, receiptId) === pages) {
      sqlite.prepare("UPDATE receipts SET read_status = 'unreadable', read_error = 'Reading this receipt failed.' WHERE id = ?").run(receiptId);
    }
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
