import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import sharp from 'sharp';
import { receiptChangedQuietly } from './receiptMatch.js';
import { openReceiptFile, type ReceiptKind } from './receiptStorage.js';
import { Sandbox } from './receiptSandbox.js';
import { failClosedTender } from './receiptPaymentGuard.js';
import { FEE_LINE_RE, feeBalance, feeRowOf, isFeeLine, isSubtotalRow, parseReceiptText, isHeaderRow, paymentFigures, storeRowOf, type ParsedItem, type ParsedReceipt } from './receiptParser.js';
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

/** The OCR engine and PDF reader run in a child process that is killed when a page overruns; it is reused while reads keep coming. */
const IDLE_MS = 60_000;
let readerBox = new Sandbox(IDLE_MS);

/** Replace the child's program (tests that need a page that never finishes); undefined restores the real one. */
export function useReaderSandboxSource(source?: string): void {
  readerBox.kill();
  readerBox = new Sandbox(IDLE_MS, source);
}

/** The reading process, while it runs (tests check that it is really gone after a timeout). */
export const readerProcessId = (): number | undefined => readerBox.pid;

/** Stop the OCR engine (it holds tens of MB); the next read starts it again. */
export function stopOcrWorker(): void {
  readerBox.kill();
}

/** The work of one page: when its deadline passes, the child process holding it is killed. */
export interface ReadJob { expired: boolean; cleanups: (() => void)[] }
const newJob = (): ReadJob => ({ expired: false, cleanups: [] });
const expire = (job: ReadJob): void => {
  job.expired = true;
  for (const cleanup of job.cleanups.splice(0)) cleanup();
};

/** Run one request in the reader's child process, killing it if the job's deadline passes first. */
async function inReader<T>(job: ReadJob, op: string, payload: unknown): Promise<T> {
  if (job.expired) throw new Error('timed out');
  const box = readerBox;
  job.cleanups.push(() => box.kill());
  return box.call<T>(op, payload);
}

export async function ocrImage(image: Buffer, job: ReadJob = newJob()): Promise<string> {
  const prepared = await sharp(image, { failOn: 'none' }).rotate().grayscale().normalize()
    .resize({ width: OCR_EDGE, height: OCR_EDGE, fit: 'inside', withoutEnlargement: true })
    // Without a stated density Tesseract guesses one from the picture and warns on low values.
    .withMetadata({ density: 300 }).png().toBuffer();
  return (await inReader<{ text: string }>(job, 'ocr', { image: prepared, langPath: langPath() })).text;
}

