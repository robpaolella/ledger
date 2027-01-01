import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { Sandbox } from './receiptSandbox.js';

/**
 * Receipt pictures live in `<data folder>/receipts`, beside the database and never under
 * /uploads (which is served without sign-in). Each file is stored once, named by the
 * SHA-256 of the bytes that were uploaded, and is only reachable through the signed-in
 * receipt routes.
 *
 * This module knows nothing about the database or where the data folder is: callers pass the
 * receipts folder (`root`), so the demo seed can use it too. services/receiptStorage.ts binds it.
 */

/** Largest single file accepted; a phone photo is a few MB, a scanned PDF a bit more. */
export const MAX_RECEIPT_FILE_BYTES = 15 * 1024 * 1024;
/** Longest edge of the reduced copy kept for the viewer and the reader. */
const PREVIEW_EDGE = 1600;
/** Decoder guard against a small file that expands to a huge bitmap: a bit above the largest phone mode (a 48 MP HEIC is stored as a JPEG of that size). */
const MAX_PIXELS = 64_000_000;
/** A receipt PDF is a few pages; more than this is not a receipt. */
const MAX_PDF_PAGES = 30;
const PDF_CHECK_MS = 10_000;
/** A HEIC unpacks to a bitmap of about four bytes a pixel plus the decoder's working copies; 48 MP is the largest phone mode. */
const MAX_HEIC_PIXELS = 48_000_000;
const HEIC_CONVERT_MS = 30_000;

export type ReceiptKind = 'jpeg' | 'png' | 'webp' | 'pdf';
export type SniffedKind = ReceiptKind | 'heic';

export class ReceiptFileError extends Error {
  constructor(public readonly code: 'empty' | 'too_large' | 'unsupported' | 'unreadable', message: string) {
    super(message);
  }
}

const EXT: Record<ReceiptKind, string> = { jpeg: 'jpg', png: 'png', webp: 'webp', pdf: 'pdf' };
export const CONTENT_TYPE: Record<ReceiptKind, string> = {
  jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf',
};

// ISO base media brands that carry HEIC/HEIF photos (iPhone, recent Android).
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs', 'mif1', 'msf1']);

/** What the bytes are, from their contents; the file name and declared type are never consulted. */
export function sniffKind(buf: Buffer): SniffedKind | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buf.toString('ascii', 8, 12))) return 'heic';
  // Viewers accept the header anywhere in the first KiB.
  if (buf.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  return null;
}

export interface PreparedFile {
  /** Fingerprint of the uploaded bytes: the duplicate check and the file's name. */
  sha256: string;
  kind: ReceiptKind;
  /** What is kept: the original PDF, or the photo re-encoded without its metadata. */
  stored: Buffer;
  /** Reduced readable copy of a photo; null for a PDF. */
  preview: Buffer | null;
  width: number | null;
  height: number | null;
}

/**
 * Decoding untrusted files is the heaviest work Ledger does (a 48 MP photo is about 200 MB as a
 * bitmap, a HEIC conversion up to a gigabyte), and uploads arrive side by side. Every decode,
 * PDF check and HEIC conversion therefore takes its turn here, one at a time across all requests,
 * so the worst case is one decode alongside the reader, not several.
 * Parsing and HEIC decoding run in a child process that is killed when it overruns.
 */
let turn: Promise<unknown> = Promise.resolve();
function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const result = turn.then(work, work);
  turn = result.catch(() => undefined);
  return result;
}
function inSandbox<T>(op: string, payload: unknown, ms: number): Promise<T> {
  return exclusively(async () => {
    const box = new Sandbox();
    try { return await box.call<T>(op, payload, ms); } finally { box.kill(); }
  });
}

/** A PDF must open as a document with a sensible page count, within bounded time, before it is kept. */
async function checkPdf(pdf: Buffer): Promise<void> {
  let pages: number;
  try { ({ pages } = await inSandbox<{ pages: number }>('pdf', { data: pdf, text: false }, PDF_CHECK_MS)); } catch {
    throw new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable PDF.');
  }
  if (!(pages >= 1 && pages <= MAX_PDF_PAGES)) throw new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable PDF.');
}

export const fingerprint = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

