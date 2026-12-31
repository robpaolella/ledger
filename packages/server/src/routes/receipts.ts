import fs from 'node:fs';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import { sqlite } from '../db/index.js';
import { requirePermission, requireRole, userHasPermission, denyPermission } from '../middleware/permissions.js';
import { getConfig, setConfig } from '../services/appConfig.js';
import {
  CONTENT_TYPE, ReceiptFileError, prepareFile, writeReceiptFile, discardCreated, stageRemoval,
  openReceiptFile, type PreparedFile, type ReceiptKind,
} from '../services/receiptStorage.js';
import { enqueueReceiptRead, pendingReads } from '../services/receiptReader.js';
import { applyFields, replaceItems, resetReading, type FieldValues, type ItemInput } from '../services/receipts.js';
import { verifiedVision, visionConfig } from '../services/receiptAi.js';
import {
  MATCH_AUTO_KEY, attachReceipt, confirmReceiptMatch, linkedCardClue, matchContext, pendingLooks, possibleDuplicateOf,
  learnedNote, receiptChangedQuietly, rejectCardLink, releaseReceiptLink, stageOf, suggestionsFor, unmatchReceipt,
} from '../services/receiptMatch.js';
import { SPLIT_AUTO_KEY, TAX_SHARE_KEY, applyReceiptSplit, autoSplitSoon, itemCategory, pickItemCategory, leavesChargeHeld, splitAutoOn, splitStatus, sweepReceiptSplits, taxShareMode, undoReceiptSplit } from '../services/receiptSplit.js';
import { recordCategoryFeedback } from '../services/feedback.js';
import { isValidYmd, toFinite, toId } from '../utils/validate.js';

/**
 * Receipts: upload, read back, correct, delete. Anyone signed in can view (the household sees
 * its receipts like its transactions); adding and correcting need Edit transactions; deleting
 * needs being the uploader or Delete transactions. Pictures are served only from here, with a
 * token, never from the public /uploads folder.
 */
const router = Router();

const MAX_FILES_PER_REQUEST = 10;
/** Whole-request cap: uploads are buffered in memory, so this bounds a request and, with the active count, all of them. */
const MAX_REQUEST_BYTES = 60 * 1024 * 1024;
const MAX_ACTIVE_UPLOADS = 3;
const MAX_PAGES_PER_RECEIPT = 10;
const upload = multer({
  storage: multer.memoryStorage(),
  // The per-file limit is applied by prepareFile, so one oversized file is refused alone; the whole request is bounded by uploadGate.
  // The only text field is `combine`; anything else is refused rather than buffered. Busboy stops at `parts` parts, so ten pictures plus `combine` need one more than their count.
  limits: { files: MAX_FILES_PER_REQUEST, fields: 1, fieldSize: 16, parts: MAX_FILES_PER_REQUEST + 2, headerPairs: 20 },
});

interface ReceiptRow {
  id: number; uploaded_by: number | null; state: string; read_status: string; read_error: string | null; reader: string | null;
  store_name: string | null; purchase_date: string | null; total: number | null; subtotal: number | null; tax: number | null;
  tip: number | null; card_charge: number | null; card_last_four: string | null; card_brand: string | null; wallet: string | null; tender: string | null; is_refund: number; note: string | null;
  created_at: string; updated_at: string;
}
interface FileRow { id: number; receipt_id: number; page: number; sha256: string; kind: ReceiptKind; bytes: number; width: number | null; height: number | null; has_preview: number }

