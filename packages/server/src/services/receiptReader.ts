import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { extractText } from 'unpdf';
import { createWorker, type Worker } from 'tesseract.js';
import { openReceiptFile, type ReceiptKind } from './receiptStorage.js';
import { openPdf } from './receiptFiles.js';
import { parseReceiptText, type ParsedItem, type ParsedReceipt } from './receiptParser.js';
import { applyFields, hasTypedItems, replaceItems, type FieldValues, type FieldSource } from './receipts.js';
import { categorizeItems, readWithVision, verifiedVision } from './receiptAi.js';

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

/** One OCR engine start. `dead` engines are never used again and are terminated as soon as they exist. */
interface Engine { promise: Promise<Worker>; dead: boolean }
let engine: Engine | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let busy = 0;
const IDLE_MS = 60_000;

/** The work of one page: when its deadline passes, everything it owns is released without waiting on it. */
export interface ReadJob { expired: boolean; cleanups: (() => void)[] }
const newJob = (): ReadJob => ({ expired: false, cleanups: [] });
const expire = (job: ReadJob): void => {
  job.expired = true;
  for (const cleanup of job.cleanups.splice(0)) cleanup();
};
/** Charge a resource to the job. A job that already expired never gets one: it is released at once and the work stops. */
function own(job: ReadJob, cleanup: () => void): void {
  if (job.expired) { cleanup(); throw new Error('timed out'); }
  job.cleanups.push(cleanup);
}

function dropEngine(e: Engine): void {
  e.dead = true;
  if (engine === e) engine = null;
  // A start that never finishes cannot be terminated; if it ever does, it is terminated then.
  void e.promise.then((w) => w.terminate()).catch(() => undefined);
}

function acquireEngine(): Engine {
  if (engine) return engine;
  // cacheMethod 'none' keeps the engine from writing or fetching language data anywhere.
  const e: Engine = { dead: false, promise: createWorker('eng', 1, { langPath: langPath(), gzip: true, cacheMethod: 'none' }) };
  e.promise.then((w) => { if (e.dead) void w.terminate().catch(() => undefined); }, () => { if (engine === e) engine = null; });
  engine = e;
  return e;
}

/** Stop the OCR engine (it holds tens of MB); the next read starts it again. */
export async function stopOcrWorker(): Promise<void> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const e = engine;
  if (!e) return;
  dropEngine(e);
  await Promise.race([e.promise.then(() => undefined, () => undefined), new Promise((r) => setTimeout(r, 5_000).unref())]);
}

export async function ocrImage(image: Buffer, job: ReadJob = newJob()): Promise<string> {
  const prepared = await sharp(image, { failOn: 'none' }).rotate().grayscale().normalize()
    .resize({ width: OCR_EDGE, height: OCR_EDGE, fit: 'inside', withoutEnlargement: true })
    // Without a stated density Tesseract guesses one from the picture and warns on low values.
    .withMetadata({ density: 300 }).png().toBuffer();
  if (job.expired) throw new Error('timed out');
  // The idle stop must not fire while a read is using the engine; the charge is returned on timeout too.
  busy++;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    busy--;
    if (busy === 0 && engine) {
      idleTimer = setTimeout(() => { void stopOcrWorker(); }, IDLE_MS);
      idleTimer.unref();
    }
  };
  try {
    own(job, release);
    const e = acquireEngine();
    own(job, () => dropEngine(e));
    const w = await e.promise;
    if (job.expired || e.dead) throw new Error('timed out');
    const { data } = await w.recognize(prepared);
    return data.text;
  } finally {
    release();
  }
}

/** Read the text layer of a PDF; the job's deadline destroys the document even before it has opened. */
export async function pdfText(pdf: Buffer, job: ReadJob = newJob()): Promise<string> {
  const opened = await openPdf(pdf);
  opened.document.catch(() => undefined);
  try {
    own(job, () => { void opened.stop().catch(() => undefined); });
    const { text } = await extractText(await opened.document, { mergePages: true });
    return text;
  } finally {
    await opened.stop().catch(() => undefined);
  }
}

/** One page may not hold up the queue: after this the page is skipped and what it held is released, without waiting on it. */
const PAGE_TIMEOUT_MS = 120_000;
/** Pages sent to the model while looking for what the built-in reader missed; a receipt holds at most this many pages. */
const MAX_VISION_PAGES = 10;

async function withinPageTimeout<T>(work: (job: ReadJob) => Promise<T>, ms = PAGE_TIMEOUT_MS): Promise<T> {
  const job = newJob();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expire(job); reject(new Error('timed out')); }, ms);
  });
  const running = work(job);
  // The abandoned work may still settle later; its outcome is no longer wanted.
  running.catch(() => undefined);
  try { return await Promise.race([running, timeout]); } finally { clearTimeout(timer); }
}

interface FileRow { id: number; sha256: string; kind: ReceiptKind; page: number }

/** The receipt's current pages, as one string; a read applies only if this is unchanged when it finishes. */
const pageSet = (sqlite: Database.Database, receiptId: number): string | null => {
  if (!sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(receiptId)) return null;
  return (sqlite.prepare('SELECT id FROM receipt_files WHERE receipt_id = ? ORDER BY id').all(receiptId) as { id: number }[])
    .map((f) => f.id).join(',');
};

export interface ReaderDeps {
  /** Replaces the OCR engine (tests of a stuck page). */
  ocr?: (image: Buffer, job: ReadJob) => Promise<string>;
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
      const file = openReceiptFile(f.sha256, f.kind, 'original', false);
      if (!file) continue;
      const bytes = fs.readFileSync(file);
      try {
        if (f.kind === 'pdf') {
          texts.push(await withinPageTimeout((job) => pdfText(bytes, job), ms));
          source = 'pdf';
        } else {
          images.push(bytes);
          texts.push(await withinPageTimeout((job) => ocr(bytes, job), ms));
        }
      } catch (err) {
        console.error(`Receipt ${receiptId} page ${f.page}: reading failed:`, err instanceof Error ? err.message : err);
      }
    }
    // Parsed in memory only: the raw text of a receipt is not kept.
    const parsed: ParsedReceipt = parseReceiptText(texts.join('\n'));
    let readBy = source === 'pdf' ? 'pdf' : 'builtin';
    const vision = await verifiedVision(sqlite);

    // Whatever the built-in reader missed (no total, or no item lines): the local model reads the
    // pictures page by page, stopping once nothing is missing, and fills only the gaps.
    const aiFields: FieldValues = {};
    let aiItems: ParsedItem[] = [];
    const typedItems = hasTypedItems(sqlite, receiptId);
    const missing = () => (parsed.total === null && aiFields.total === undefined)
      || (!typedItems && parsed.items.length === 0 && aiItems.length === 0);
    if (vision && images.length && missing()) {
      const started = Date.now();
      for (const image of images.slice(0, MAX_VISION_PAGES)) {
        if (!missing() || Date.now() - started > 2 * vision.timeoutMs) break;
        const sharper = await sharp(image).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        const ai = await readWithVision(vision, sharper);
        if (!ai) continue;
        for (const name of FIELD_NAMES) {
          if (parsed[name] === null && aiFields[name] === undefined && ai[name] !== undefined && ai[name] !== null) aiFields[name] = ai[name];
        }
        if (!typedItems && parsed.items.length === 0 && aiItems.length === 0) aiItems = ai.items ?? [];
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
      const picks = await categorizeItems(sqlite, vision, store, rows.map((r) => ({ key: r.id, ...r })));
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