/** Decode a photo, drop its metadata (GPS, device, time) and make the reduced copy. */
function preparePhoto(input: Buffer, kind: Exclude<ReceiptKind, 'pdf'>): Promise<Omit<PreparedFile, 'sha256' | 'kind'>> {
  return exclusively(async () => {
  try {
    // sharp writes no metadata unless asked, so GPS EXIF is gone from both copies.
    // rotate() bakes the camera orientation in before that tag is dropped.
    const base = () => sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
    const stored = await (
      kind === 'jpeg' ? base().jpeg({ quality: 92 }) :
      kind === 'png' ? base().png() :
      base().webp({ quality: 92 })
    ).keepIccProfile().toBuffer({ resolveWithObject: true });
    const preview = await base()
      .resize({ width: PREVIEW_EDGE, height: PREVIEW_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 }).toBuffer();
    return { stored: stored.data, preview, width: stored.info.width, height: stored.info.height };
  } catch {
    throw new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable picture.');
  }
  });
}

/** Validate by contents and size, then produce what will be stored. Throws ReceiptFileError. */
export async function prepareFile(upload: Buffer): Promise<PreparedFile> {
  if (upload.length === 0) throw new ReceiptFileError('empty', 'That file is empty.');
  if (upload.length > MAX_RECEIPT_FILE_BYTES) {
    throw new ReceiptFileError('too_large', `Files can be up to ${MAX_RECEIPT_FILE_BYTES / 1024 / 1024} MB.`);
  }
  const sniffed = sniffKind(upload);
  if (!sniffed) throw new ReceiptFileError('unsupported', 'Use a JPEG, PNG, WebP, HEIC or PDF file.');
  const sha256 = fingerprint(upload);
  if (sniffed === 'pdf') {
    await checkPdf(upload);
    return { sha256, kind: 'pdf', stored: upload, preview: null, width: null, height: null };
  }
  let photo = upload;
  let kind: Exclude<ReceiptKind, 'pdf'>;
  if (sniffed === 'heic') {
    // Browsers cannot show HEIC and stripping its location data in place is not possible,
    // so it is kept as a JPEG.
    let converted: { tooLarge?: boolean; jpeg?: Uint8Array };
    try {
      converted = await inSandbox('heic', { data: upload, maxPixels: MAX_HEIC_PIXELS, quality: 0.92 }, HEIC_CONVERT_MS);
    } catch {
      throw new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable picture.');
    }
    if (converted.tooLarge || !converted.jpeg) throw new ReceiptFileError('unreadable', 'That picture is too large to read.');
    photo = Buffer.from(converted.jpeg);
    kind = 'jpeg';
  } else {
    kind = sniffed;
  }
  return { sha256, kind, ...(await preparePhoto(photo, kind)) };
}

/** Where a stored file lives. `sha256` is hex from our own database, but the shape is checked anyway. */
export function receiptFilePath(root: string, sha256: string, kind: ReceiptKind, variant: 'original' | 'preview'): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Bad receipt fingerprint');
  const name = variant === 'preview' ? `${sha256}.preview.jpg` : `${sha256}.${EXT[kind]}`;
  return path.join(root, sha256.slice(0, 2), name);
}

/** The one policy for runtime files: the receipts folder and the shard folder are real folders, not links. */
function assertOrdinaryDirs(root: string, file: string): void {
  for (const dir of [root, path.dirname(file)]) {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Receipt folder is not an ordinary folder: ${dir}`);
  }
}

/** Create the receipts folder and the file's shard folder if missing; both must be real folders, never links, before anything is written. */
function ensureOrdinaryDirs(root: string, file: string): void {
  for (const dir of [root, path.dirname(file)]) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(dir); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      fs.mkdirSync(dir, { mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
    if (!stat.isDirectory()) throw new Error(`Receipt folder is not an ordinary folder: ${dir}`);
  }
}

/**
 * Write a prepared file and return the paths this call created. Bytes already present are left
 * alone (the name is the content), and a file is never replaced. Each file lands whole or not at
 * all; a failure removes what this call made and nothing else.
 */
export function writeReceiptFile(root: string, p: PreparedFile): string[] {
  const target = receiptFilePath(root, p.sha256, p.kind, 'original');
  ensureOrdinaryDirs(root, target);
  const created: string[] = [];
  const put = (file: string, data: Buffer) => {
    try {
      if (fs.lstatSync(file).isFile()) return;
      throw new Error(`Receipt file is not an ordinary file: ${file}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const partial = `${file}.${process.pid}.partial`;
    try {
      fs.writeFileSync(partial, data, { mode: 0o600 });
      fs.linkSync(partial, file); // fails if the name appeared meanwhile, so nothing is ever replaced
      created.push(file);
    } finally {
      fs.rmSync(partial, { force: true });
    }
  };
  try {
    put(target, p.stored);
    if (p.preview) put(receiptFilePath(root, p.sha256, p.kind, 'preview'), p.preview);
  } catch (err) {
    discardCreated(created);
    throw err;
  }
  return created;
}