/** Read the text layer of a PDF. */
export async function pdfText(pdf: Buffer, job: ReadJob = newJob()): Promise<string> {
  return (await inReader<{ text: string }>(job, 'pdf', { data: pdf, text: true })).text;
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

const lineKey = (line: string): string => line.trim().replace(/\s+/g, ' ').toLowerCase();
/** How many lines at the start of a page repeat the end of the page before it (a long receipt's overlap is two lines; at least one line of the page is always new). */
function overlapLength(previous: string[], page: string[]): number {
  for (let n = Math.min(6, previous.length, page.length - 1); n >= 2; n--) {
    if (previous.slice(-n).every((line, k) => lineKey(line) === lineKey(page[k]))) return n;
  }
  return 0;
}
/** A fee name compared without case, spacing or punctuation. */
const nameKey = (description: string): string => description.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** A fee on a picture after the subtotal's is printed below the subtotal. */
const markLateFees = (items: ParsedItem[]): ParsedItem[] => items.map((it) => (it.amount > 0 && isFeeLine(it.description) ? { ...it, afterSubtotal: true } : it));
/** The model reads a page whole, including the lines the page before already showed, and may reword them (MILK as WHOLE MILK). Same-name, same-price lines are paired one to one first, so reply order
 * never decides which of two same-priced items is the repeat. A repeated line left over takes a reworded line at its price that shares a word naming the item (a word every fee shares does not name it,
 * so a different fee stays); when several could be it, all of them are left out, so the receipt falls short for a person to settle rather than saving a repeat as a purchase. */
function withoutOverlap(items: ParsedItem[], repeated: ParsedItem[]): ParsedItem[] {
  const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const GENERIC = new Set(['fee', 'charge', 'tax', 'tip', 'total', 'subtotal', 'deposit']);
  const atPrice = (a: ParsedItem, b: ParsedItem): boolean => Math.abs(a.amount - b.amount) <= 0.005;
  const sameName = (a: string, b: string): boolean => words(a).join(' ') === words(b).join(' ');
  const sharesName = (a: string, b: string): boolean => {
    const named = new Set(words(a).filter((w) => w.length >= 3 && !GENERIC.has(w)));
    return words(b).some((w) => named.has(w));
  };
  const rest = [...items];
  const unpaired: ParsedItem[] = [];
  for (const line of repeated) {
    const at = rest.findIndex((it) => atPrice(it, line) && sameName(it.description, line.description));
    if (at >= 0) rest.splice(at, 1); else unpaired.push(line);
  }
  for (const line of unpaired) {
    const likely = rest.filter((it) => atPrice(it, line) && sharesName(it.description, line.description));
    for (const it of likely) rest.splice(rest.indexOf(it), 1);
  }
  return rest;
}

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

    // Pictures are read from disk again when the model needs them, so a long receipt never holds all its pages in memory.
    const texts: string[] = [];
    const scans: { file: string; text: string; items: ParsedItem[]; image: boolean; overlap: ParsedItem[]; repeated: number }[] = [];
    let source: FieldSource = 'builtin';
    // The first picture that printed the subtotal, and the last lines of the page before, for the overlap a long receipt's pictures repeat.
    let subtotalPage: number | null = null;
    let previousLines: string[] = [];
    for (const f of files) {
      const file = openReceiptFile(f.sha256, f.kind, 'original', false);
      if (!file) continue;
      const bytes = fs.readFileSync(file);
      // A page that fails to read still goes to the model, which may read it.
      const scan = { file, text: '', items: [] as ParsedItem[], image: f.kind !== 'pdf', overlap: [] as ParsedItem[], repeated: 0 };
      scans.push(scan);
      try {
        if (f.kind === 'pdf') {
          scan.text = await withinPageTimeout((job) => pdfText(bytes, job), ms);
          source = 'pdf';
        } else {
          scan.text = await withinPageTimeout((job) => ocr(bytes, job), ms);
        }
        // A long receipt is photographed in overlapping parts that repeat their joining lines: those lines are the receipt's once.
        const lines = scan.text.split('\n').filter((l) => l.trim());
        const repeated = overlapLength(previousLines, lines);
        previousLines = lines;
        // The picture is parsed whole and only the repeated lines' items are dropped: a repeated TOTAL or card line still marks where the items end, so a card slip below it never reads as items.
        let page = parseReceiptText(scan.text);
        if (repeated) {
          scan.repeated = repeated;
          scan.overlap = parseReceiptText(lines.slice(0, repeated).join('\n')).items;
          scan.text = lines.slice(repeated).join('\n');
          page = { ...page, items: page.items.slice(scan.overlap.length) };
        }
        texts.push(scan.text);
        // The subtotal splits the whole receipt, not one picture: a fee-labelled line on a later picture than the subtotal's is printed below it. Whether such a fee is on the bill is judged once for the whole receipt
        // (below), never by one picture's own figures: its total may be on another picture.
        scan.items = page.items.filter((it) => !it.afterSubtotal && !(subtotalPage !== null && it.amount > 0 && FEE_LINE_RE.test(it.description)));
        if (page.subtotal !== null && subtotalPage === null) subtotalPage = scans.length - 1;
      } catch (err) {
        console.error(`Receipt ${receiptId} page ${f.page}: reading failed:`, err instanceof Error ? err.message : err);
      }
    }
    // Parsed in memory only: the raw text of a receipt is not kept.
    const parsed: ParsedReceipt = parseReceiptText(texts.join('\n'));
    // A fee the whole receipt's figures confirm stays on the picture that printed it (repeated joining lines belong to the earlier picture), so a model reread of that picture pairs with it like any line
    // instead of being added beside it. Each printed row is claimed once, so two equal fees land on two rows.
    const confirmedFees = parsed.items.filter((it) => it.afterSubtotal);
    // The rows printed below the subtotal row the parser itself found (a priced one), as (picture, row) places. The owner of a confirmed fee is the first such row that reads as exactly that fee; a row that
    // merely contains its words or amount, or one above the real subtotal, is never it.
    const below: { at: string; scan: number; row: ParsedItem }[] = [];
    // Item rows printed without a readable price above the subtotal row (not a total or tax row): the only rows that can say a reread line is a real purchase whose price the built-in reader missed.
    // The row the parser took for the store name, and rows of store details, are receipt metadata, not items, whatever a reread calls them.
    const storeRow = storeRowOf(texts.join('\n'));
    let storeRowSeen = false;
    const isStoreRow = (line: string): boolean => {
      if (storeRowSeen || storeRow === null || line.replace(/\s+/g, ' ').trim() !== storeRow) return false;
      return (storeRowSeen = true);
    };
    const unpricedItems: { scan: number; words: string[] }[] = [];
    let pastSubtotal = false;
    scans.forEach((scan, i) => scan.text.split('\n').forEach((line, k) => {
      if (!pastSubtotal) {
        pastSubtotal = isSubtotalRow(line);
        const key = nameKey(line);
        if (!pastSubtotal && !/\d[.,]\d{2}\b/.test(line) && /[A-Z]/.test(key) && !/\b(TOTAL|TAX)\b/.test(key) && !isStoreRow(line) && !isHeaderRow(line)) unpricedItems.push({ scan: i, words: key.split(' ') });
        return;
      }
      const row = feeRowOf(line);
      if (row) below.push({ at: `${i}:${k}`, scan: i, row });
    }));
    const claimed = new Set<string>();
    const lastPrinted = scans.reduce((last, scan, i) => (scan.text ? i : last), 0);
    for (const fee of confirmedFees) {
      const own = below.find((b) => !claimed.has(b.at) && b.row.description === fee.description && Math.abs(b.row.amount - fee.amount) < 0.005);
      if (own) claimed.add(own.at);
      scans[own ? own.scan : lastPrinted].items.push(fee);
    }
    // Fee-named rows a picture prints below its subtotal that no confirmed fee accounts for. A model reread of that picture offering the same row (same name and price) is never a purchase: the printed row
    // places it below the subtotal. A row the parser does not recognise as a fee is left out; a recognised one goes through the shared balance check as a fee. Each printed row accepts one reread line as its fee; further copies of it are never purchases.
    const printedFeesLeftOut = below.filter((b) => !claimed.has(b.at) && FEE_LINE_RE.test(b.row.description)).map((b) => ({ scan: b.scan, description: b.row.description, name: nameKey(b.row.description), amount: b.row.amount, recognised: isFeeLine(b.row.description) }));
    const paidFigures = paymentFigures(texts.join('\n').split('\n'), parsed);
    // Fail closed: a card payment that shows any hint of another payment goes to Needs you, with its card amount kept as the suggestion.
    parsed.tender = failClosedTender(parsed.tender, texts.join('\n'));
    let readBy = source === 'pdf' ? 'pdf' : 'builtin';
    const vision = await verifiedVision(sqlite);

    // What the built-in reader missed is read by the local model page by page: every picture that
    // gave no item lines (all of them while the total is missing), within a bounded time. What the
    // built-in reader or a person already filled in is never replaced.
    const aiFields: FieldValues = {};
    const aiPages = new Map<number, ParsedItem[]>();
    let modelFeesLeftOut = false;
    // A reread purchase that could not be tied to one printed item row: flagged even when a fee elsewhere is confirmed, since the fee being settled says nothing about the purchase.
    let claimsLeftOut = false;
    const typedItems = hasTypedItems(sqlite, receiptId);
    const started = Date.now();
    const askModel = async (index: number): Promise<boolean> => {
      if (!vision || !scans[index].image || index >= MAX_VISION_PAGES || Date.now() - started > 2 * vision.timeoutMs) return false;
      const picture = await sharp(fs.readFileSync(scans[index].file)).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      const ai = await readWithVision(vision, picture);
      if (!ai) return true;
      for (const name of FIELD_NAMES) {
        if (parsed[name] === null && aiFields[name] === undefined && ai[name] !== undefined && ai[name] !== null) aiFields[name] = ai[name];
      }
      let recovered = withoutOverlap(ai.items ?? [], scans[index].overlap);
      // A reread line that is a fee row this picture prints below its subtotal is matched to that row (name without punctuation, and price), wherever the subtotal falls on the picture.
      const printed = printedFeesLeftOut.filter((p) => p.scan === index).map((p) => ({ ...p, used: false }));
      // Each reread line is judged against the whole picture before any printed row is consumed, so the model's order never matters, and one line occupies one printed row.
      // Claims settle in three steps. Lines that repeat what the picture already priced, and lines that name a printed fee row or a printed unpriced item row exactly, take those rows first.
      // Then any other line is a purchase when its words extend exactly one still-free printed item row (BAG FEE; CHOCOLATE EGGS for EGGS) that no other line also fits. Only lines that are not purchases
      // compete for the printed fee rows: a fee-named line is a printed fee row under another name when it shares a distinguishing word with exactly one unused row that no other such line also fits.
      // Anything else is left out and flagged, and a paired fee keeps the printed row's words.
      const near = (p: { amount: number }, it: ParsedItem) => it.amount > 0 && Math.abs(p.amount - it.amount) <= 0.005;
      const exact = new Map<ParsedItem, ParsedItem | null>();
      for (const it of recovered) {
        const named = printed.filter((p) => near(p, it) && p.name === nameKey(it.description));
        if (!named.length) continue;
        const row = named.find((p) => p.recognised && !p.used);
        if (row) row.used = true; else modelFeesLeftOut = true;
        exact.set(it, row ? { ...it, description: row.description, afterSubtotal: true } : null);
      }
      const itemRows = unpricedItems.filter((r) => r.scan === index).map((r) => ({ ...r, taken: false }));
      // A reread line that repeats a line the picture already priced is that line's, not a claim on an unpriced row.
      const repeats = new Set(recovered.filter((it) => scans[index].items.some((p) => nameKey(p.description) === nameKey(it.description) && near(p, it))));
      const nameOf = (it: ParsedItem) => nameKey(it.description);
      const wordsOf = (it: ParsedItem) => nameOf(it).split(' ');
      const generic = new Set(['FEE', 'FEES', 'CHARGE', 'CHARGES', 'SURCHARGE', 'SURCHARGES']);
      // Lines whose words are exactly a printed item row's keep that row against longer lines that only extend it. Each printed row serves one line: extra identical lines are dropped, and lines at different
      // prices for fewer rows are ambiguous and all left out. Either way the named rows are occupied.
      const rowsNamed = (it: ParsedItem) => itemRows.filter((r) => r.words.join(' ') === nameOf(it));
      const groups = Object.values(recovered.filter((it) => !exact.has(it) && !repeats.has(it) && rowsNamed(it).length).reduce<Record<string, ParsedItem[]>>((acc, it) => { (acc[nameOf(it)] ??= []).push(it); return acc; }, {}));
      const kept = new Set<ParsedItem>();
      for (const group of groups) {
        const rows = rowsNamed(group[0]);
        if (group.length <= rows.length || group.every((it) => Math.abs(it.amount - group[0].amount) <= 0.005 && it.taxed === group[0].taxed)) group.slice(0, rows.length).forEach((it) => kept.add(it));
        // Accepted lines occupy that many rows; an ambiguous group blocks all of them.
        (kept.size && group.some((it) => kept.has(it)) ? rows.slice(0, group.filter((it) => kept.has(it)).length) : rows).forEach((r) => { r.taken = true; });
      }
      const claimants = recovered.filter((it) => !exact.has(it) && !repeats.has(it) && !groups.some((g) => g.includes(it)));
      const rowsFor = (it: ParsedItem) => itemRows.filter((r) => r.words.every((w) => wordsOf(it).includes(w)));
      const freeRowsFor = (it: ParsedItem) => rowsFor(it).filter((r) => !r.taken);
      const soleRow = (it: ParsedItem) => {
        const [row] = freeRowsFor(it);
        return freeRowsFor(it).length === 1 && claimants.filter((o) => freeRowsFor(o).includes(row)).length === 1;
      };
      const purchases = new Set(claimants.filter(soleRow));
      const open = claimants.filter((it) => !purchases.has(it) && printed.some((p) => near(p, it)));
      const feeHits = new Map(open.map((it) => [it, isFeeLine(it.description) ? printed.filter((p) => near(p, it) && !p.used && p.recognised && p.name.split(' ').some((w) => !generic.has(w) && wordsOf(it).includes(w))) : []]));
      const soleFee = (it: ParsedItem) => {
        const [row] = feeHits.get(it) ?? [];
        return feeHits.get(it)?.length === 1 && open.filter((o) => feeHits.get(o)?.includes(row)).length === 1 ? row : null;
      };
      recovered = recovered.flatMap((it) => {
        if (exact.has(it)) return exact.get(it) ? [exact.get(it) as ParsedItem] : [];
        if (repeats.has(it)) return [it];
        if (kept.has(it) || purchases.has(it)) return [it];
        const claimed = groups.some((g) => g.includes(it)) || rowsFor(it).length > 0;
        if (!open.includes(it)) {
          // Not fee-priced: a line that fits no printed item row is an ordinary purchase; one that fits only rows another line occupies is unresolved.
          if (!claimed) return [it];
          claimsLeftOut = true;
          return [];
        }
        const fee = soleFee(it);
        if (fee) { fee.used = true; return [{ ...it, description: fee.description, afterSubtotal: true }]; }
        if (isFeeLine(it.description) && !claimed) modelFeesLeftOut = true; else claimsLeftOut = true;
        return [];
      });
      // Any other fee-named line on a picture after the one holding the subtotal is known to print below it; one that is not a recognised fee (a reduction, a name after the fee) gets the whole-receipt
      // parser's answer: left out, and the receipt says lines may be missing.
      if (subtotalPage !== null && index > subtotalPage) {
        const unrecognised = recovered.filter((it) => !it.afterSubtotal && it.amount > 0 && FEE_LINE_RE.test(it.description) && !isFeeLine(it.description));
        if (unrecognised.length) { recovered = recovered.filter((it) => !unrecognised.includes(it)); modelFeesLeftOut = true; }
        recovered = markLateFees(recovered);
      }
      if (recovered.length) aiPages.set(index, recovered);
      return true;
    };
    const known = (name: 'total' | 'subtotal' | 'tax' | 'tip'): number | null => (parsed[name] ?? (aiFields[name] as number | undefined) ?? null);
    const askedPages = new Set<number>();
    for (let i = 0; vision && i < scans.length; i++) {
      // A picture whose lines were all repeats of the one before, items or not, is not a blank one.
      const needItems = !typedItems && scans[i].items.length === 0 && scans[i].repeated === 0;
      if ((needItems || known('total') === null) && await askModel(i)) askedPages.add(i);
    }
    // Whether the item lines add up to what the receipt itself says: true, false, or null when it
    // prints too little to tell (a total and a line or two do not say whether lines are missing).
    const addsUp = (items: ParsedItem[]): boolean | null => {
      const subtotal = known('subtotal');
      const total = known('total');
      const tax = known('tax');
      if (!items.length) return null;
      const sum = items.reduce((acc, it) => acc + it.amount, 0);
      const reference = subtotal ?? (total !== null && tax !== null ? total - tax - (known('tip') ?? 0) : null);
      // The subtotal counts the lines printed above it; a fee printed below it is on the bill, not in the subtotal.
      const aboveSubtotal = sum - items.filter((it) => it.afterSubtotal).reduce((acc, it) => acc + it.amount, 0);
      if (reference !== null) return Math.abs((subtotal !== null ? aboveSubtotal : sum) - reference) <= 0.02;
      return total !== null && Math.abs(sum - (total - (known('tip') ?? 0))) <= 0.02 ? true : null;
    };
    // Lines the model read are marked, and only ever added: a built-in line keeps its words,
    // quantity and tax mark, and takes the model's tax mark only where it had none.
    const modelMade = new Set<ParsedItem>();
    const fromModel = (list: ParsedItem[]): ParsedItem[] => { for (const it of list) modelMade.add(it); return list; };
    // A price alone does not say which purchase a model line is, so every line is judged against the
    // whole page before any is used, which makes the result independent of the order the model replied in.
    // A model line belongs to the built-in line at its price that shares the most words with it, or to the
    // only line at that price when it is also the only model line there. A built-in line claimed by two
    // model lines, or a model line that fits none, is left unconfirmed (no tax mark taken). A model line
    // is added as a new purchase only when every built-in line at its price is already claimed by another
    // model line and it shares no word with any of them; otherwise it is left out. Several such additions
    // at one price are all added or none: the result is kept only if the whole page then adds up, so when
    // just one of two competing lines would balance, neither is chosen by the order they came in.
    const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z]{3,}/g) ?? []));
    const mergePage = (builtin: ParsedItem[], model: ParsedItem[]): ParsedItem[] => {
      const out = builtin.map((it) => ({ ...it }));
      const atPrice = (line: { amount: number }) => out.map((_, k) => k).filter((k) => Math.abs(out[k].amount - line.amount) <= 0.005);
      // Fixed from the start: lines added below must not change which lines a later model line is judged against.
      const builtinAtPrice = (line: { amount: number }) => atPrice(line).filter((k) => k < builtin.length);
      const targets = model.map((line) => {
        const here = atPrice(line);
        if (!here.length) return { kind: 'new' as const };
        const lineWords = wordsOf(line.description);
        const score = (k: number) => [...wordsOf(out[k].description)].filter((w) => lineWords.has(w)).length;
        const best = Math.max(...here.map(score));
        const winners = here.filter((k) => score(k) === best);
        if (best > 0 && winners.length === 1) return { kind: 'line' as const, at: winners[0] };
        if (here.length === 1 && model.filter((m) => Math.abs(m.amount - line.amount) <= 0.005).length === 1) return { kind: 'line' as const, at: here[0] };
        return { kind: 'unclear' as const, shares: best > 0 };
      });
      const claims = new Map<number, number>();
      for (const t of targets) if (t.kind === 'line') claims.set(t.at, (claims.get(t.at) ?? 0) + 1);
      model.forEach((line, i) => {
        const t = targets[i];
        if (t.kind === 'new') out.push(...fromModel([{ ...line }]));
        else if (t.kind === 'line' && claims.get(t.at) === 1 && out[t.at].taxed === null) out[t.at].taxed = line.taxed;
        else if (t.kind === 'unclear' && !t.shares && builtinAtPrice(line).every((k) => claims.get(k) === 1)) out.push(...fromModel([{ ...line }]));
      });
      return out;
    };
    // Pages the built-in reader gave nothing for take the model's lines; the rest keep their own.
    const baseOf = (itemsOf: (scan: (typeof scans)[number]) => ParsedItem[]) => scans.flatMap((scan, i) => (itemsOf(scan).length ? itemsOf(scan) : fromModel(aiPages.get(i)?.map((it) => ({ ...it })) ?? [])));
    // Lines a picture repeats from the one before are the receipt's once. A subtotal or item count that fits the repeated lines too does not show they were bought twice (an unread item fits as well),
    // so they are not restored on that evidence: the model may read them again below, and a receipt still short stays with a person.
    // A fee below the subtotal stays only if the whole receipt's figures (the model's included) say exactly that much is owed there; otherwise every such line is left out and the receipt says its lines may be missing.
    // Fees the receipt's own text confirmed stay authoritative: they are checked against the printed figures only, so a model-read tip or tax never accounts for one away. A fee only the model read is added
    // only if it makes up exactly what the confirmed ones leave of the balance; with no confirmed fee the model-recovered figures (a total the text could not read) may confirm one.
    const confirmFees = (list: ParsedItem[]): { items: ParsedItem[]; dropped: boolean } => {
      const fees = list.filter((it) => it.afterSubtotal);
      if (!fees.length) return { items: list, dropped: false };
      const sum = (of: ParsedItem[]): number => of.reduce((acc, it) => acc + it.amount, 0);
      const fromText = fees.filter((it) => !modelMade.has(it));
      const fromModel = fees.filter((it) => modelMade.has(it));
      const printed = feeBalance({ total: parsed.total, subtotal: parsed.subtotal, tax: parsed.tax, tip: parsed.tip, paid: paidFigures });
      const balance = fromText.length ? printed : feeBalance({ total: known('total'), subtotal: known('subtotal'), tax: known('tax'), tip: known('tip'), paid: paidFigures });
      const fits = (of: ParsedItem[]): boolean => balance !== null && Math.abs(sum(of) - balance) <= 0.02;
      if (fits(fees)) return { items: list, dropped: false };
      if (fromText.length && fits(fromText)) return { items: list.filter((it) => !fromModel.includes(it)), dropped: true };
      return { items: list.filter((it) => !it.afterSubtotal), dropped: true };
    };
    const baseConfirmed = confirmFees(baseOf((scan) => scan.items));
    const base = baseConfirmed.items;
    let droppedFees = baseConfirmed.dropped;
    // The lines can match the subtotal and still leave the bill short: a fee printed below the subtotal that no line explains (or a line the subtotal hides) shows as a total the lines, tax and tip do not reach.
    const billShort = (list: ParsedItem[]): boolean => {
      const total = known('total');
      const tax = known('tax');
      if (total === null || tax === null || !list.length) return false;
      const sum = list.reduce((acc, it) => acc + it.amount, 0) + tax;
      const tip = known('tip');
      return Math.abs(sum - total) > 0.02 && (tip === null || Math.abs(sum + tip - total) > 0.02);
    };
    let items = base;
    let itemsNote: string | null = null;
    if (!typedItems && (addsUp(base) !== true || billShort(base))) {
      // The lines do not add up, or the receipt prints too little to tell: the model also reads the
      // pages that did give lines, and what it finds extra is kept only if that makes the receipt add up.
      for (let i = 0; vision && i < scans.length; i++) {
        if (!askedPages.has(i) && (scans[i].items.length || scans[i].repeated)) await askModel(i);
      }
      const mergedConfirmed = confirmFees(scans.flatMap((scan, i) => mergePage(scan.items, aiPages.get(i) ?? [])));
      const merged = mergedConfirmed.items;
      if (addsUp(merged) === true && (!billShort(base) || !billShort(merged))) { items = merged; droppedFees = mergedConfirmed.dropped; }
      else if (addsUp(base) === false) itemsNote = 'Some item lines may be missing: they do not add up to the receipt subtotal.';
      else if (known('total') !== null && base.length) itemsNote = 'The item lines could not be checked against the receipt totals; some may be missing.';
    }
    // Fees the totals could not support were left out above; with nothing else said, the receipt still tells a person the lines may be incomplete.
    if (((parsed.feesWithheld || droppedFees || modelFeesLeftOut) && !items.some((it) => it.afterSubtotal) || claimsLeftOut) && !itemsNote) itemsNote = 'The item lines could not be checked against the receipt totals; some may be missing.';
    // The model never fills the card's amount or digits for a payment the built-in rules found ambiguous or not a bank card.
    if (parsed.tender === 'split' || parsed.tender === 'other' || parsed.tender === 'cash') { delete aiFields.cardCharge; delete aiFields.cardLastFour; }
    if (Object.keys(aiFields).length || items.some((it) => modelMade.has(it))) readBy = 'ollama';

    // The pictures may have changed while this read ran; a newer read is already queued for them.
    if (pageSet(sqlite, receiptId) !== pages) return;

    const values: FieldValues = {};
    for (const name of FIELD_NAMES) {
      if (parsed[name] !== null && parsed[name] !== undefined) values[name] = parsed[name];
    }
    if (parsed.isRefund) values.isRefund = true;
    // Brand and wallet are read by the built-in rules only; the model is never asked for them.
    if (parsed.cardBrand) values.cardBrand = parsed.cardBrand;
    if (parsed.wallet) values.wallet = parsed.wallet;
    if (parsed.tender) values.tender = parsed.tender;
    sqlite.transaction(() => {
      applyFields(sqlite, receiptId, values, source, parsed.confidence);
      applyFields(sqlite, receiptId, aiFields, 'ai', Object.fromEntries(Object.keys(aiFields).map((k) => [k, 0.6])));
      if (!hasTypedItems(sqlite, receiptId)) {
        if (items.length) {
          replaceItems(sqlite, receiptId, items.map((it) => (modelMade.has(it) ? { ...it, source: 'ai' as const } : it)), source);
        }
      }
    })();

    // Checked again: the first check was before the pictures were read, which can take minutes.
    // It must be the same runner that was verified first.
    const again = vision ? await verifiedVision(sqlite) : null;
    const categorizer = again && vision && again.pin?.address === vision.pin?.address && again.baseUrl === vision.baseUrl ? again : null;
    if (categorizer) {
      const rows = sqlite.prepare(
        "SELECT id, description, amount FROM receipt_items WHERE receipt_id = ? AND category_id IS NULL AND source != 'typed' ORDER BY position",
      ).all(receiptId) as { id: number; description: string; amount: number }[];
      const store = (sqlite.prepare('SELECT store_name FROM receipts WHERE id = ?').get(receiptId) as { store_name: string | null }).store_name;
      const picks = await categorizeItems(sqlite, categorizer, store, rows.map((r) => ({ key: r.id, ...r })));
      if (pageSet(sqlite, receiptId) !== pages) return;
      const update = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'ai' WHERE id = ?");
      for (const [itemId, categoryId] of picks) update.run(categoryId, itemId);
    }

    const stored = sqlite.prepare('SELECT total, card_charge, tender FROM receipts WHERE id = ?').get(receiptId) as { total: number | null; card_charge: number | null; tender: string | null };
    // A card payment, or a tender that says why a person must pick, is enough without a purchase total.
    if (stored.total !== null || stored.card_charge !== null || stored.tender !== null) set('read', itemsNote, readBy);
    else set('unreadable', files.length ? 'Could not find a total on this receipt.' : 'No picture was found for this receipt.', readBy);
    // Receipts attach only when a person picks the charge; this refreshes what a picked receipt's
    // number taught after a reread, and the inbox then shows the likely charge under Needs you.
    receiptChangedQuietly(sqlite, receiptId);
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
