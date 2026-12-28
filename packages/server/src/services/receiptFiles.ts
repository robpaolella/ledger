import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import sharp from 'sharp';
import heicConvert from 'heic-convert';
import { getResolvedPDFJS } from 'unpdf';
import decodeHeic from 'heic-decode';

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
/** Decoder guard against a small file that expands to a huge bitmap. */
const MAX_PIXELS = 100_000_000;
/** A receipt PDF is a few pages; more than this is not a receipt. */
const MAX_PDF_PAGES = 30;
const PDF_CHECK_MS = 10_000;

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

/** The picture size a HEIC declares, read by the decoder's parser without unpacking any pixels. */
async function heicPixels(buf: Buffer): Promise<number> {
  const images = await decodeHeic.all({ buffer: buf });
  try { return images[0] ? images[0].width * images[0].height : 0; } finally { images.dispose(); }
}

/**
 * Open a PDF so that giving up is possible at any moment: the loading task exists before the
 * document does, and destroying it stops the work either way.
 */
export async function openPdf(bytes: Buffer): Promise<{ stop: () => Promise<void>; document: Promise<PDFDocumentProxy> }> {
  const { getDocument } = await getResolvedPDFJS();
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, useWasm: false });
  let stopped: Promise<void> | undefined;
  return { stop: () => (stopped ??= task.destroy()), document: task.promise };
}
type PDFDocumentProxy = Awaited<ReturnType<Awaited<ReturnType<typeof getResolvedPDFJS>>['getDocument']>['promise']>;

/** A PDF must open as a document with a sensible page count, within bounded time, before it is kept. */
async function checkPdf(pdf: Buffer): Promise<void> {
  const refuse = () => new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable PDF.');
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => Promise<void>) | undefined;
  try {
    const opened = await openPdf(pdf);
    stop = opened.stop;
    opened.document.catch(() => undefined); // a rejection after we gave up is expected
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), PDF_CHECK_MS); });
    const doc = await Promise.race([opened.document, timeout]);
    const pages = doc.numPages;
    if (!(pages >= 1 && pages <= MAX_PDF_PAGES)) throw refuse();
  } catch (err) {
    throw err instanceof ReceiptFileError ? err : refuse();
  } finally {
    clearTimeout(timer);
    await stop?.().catch(() => undefined);
  }
}

export const fingerprint = (buf: Buffer): string => crypto.createHash('sha256').update(buf).digest('hex');

/** Decode a photo, drop its metadata (GPS, device, time) and make the reduced copy. */
async function preparePhoto(input: Buffer, kind: Exclude<ReceiptKind, 'pdf'>): Promise<Omit<PreparedFile, 'sha256' | 'kind'>> {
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
    try {
      if (await heicPixels(upload) > MAX_PIXELS) throw new ReceiptFileError('unreadable', 'That picture is too large to read.');
      photo = Buffer.from(await heicConvert({ buffer: upload, format: 'JPEG', quality: 0.92 }));
    } catch (err) {
      throw err instanceof ReceiptFileError ? err : new ReceiptFileError('unreadable', 'That file looks damaged or is not a readable picture.');
    }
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

/**
 * Write a prepared file. Already-present bytes are left alone: the name is the content. Each
 * file lands whole or not at all, and a failure removes the temporary file this call made.
 */
export function writeReceiptFile(root: string, p: PreparedFile): void {
  const target = receiptFilePath(root, p.sha256, p.kind, 'original');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const put = (file: string, data: Buffer) => {
    const partial = `${file}.${process.pid}.partial`;
    try {
      fs.writeFileSync(partial, data, { mode: 0o600 });
      fs.renameSync(partial, file);
    } catch (err) {
      fs.rmSync(partial, { force: true });
      throw err;
    }
  };
  put(target, p.stored);
  if (p.preview) put(receiptFilePath(root, p.sha256, p.kind, 'preview'), p.preview);
}

/** Remove a file and its reduced copy. One that is already gone is fine; any other failure is thrown. */
export function removeReceiptFile(root: string, sha256: string, kind: ReceiptKind): void {
  for (const variant of ['original', 'preview'] as const) {
    try { fs.unlinkSync(receiptFilePath(root, sha256, kind, variant)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/**
 * The file to serve or read, or null when it is not there as an ordinary file (for example after
 * a restore without pictures). A link or special file is treated as missing, as backups refuse it.
 */
export function openReceiptFile(root: string, sha256: string, kind: ReceiptKind, variant: 'original' | 'preview', hasPreview: boolean): string | null {
  const use = variant === 'preview' && hasPreview ? 'preview' : 'original';
  const p = receiptFilePath(root, sha256, kind, use);
  try {
    if (!fs.lstatSync(path.dirname(p)).isDirectory() || !fs.lstatSync(p).isFile()) return null;
  } catch { return null; }
  return p;
}