/** Undo a write: remove the files that write created (never anything else at those names). */
export function discardCreated(created: string[]): void {
  for (const file of created) {
    try { if (fs.lstatSync(file).isFile()) fs.unlinkSync(file); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/**
 * Take files out of place without destroying them yet, so a deletion can still be undone if
 * something later in it fails: `rollback` puts every one back, `commit` removes them for good.
 * A failure while staging puts back what was already moved and throws.
 */
export function stageRemoval(root: string, files: { sha256: string; kind: ReceiptKind }[]): { commit: () => void; rollback: () => void } {
  const moved: { from: string; to: string }[] = [];
  const rollback = () => { for (const m of moved.splice(0).reverse()) fs.renameSync(m.to, m.from); };
  try {
    for (const f of files) {
      for (const variant of ['original', 'preview'] as const) {
        const from = receiptFilePath(root, f.sha256, f.kind, variant);
        const to = `${from}.${process.pid}.removing.partial`;
        try {
          assertOrdinaryDirs(root, from);
          if (!fs.lstatSync(from).isFile()) throw new Error(`Receipt file is not an ordinary file: ${from}`);
          fs.renameSync(from, to);
          moved.push({ from, to });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
    }
  } catch (err) {
    rollback();
    throw err;
  }
  return {
    rollback,
    // Called after the database change committed: the files are already out of reach, and one that cannot be unlinked now is only an unused temporary name.
    commit: () => {
      for (const m of moved.splice(0)) {
        try { fs.rmSync(m.to, { force: true }); } catch (err) { console.error('Removing a set-aside receipt file failed:', err); }
      }
    },
  };
}

/**
 * The file to serve or read, or null when it is not there as an ordinary file (for example after
 * a restore without pictures). A link or special file is treated as missing, as backups refuse it.
 */
export function openReceiptFile(root: string, sha256: string, kind: ReceiptKind, variant: 'original' | 'preview', hasPreview: boolean): string | null {
  const use = variant === 'preview' && hasPreview ? 'preview' : 'original';
  const p = receiptFilePath(root, sha256, kind, use);
  try {
    assertOrdinaryDirs(root, p);
    if (!fs.lstatSync(p).isFile()) return null;
  } catch { return null; }
  return p;
}

/**
 * Run once at startup, before any request: finish what an interrupted write or deletion left in
 * the receipts folder. A file set aside for deletion goes back when a receipt still refers to
 * it (the database change never committed) and is removed otherwise (it did, but the removal
 * did not finish); a half-written file is removed. A finished file no receipt refers to is only
 * listed, never deleted: it may be an upload that stopped before saving its row, or a picture a
 * restored older database no longer names, and nothing here can tell them apart.
 */
export function recoverStagedFiles(root: string, isReferenced: (sha256: string) => boolean): { restored: number; removed: number; strays: string[] } {
  const out = { restored: 0, removed: 0, strays: [] as string[] };
  let shards: string[];
  try { assertOrdinaryDirs(root, path.join(root, 'x')); shards = fs.readdirSync(root); } catch { return out; }
  for (const shard of shards) {
    const dir = path.join(root, shard);
    try { if (!/^[0-9a-f]{2}$/.test(shard) || !fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const removing = name.match(/^([0-9a-f]{64}\.(?:jpg|png|webp|pdf|preview\.jpg))\.\d+\.removing\.partial$/);
      try {
        if (!fs.lstatSync(file).isFile()) continue;
        if (removing) {
          const original = path.join(dir, removing[1]);
          if (isReferenced(removing[1].slice(0, 64)) && !fs.existsSync(original)) { fs.renameSync(file, original); out.restored++; continue; }
          fs.rmSync(file); out.removed++;
        } else if (name.endsWith('.partial')) { fs.rmSync(file); out.removed++; }
        else if (/^[0-9a-f]{64}\.(?:jpg|png|webp|pdf|preview\.jpg)$/.test(name) && !isReferenced(name.slice(0, 64))) out.strays.push(path.join(shard, name));
      } catch (err) { console.error('Receipt file recovery failed for', file, err); }
    }
  }
  return out;
}