const summary = (r: ReceiptRow) => ({
  id: r.id,
  uploadedBy: r.uploaded_by,
  state: r.state,
  readStatus: r.read_status,
  readError: r.read_error,
  reader: r.reader,
  storeName: r.store_name,
  purchaseDate: r.purchase_date,
  total: r.total,
  subtotal: r.subtotal,
  tax: r.tax,
  tip: r.tip,
  cardCharge: r.card_charge,
  cardLastFour: r.card_last_four,
  cardBrand: r.card_brand,
  wallet: r.wallet,
  tender: r.tender,
  isRefund: r.is_refund === 1,
  note: r.note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function detail(id: number) {
  const r = sqlite.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as ReceiptRow | undefined;
  if (!r) return null;
  const files = (sqlite.prepare('SELECT * FROM receipt_files WHERE receipt_id = ? ORDER BY page, id').all(id) as FileRow[]).map((f) => ({
    id: f.id, page: f.page, kind: f.kind, bytes: f.bytes, width: f.width, height: f.height, hasPreview: f.has_preview === 1,
    // A restore can bring the database back without its pictures; the screens show "Picture missing".
    missing: !openReceiptFile(f.sha256, f.kind, 'original', false),
  }));
  const items = (sqlite.prepare('SELECT * FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(id) as {
    id: number; position: number; description: string; quantity: number | null; amount: number; taxed: number | null;
    category_id: number | null; category_source: string | null; source: string; after_subtotal: number;
  }[]).map((i) => ({
    id: i.id, position: i.position, description: i.description, quantity: i.quantity, amount: i.amount,
    taxed: i.taxed === null ? null : i.taxed === 1, categoryId: i.category_id, categorySource: i.category_source, source: i.source, afterSubtotal: i.after_subtotal === 1,
  }));
  const fields = Object.fromEntries((sqlite.prepare('SELECT name, source, confidence FROM receipt_fields WHERE receipt_id = ?').all(id) as
    { name: string; source: string; confidence: number | null }[]).map((f) => [f.name, { source: f.source, confidence: f.confidence }]));
  const match = sqlite.prepare('SELECT transaction_id, matched_by, confidence, clues_json, review_opened, created_at FROM receipt_matches WHERE receipt_id = ?').get(id) as
    { transaction_id: number; matched_by: string; confidence: number | null; clues_json: string | null; review_opened: number; created_at: string } | undefined;
  const link = match ? linkedCardClue(sqlite, id) : null;
  return {
    ...summary(r), files, items, fields,
    ...stageOf(sqlite, id, { row: r }),
    split: match ? splitStatus(sqlite, id) : null,
    possibleDuplicateOf: match ? null : possibleDuplicateOf(sqlite, id),
    match: match ? {
      transactionId: match.transaction_id, matchedBy: match.matched_by, confidence: match.confidence, createdAt: match.created_at,
      // An automatic match waits for "Looks right" or Undo whether or not it opened a Review item of its own.
      needsLook: match.matched_by === 'auto', reviewOpened: match.review_opened === 1,
      // What Undo will forget is read from the evidence that stands now, not from what attaching once said.
      // The card comparison saved when it attached may have judged AI-only digits; the current one is shown instead.
      clues: match.clues_json ? { ...JSON.parse(match.clues_json), card: link!.clue, noted: learnedNote(sqlite, id) } : null,
      // The card line: the printed digits against the account, judged as they stood before this receipt taught anything.
      card: link ? { clue: link.clue, accountId: link.accountId, accountName: link.accountName, how: link.how } : null,
    } : null,
  };
}

interface Refusal { name: string; code: string; reason: string; existingReceiptId?: number }

const safeName = (n: string | undefined): string => (n ?? 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 80);

/**
 * Store the uploaded files; `into` adds pages to one receipt, `combine` makes one receipt of them all.
 * Each accepted file is committed with its receipt already marked for reading, so a failure later in
 * the batch costs only that file and never leaves earlier ones saved but unread.
 */
async function ingest(req: Request, files: Express.Multer.File[], opts: { into?: number; combine?: boolean }) {
  const refused: Refusal[] = [];
  const accepted: { name: string; receiptId: number; fileId: number }[] = [];
  const touched = new Set<number>();
  let target = opts.into ?? null;
  try {
    for (const file of files) {
      const name = safeName(file.originalname);
      let prepared: PreparedFile;
      try {
        prepared = await prepareFile(file.buffer);
      } catch (err) {
        if (err instanceof ReceiptFileError) { refused.push({ name, code: err.code, reason: err.message }); continue; }
        console.error('Receipt file preparation failed:', err);
        refused.push({ name, code: 'failed', reason: 'This file could not be read.' });
        continue;
      }
      const existing = sqlite.prepare('SELECT receipt_id FROM receipt_files WHERE sha256 = ?').get(prepared.sha256) as { receipt_id: number } | undefined;
      if (existing) {
        refused.push({ name, code: 'duplicate', reason: 'This file is already in Receipts.', existingReceiptId: existing.receipt_id });
        continue;
      }
      if (target !== null) {
        const pages = (sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_files WHERE receipt_id = ?').get(target) as { n: number }).n;
        if (pages >= MAX_PAGES_PER_RECEIPT) {
          refused.push({ name, code: 'too_many_pages', reason: `A receipt can have up to ${MAX_PAGES_PER_RECEIPT} pictures.` });
          continue;
        }
      }
      let created: string[] = [];
      try {
        created = writeReceiptFile(prepared);
        const saved = sqlite.transaction(() => {
          const receiptId = target ?? Number(sqlite.prepare('INSERT INTO receipts (uploaded_by) VALUES (?)').run(req.user!.userId).lastInsertRowid);
          const page = (sqlite.prepare('SELECT COALESCE(MAX(page) + 1, 0) AS p FROM receipt_files WHERE receipt_id = ?').get(receiptId) as { p: number }).p;
          const fileId = Number(sqlite.prepare(`
            INSERT INTO receipt_files (receipt_id, page, sha256, kind, bytes, width, height, has_preview)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(receiptId, page, prepared.sha256, prepared.kind, prepared.stored.length, prepared.width, prepared.height, prepared.preview ? 1 : 0).lastInsertRowid);
          // New pages make the earlier reading stale; the receipt is marked for a fresh one in the same commit.
          resetReading(sqlite, receiptId);
          return { receiptId, fileId };
        })();
        target = saved.receiptId;
        touched.add(saved.receiptId);
        accepted.push({ name, ...saved });
      } catch (err) {
        console.error('Saving a receipt file failed:', err);
        // A concurrent upload of the same bytes owns the files if its row exists.
        if (!sqlite.prepare('SELECT 1 FROM receipt_files WHERE sha256 = ?').get(prepared.sha256)) {
          try { discardCreated(created); } catch (cleanup) { console.error('Cleaning up a receipt file failed:', cleanup); }
        }
        refused.push({ name, code: 'failed', reason: 'This file could not be saved.' });
        continue;
      }
      // Each file is its own receipt unless the request combines them or adds to one receipt.
      if (!opts.combine && opts.into === undefined) target = null;
    }
  } finally {
    for (const id of touched) enqueueReceiptRead(sqlite, id);
  }
  return { refused, accepted, touched: [...touched] };
}

function respondIngest(res: Response, result: Awaited<ReturnType<typeof ingest>>): void {
  const receipts = result.touched.map((id) => detail(id)!);
  if (!receipts.length) {
    const allDuplicates = result.refused.length > 0 && result.refused.every((r) => r.code === 'duplicate');
    res.status(allDuplicates ? 409 : 422).json({ error: result.refused[0]?.reason ?? 'No file was added', refused: result.refused });
    return;
  }
  res.status(201).json({ data: { receipts, accepted: result.accepted, refused: result.refused } });
}

const uploadFiles = (req: Request, res: Response, next: (err?: unknown) => void) => upload.array('files', MAX_FILES_PER_REQUEST)(req, res, next);

let activeUploads = 0;
/**
 * Refuses a request that could not fit in memory before any of it is read; uploads are held in
 * memory while they are checked. A slot is held until the work on the files has stopped, not just
 * until the phone disconnects, so a stream of dropped uploads cannot pile up decoding work.
 */
function uploadGate(req: Request, res: Response, next: () => void) {
  const length = Number(req.headers['content-length']);
  if (!Number.isFinite(length)) return void res.status(411).json({ error: 'The upload must state its size' });
  if (length > MAX_REQUEST_BYTES) return void res.status(413).json({ error: 'That upload is too large; add fewer pictures at a time' });
  if (activeUploads >= MAX_ACTIVE_UPLOADS) return void res.status(429).json({ error: 'Other pictures are still being added; try again in a moment' });
  activeUploads++;
  let released = false;
  const release = () => { if (!released) { released = true; activeUploads--; } };
  res.locals.releaseUpload = release;
  // Before the handler has the files there is nothing to wait for; after, the handler releases.
  res.once('close', () => { if (!res.locals.uploadWorking) release(); });
  next();
}

/** Run the file handling of an upload and keep its slot until it settles, whether or not the person is still connected. */
async function withUploadSlot(res: Response, work: () => Promise<void>): Promise<void> {
  res.locals.uploadWorking = true;
  try { await work(); } finally { (res.locals.releaseUpload as (() => void) | undefined)?.(); }
}

// POST /api/receipts — multipart `files` (one or several); combine=true makes one multi-photo receipt
router.post('/', requirePermission('transactions.edit'), uploadGate, uploadFiles, async (req: Request, res: Response) => {
  try {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (!files.length) return res.status(400).json({ error: 'Choose at least one file' });
    const combine = ['1', 'true'].includes(String(req.body?.combine));
    await withUploadSlot(res, async () => respondIngest(res, await ingest(req, files, { combine })));
  } catch (err) {
    console.error('POST /receipts error:', err);
    res.status(500).json({ error: 'Failed to add receipt' });
  }
});

// GET /api/receipts?state=open|cash|aside&matched=0|1
router.get('/', (req: Request, res: Response) => {
  const where: string[] = [];
  const args: unknown[] = [];
  if (typeof req.query.state === 'string' && ['open', 'cash', 'aside'].includes(req.query.state)) { where.push('r.state = ?'); args.push(req.query.state); }
  if (req.query.matched === '1') where.push('EXISTS (SELECT 1 FROM receipt_matches m WHERE m.receipt_id = r.id)');
  if (req.query.matched === '0') where.push('NOT EXISTS (SELECT 1 FROM receipt_matches m WHERE m.receipt_id = r.id)');
  const rows = sqlite.prepare(`
    SELECT r.*,
      (SELECT COUNT(*) FROM receipt_files f WHERE f.receipt_id = r.id) AS pages,
      (SELECT COUNT(*) FROM receipt_items i WHERE i.receipt_id = r.id) AS item_count,
      (SELECT m.transaction_id FROM receipt_matches m WHERE m.receipt_id = r.id) AS transaction_id
    FROM receipts r ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY r.created_at DESC, r.id DESC
  `).all(...args) as (ReceiptRow & { pages: number; item_count: number; transaction_id: number | null })[];
  const wanted = typeof req.query.stage === 'string' ? req.query.stage : null;
  const ctx = matchContext(sqlite);
  const data = rows.map((r) => ({ ...summary(r), pages: r.pages, itemCount: r.item_count, transactionId: r.transaction_id, ...stageOf(sqlite, r.id, { row: r, ctx }) }));
  res.json({ data: wanted ? data.filter((r) => r.stage === wanted) : data });
});

// GET /api/receipts/reader — what the reader can do on this install
router.get('/reader', async (_req: Request, res: Response) => {
  const ai = visionConfig(sqlite);
  // The saved choice and whether that model can be used right now are different things.
  const ready = ai ? (await verifiedVision(sqlite)) !== null : false;
  res.json({ data: { builtIn: true, visionModel: ai?.model ?? null, visionReady: ready, pending: pendingReads() } });
});

// PUT /api/receipts/reader { visionModel } — the optional local vision model (owner/admin)
router.put('/reader', requireRole('admin'), (req: Request, res: Response) => {
  const { visionModel } = req.body as { visionModel?: unknown };
  if (visionModel !== null && typeof visionModel !== 'string') return res.status(400).json({ error: 'visionModel must be a string or null' });
  setConfig(sqlite, 'receipts.vision_model', (visionModel ?? '').trim());
  res.json({ data: { builtIn: true, visionModel: getConfig(sqlite, 'receipts.vision_model') || null, pending: pendingReads() } });
});


// GET /api/receipts/looks — automatic matches still waiting for "Looks right" or Undo, for Review (each undoes with POST /:id/unmatch)
router.get('/looks', (_req: Request, res: Response) => {
  res.json({ data: pendingLooks(sqlite) });
});

// GET /api/receipts/settings — Settings > Receipts (anyone signed in can read)
router.get('/settings', (_req: Request, res: Response) => {
  res.json({ data: settingsData() });
});

const settingsData = () => ({ matchAuto: false, splitAuto: splitAutoOn(sqlite), taxShare: taxShareMode(sqlite) });

// PUT /api/receipts/settings { matchAuto?, splitAuto?, taxShare? } — receipts are attached by a person's pick only, so turning automatic matching on is refused
router.put('/settings', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const { matchAuto, splitAuto, taxShare } = (req.body ?? {}) as { matchAuto?: unknown; splitAuto?: unknown; taxShare?: unknown };
  if (matchAuto === undefined && splitAuto === undefined && taxShare === undefined) return res.status(400).json({ error: 'matchAuto must be true or false' });
  if (matchAuto !== undefined && typeof matchAuto !== 'boolean') return res.status(400).json({ error: 'matchAuto must be true or false' });
  if (splitAuto !== undefined && typeof splitAuto !== 'boolean') return res.status(400).json({ error: 'splitAuto must be true or false' });
  if (taxShare !== undefined && taxShare !== 'taxed' && taxShare !== 'all') return res.status(400).json({ error: "taxShare must be 'taxed' or 'all'" });
  if (matchAuto) return res.status(409).json({ error: 'Receipts are attached when you pick the charge; automatic matching is not available.' });
  if (matchAuto === false) setConfig(sqlite, MATCH_AUTO_KEY, '0');
  if (taxShare !== undefined) setConfig(sqlite, TAX_SHARE_KEY, taxShare);
  if (splitAuto !== undefined) setConfig(sqlite, SPLIT_AUTO_KEY, splitAuto ? '1' : '0');
  // Turning the switch on (or changing how tax is shared) catches up the receipts already matched.
  if (splitAuto === true || taxShare !== undefined) sweepReceiptSplits(sqlite);
  res.json({ data: settingsData() });
});

/** Deleting a receipt, or one of its pictures: the uploader, or anyone who can delete transactions. No Edit permission is needed. */
const mayDelete = (req: Request, uploadedBy: number | null): boolean =>
  uploadedBy === req.user!.userId || userHasPermission(req.user!, 'transactions.delete');

const parseId = (req: Request): number | null => toId(req.params.id);

router.get('/:id', (req: Request, res: Response) => {
  const id = parseId(req);
  const d = id ? detail(id) : null;
  if (!d) return res.status(404).json({ error: 'Receipt not found' });
  res.json({ data: d });
});

// GET /api/receipts/:id/files/:fileId?size=preview — the picture, for signed-in people only
router.get('/:id/files/:fileId', (req: Request, res: Response) => {
  const id = parseId(req);
  const fileId = toId(req.params.fileId);
  const f = id && fileId
    ? sqlite.prepare('SELECT * FROM receipt_files WHERE id = ? AND receipt_id = ?').get(fileId, id) as FileRow | undefined
    : undefined;
  if (!f) return res.status(404).json({ error: 'Receipt not found' });
  const variant = req.query.size === 'preview' ? 'preview' : 'original';
  const hasPreview = f.has_preview === 1;
  const p = openReceiptFile(f.sha256, f.kind, variant, hasPreview);
  if (!p) return res.status(404).json({ error: 'Picture missing' });
  // The same hardening as /uploads, and nothing here is cached by a shared proxy.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, no-store');
  res.type(variant === 'preview' && hasPreview ? CONTENT_TYPE.jpeg : CONTENT_TYPE[f.kind]);
  fs.createReadStream(p).on('error', () => { if (!res.headersSent) res.status(404).json({ error: 'Picture missing' }); else res.destroy(); }).pipe(res);
});

// POST /api/receipts/:id/files — add pictures to one receipt
router.post('/:id/files', requirePermission('transactions.edit'), uploadGate, uploadFiles, async (req: Request, res: Response) => {
  try {
    const id = parseId(req);
    if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (!files.length) return res.status(400).json({ error: 'Choose at least one file' });
    await withUploadSlot(res, async () => respondIngest(res, await ingest(req, files, { into: id })));
  } catch (err) {
    console.error('POST /receipts/:id/files error:', err);
    res.status(500).json({ error: 'Failed to add picture' });
  }
});

// DELETE /api/receipts/:id/files/:fileId — remove one picture: the uploader, or anyone who can delete transactions (the last picture stays; delete the receipt instead)
router.delete('/:id/files/:fileId', (req: Request, res: Response) => {
  const id = parseId(req);
  const fileId = toId(req.params.fileId);
  const f = id && fileId
    ? sqlite.prepare('SELECT * FROM receipt_files WHERE id = ? AND receipt_id = ?').get(fileId, id) as FileRow | undefined
    : undefined;
  if (!f) return res.status(404).json({ error: 'Receipt not found' });
  // Removing a picture is deleting evidence, so it follows the rule for deleting the receipt.
  const owner = (sqlite.prepare('SELECT uploaded_by FROM receipts WHERE id = ?').get(id) as { uploaded_by: number | null }).uploaded_by;
  if (!mayDelete(req, owner)) return denyPermission(res, 'transactions.delete');
  const count = (sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_files WHERE receipt_id = ?').get(id) as { n: number }).n;
  if (count <= 1) return res.status(409).json({ error: 'A receipt needs at least one picture; delete the receipt instead' });
  // The files are set aside first and removed for good only once the database change has been
  // committed; if either step fails the picture and its metadata are put back as they were.
  let removal;
  try { removal = stageRemoval([f]); } catch (err) {
    console.error('DELETE /receipts/:id/files error:', err);
    return res.status(500).json({ error: 'The picture could not be removed; try again' });
  }
  try {
    sqlite.transaction(() => {
      sqlite.prepare('DELETE FROM receipt_files WHERE id = ?').run(fileId);
      // What was read from the removed page must not stay on the receipt.
      resetReading(sqlite, id!);
    })();
  } catch (err) {
    removal.rollback();
    console.error('DELETE /receipts/:id/files error:', err);
    return res.status(500).json({ error: 'The picture could not be removed; try again' });
  }
  removal.commit();
  enqueueReceiptRead(sqlite, id!);
  res.json({ data: detail(id!) });
});

const MONEY_FIELDS = ['total', 'subtotal', 'tax', 'tip', 'cardCharge'] as const;

// PATCH /api/receipts/:id — typed corrections: fields, items, note, and Paid cash / Set aside
router.patch('/:id', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
  const body = (req.body ?? {}) as Record<string, unknown>;
  const values: FieldValues = {};

  if ('storeName' in body) {
    if (body.storeName !== null && typeof body.storeName !== 'string') return res.status(400).json({ error: 'storeName must be text' });
    values.storeName = typeof body.storeName === 'string' ? body.storeName.trim().slice(0, 120) || null : null;
  }
  if ('purchaseDate' in body) {
    if (body.purchaseDate !== null && !isValidYmd(body.purchaseDate)) return res.status(400).json({ error: 'purchaseDate must be YYYY-MM-DD' });
    values.purchaseDate = body.purchaseDate as string | null;
  }
  for (const k of MONEY_FIELDS) {
    if (!(k in body)) continue;
    const n = body[k] === null ? null : toFinite(body[k]);
    if (body[k] !== null && (n === null || Math.abs(n) > 1_000_000)) return res.status(400).json({ error: `${k} must be an amount` });
    values[k] = n === null ? null : Math.round(n * 100) / 100;
  }
  if ('cardLastFour' in body) {
    if (body.cardLastFour !== null && !(typeof body.cardLastFour === 'string' && /^\d{4}$/.test(body.cardLastFour))) {
      return res.status(400).json({ error: 'cardLastFour must be four digits' });
    }
    values.cardLastFour = body.cardLastFour as string | null;
  }
  if ('isRefund' in body) {
    if (typeof body.isRefund !== 'boolean') return res.status(400).json({ error: 'isRefund must be true or false' });
    values.isRefund = body.isRefund;
  }

  let state: string | undefined;
  if ('state' in body) {
    if (!['open', 'cash', 'aside'].includes(body.state as string)) return res.status(400).json({ error: 'state must be open, cash or aside' });
    state = body.state as string;
    if (state !== 'open' && sqlite.prepare('SELECT 1 FROM receipt_matches WHERE receipt_id = ?').get(id)) {
      return res.status(409).json({ error: 'Unmatch this receipt before setting it aside or marking it paid in cash' });
    }
  }
  let note: string | null | undefined;
  if ('note' in body) {
    if (body.note !== null && typeof body.note !== 'string') return res.status(400).json({ error: 'note must be text' });
    note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) || null : null;
  }

  let items: ItemInput[] | undefined;
  if ('items' in body) {
    if (!Array.isArray(body.items) || body.items.length > 200) return res.status(400).json({ error: 'items must be a list of up to 200 lines' });
    items = [];
    const placed: { claimed: number | null; id: unknown; stated: boolean | null }[] = [];
    for (const raw of body.items as Record<string, unknown>[]) {
      const amount = toFinite(raw?.amount);
      if (typeof raw?.description !== 'string' || !raw.description.trim() || amount === null || Math.abs(amount) > 1_000_000) {
        return res.status(400).json({ error: 'Each item needs a description and an amount' });
      }
      const categoryId = raw.categoryId == null ? null : toId(raw.categoryId);
      if (raw.categoryId != null && (categoryId === null || !sqlite.prepare('SELECT 1 FROM categories WHERE id = ?').get(categoryId))) {
        return res.status(400).json({ error: 'Unknown category' });
      }
      const quantity = raw.quantity == null ? null : toFinite(raw.quantity);
      if (raw.taxed != null && typeof raw.taxed !== 'boolean') return res.status(400).json({ error: 'taxed must be true, false or empty' });
      if (raw.afterSubtotal != null && typeof raw.afterSubtotal !== 'boolean') return res.status(400).json({ error: 'afterSubtotal must be true, false or empty' });
      placed.push({ claimed: null, id: raw.id, stated: raw.afterSubtotal ?? null });
      items.push({
        description: raw.description.trim().slice(0, 200), quantity, amount: Math.round(amount * 100) / 100,
        taxed: (raw.taxed as boolean | null | undefined) ?? null, categoryId, categorySource: categoryId ? 'typed' : null,
      });
    }
    // Where a fee was printed is not changed by editing it: a line that names its stored row (by id), or repeats a stored line's name and price, keeps that row's position
    // unless the edit states one. Each stored row answers one line, so two equal fees keep one mark each.
    const rows = (sqlite.prepare('SELECT id, description, amount, after_subtotal FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(id) as { id: number; description: string; amount: number; after_subtotal: number }[])
      .map((r) => ({ id: r.id, key: `${r.description.trim().toLowerCase()}|${Math.round(r.amount * 100)}`, late: r.after_subtotal === 1, taken: false }));
    const keyOf = (i: ItemInput): string => `${i.description.toLowerCase()}|${Math.round(i.amount * 100)}`;
    const claim = (at: number, row: (typeof rows)[number]): void => { row.taken = true; placed[at].claimed = row.id; items![at].afterSubtotal = placed[at].stated ?? row.late; };
    // A line naming a row that is no longer this receipt's (it was read again since) or naming one twice cannot say where its fee was printed: the edit is refused, nothing is saved.
    const named = placed.map((p) => p.id).filter((v) => v !== undefined && v !== null);
    if (named.some((v) => !rows.some((r) => r.id === v)) || new Set(named).size !== named.length) {
      return res.status(409).json({ error: 'This receipt\'s lines changed since you opened it; reload and try again' });
    }
    items.forEach((_, at) => { const row = rows.find((r) => !r.taken && r.id === placed[at].id); if (row) claim(at, row); });
    items.forEach((it, at) => {
      if (placed[at].claimed !== null) return;
      const row = rows.find((r) => !r.taken && r.key === keyOf(it));
      if (row) claim(at, row); else items![at].afterSubtotal = placed[at].stated ?? false;
    });
  }

  sqlite.transaction(() => {
    if (Object.keys(values).length) applyFields(sqlite, id, values, 'typed');
    if (items) replaceItems(sqlite, id, items, 'typed');
    if (state !== undefined) sqlite.prepare('UPDATE receipts SET state = ? WHERE id = ?').run(state, id);
    if (note !== undefined) sqlite.prepare('UPDATE receipts SET note = ? WHERE id = ?').run(note, id);
    // Typing the details of a receipt the reader gave up on makes it usable.
    sqlite.prepare("UPDATE receipts SET read_status = 'typed', read_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND read_status = 'unreadable' AND (total IS NOT NULL OR card_charge IS NOT NULL)").run(id);
  })();
  receiptChangedQuietly(sqlite, id, { typedEdit: values.cardLastFour !== undefined });
  res.json({ data: detail(id) });
});


// GET /api/receipts/:id/candidates — every charge that fits, with its clues; nothing is preselected
router.get('/:id/candidates', (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
  res.json({ data: suggestionsFor(sqlite, id) });
});

// POST /api/receipts/:id/match { transactionId } — a person's pick; it may differ in amount, and the clues keep the difference
router.post('/:id/match', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
  const transactionId = toId((req.body ?? {}).transactionId);
  if (!transactionId) return res.status(400).json({ error: 'transactionId is required' });
  const done = attachReceipt(sqlite, id, transactionId, { by: 'manual' });
  if (!done.ok) {
    if (done.reason === 'transaction_missing') return res.status(404).json({ error: 'Transaction not found' });
    return res.status(409).json({ error: done.reason === 'receipt_matched' ? 'This receipt is already matched; unmatch it first' : 'That transaction already has a receipt' });
  }
  // The charge is split by the receipt's items in the background; the receipt shows its state when read again.
  autoSplitSoon(sqlite, id);
  res.json({ data: detail(id) });
});

// Response contract: when Ledger leaves a held charge as it is, the response carries `held: true` and a `notice`, which a screen should show in place of its ordinary success message.
const HELD_UNDO_NOTICE = 'The receipt is still matched to this charge, but it no longer splits it. Ledger left the charge\'s category and split as they are, because it is still holding an earlier split saved for the charge. You can edit the charge yourself.';
const HELD_UNMATCH_NOTICE = 'The receipt no longer claims this charge, but Ledger left its category and split as they are, because it is still holding an earlier split saved for the charge. You can edit the charge yourself.';

// POST /api/receipts/:id/split { replace? } — split the matched charge by the receipt's items now, whatever the switch says; `replace` also replaces a category or split a person set ("Use the receipt's split instead")
router.post('/:id/split', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
  const replace = (req.body ?? {}).replace === true;
  const done = applyReceiptSplit(sqlite, id, { replace });
  if (!done.ok) {
    if (done.reason === 'not_matched') return res.status(409).json({ error: 'Match this receipt to a charge first' });
    if (done.reason === 'person_set') return res.status(409).json({ error: 'This charge already has a category or split you set; use the receipt\'s split instead to replace it' });
    if (done.reason === 'recovery_pending') return res.status(409).json({ error: 'This charge is waiting for Ledger to put its earlier category or split back. Ledger tries that the next time it starts, after it has made a safety copy of your data, and leaves the charge as it is if it was edited since. Until then the receipt cannot split it; the charge keeps its current category or split.' });
    if (done.reason === 'recovery_held') return res.status(409).json({ error: 'This charge still holds a category or split saved from before that Ledger cannot safely put back or replace, and starting again will not change that. The receipt cannot split it; you can still edit the charge yourself.' });
    return res.status(409).json({ error: 'This receipt cannot be split yet: every item needs a category and the charge has to match the receipt' });
  }
  res.json({ data: detail(id) });
});

// DELETE /api/receipts/:id/split — Undo split: puts back what the charge had and stops it being split again by itself
router.delete('/:id/split', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !splitStatus(sqlite, id) || splitStatus(sqlite, id).state === 'not_matched') return res.status(404).json({ error: 'This receipt is not matched' });
  const held = leavesChargeHeld(sqlite, id);
  undoReceiptSplit(sqlite, id, { decline: true, userId: req.user!.userId });
  res.json({ data: detail(id), ...(held ? { held: true, notice: HELD_UNDO_NOTICE } : {}) });
});

// PUT /api/receipts/:id/items/:itemId/category { categoryId } — a person's pick for one item; remembered for this store
router.put('/:id/items/:itemId/category', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  const itemId = toId(req.params.itemId);
  const categoryId = toId((req.body ?? {}).categoryId);
  if (!id || !itemId) return res.status(404).json({ error: 'Item not found' });
  if (!categoryId || !sqlite.prepare("SELECT 1 FROM categories WHERE id = ? AND type = 'expense'").get(categoryId)) return res.status(400).json({ error: 'Pick an expense category' });
  const matched = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(id) as { transaction_id: number } | undefined;
  const was = itemCategory(sqlite, id, itemId);
  if (!pickItemCategory(sqlite, id, itemId, categoryId)) return res.status(404).json({ error: 'Item not found' });
  // A change of mind about a category Ledger or the model chose is a correction the model learns from.
  if (matched && was && was !== categoryId) {
    const amount = (sqlite.prepare('SELECT amount FROM receipt_items WHERE id = ?').get(itemId) as { amount: number }).amount;
    recordCategoryFeedback(sqlite, { txnId: matched.transaction_id, newCategoryId: categoryId, kind: 'split_leg', userId: req.user!.userId, amountOverride: amount });
  }
  autoSplitSoon(sqlite, id);
  res.json({ data: detail(id) });
});

// POST /api/receipts/:id/confirm — "Looks right" on an automatic match
router.post('/:id/confirm', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !confirmReceiptMatch(sqlite, id, req.user!.userId)) return res.status(404).json({ error: 'This receipt is not matched' });
  res.json({ data: detail(id) });
});

// POST /api/receipts/:id/unmatch — also Review's Undo and the first half of Change match
router.post('/:id/unmatch', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  const held = !!id && leavesChargeHeld(sqlite, id);
  if (!id || !unmatchReceipt(sqlite, id, { userId: req.user!.userId })) return res.status(404).json({ error: 'This receipt is not matched' });
  res.json({ data: detail(id), ...(held ? { held: true, notice: HELD_UNMATCH_NOTICE } : {}) });
});

// POST /api/receipts/:id/not-this-card { accountId | null } — the printed number is not that account's; keep the link
router.post('/:id/not-this-card', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  const raw = (req.body ?? {}).accountId;
  const accountId = raw === null || raw === undefined ? null : toId(raw);
  if (raw != null && (accountId === null || !sqlite.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId))) return res.status(400).json({ error: 'Unknown account' });
  if (!id || !rejectCardLink(sqlite, id, { accountId })) return res.status(404).json({ error: 'This receipt is not matched, or its card digits are unreadable' });
  res.json({ data: detail(id) });
});

// POST /api/receipts/:id/reread — read the pictures again (typed values are kept)
router.post('/:id/reread', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  const id = parseId(req);
  if (!id || !sqlite.prepare('SELECT 1 FROM receipts WHERE id = ?').get(id)) return res.status(404).json({ error: 'Receipt not found' });
  resetReading(sqlite, id);
  enqueueReceiptRead(sqlite, id);
  res.status(202).json({ data: detail(id) });
});

// DELETE /api/receipts/:id — the uploader, or anyone who can delete transactions
router.delete('/:id', (req: Request, res: Response) => {
  const id = parseId(req);
  const r = id ? sqlite.prepare('SELECT id, uploaded_by FROM receipts WHERE id = ?').get(id) as { id: number; uploaded_by: number | null } | undefined : undefined;
  if (!r) return res.status(404).json({ error: 'Receipt not found' });
  if (!mayDelete(req, r.uploaded_by)) return denyPermission(res, 'transactions.delete');
  const files = sqlite.prepare('SELECT sha256, kind FROM receipt_files WHERE receipt_id = ?').all(r.id) as { sha256: string; kind: ReceiptKind }[];
  // Files are set aside first and removed for good after the database change commits; on any failure they come back.
  let removal;
  try {
    removal = stageRemoval(files);
    try {
      // Deleting takes the link, the Review item its match opened and what it taught with it; the transaction keeps its category and split.
      sqlite.transaction(() => {
        releaseReceiptLink(sqlite, r.id, req.user!.userId);
        sqlite.prepare('DELETE FROM receipts WHERE id = ?').run(r.id);
      })();
    } catch (err) { removal.rollback(); throw err; }
  } catch (err) {
    console.error('DELETE /receipts/:id error:', err);
    return res.status(500).json({ error: 'The receipt could not be fully removed; try again' });
  }
  removal.commit();
  res.json({ data: { id: r.id } });
});

export default router;
