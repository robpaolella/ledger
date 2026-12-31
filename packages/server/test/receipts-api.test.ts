import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Intent (LEDG-41, receipt-storage): receipts are stored privately beside the database, served only
// to signed-in people, accepted by contents, stored once per fingerprint, read in the background by
// the built-in reader, and changed only by people with the right permission. Runs the real routes,
// real auth middleware, real sharp/Tesseract on a scratch database; data/ is never opened.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-api-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipts-test-secret';

const FIX = path.join(__dirname, 'fixtures/receipts');
const fixture = (name: string) => fs.readFileSync(path.join(FIX, name));

let sqlite: Database.Database;
let server: Server;
let base = '';
let waitForReads: () => Promise<void>;
let setConfig: (db: Database.Database, k: string, v: string) => void;
const users: Record<string, number> = {};
const tokens: Record<string, string> = {};

interface Detail {
  id: number; state: string; readStatus: string; readError: string | null; reader: string | null; storeName: string | null; purchaseDate: string | null;
  total: number | null; subtotal: number | null; tax: number | null; cardCharge: number | null; cardLastFour: string | null;
  files: { id: number; page: number; kind: string; missing: boolean; hasPreview: boolean; width: number | null; height: number | null }[];
  items: { description: string; amount: number; taxed: boolean | null; categoryId: number | null; categorySource: string | null; source: string; afterSubtotal: boolean }[];
  fields: Record<string, { source: string }>;
  match: unknown;
}
interface Refusal { name: string; code: string; existingReceiptId?: number }
type Json = { data: Detail & { receipts: Detail[]; refused: Refusal[]; visionModel: string | null }; error?: string; refused: Refusal[]; requiredPermission?: string };
async function call(who: string | null, method: string, url: string, body?: unknown): Promise<{ status: number; body: Json; res: Response }> {
  const res = await fetch(base + url, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = {} as Json;
  try { parsed = JSON.parse(text); } catch { /* binary */ }
  return { status: res.status, body: parsed, res };
}

async function post(who: string | null, files: { name: string; data: Buffer }[], url = '/api/receipts', fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const f of files) form.append('files', new Blob([new Uint8Array(f.data)]), f.name);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(base + url, { method: 'POST', headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {}, body: form });
  return { status: res.status, body: (await res.json()) as Json };
}

/** A synthetic photo with GPS coordinates in its metadata, larger than the reduced copy. */
async function photoWithGps(seed = 1): Promise<Buffer> {
  return sharp({ create: { width: 2400, height: 1800, channels: 3, background: { r: 20 + seed, g: 120, b: 200 } } })
    .composite([{ input: Buffer.from(`<svg width="600" height="200" xmlns="http://www.w3.org/2000/svg"><text x="10" y="120" font-size="90">R${seed}</text></svg>`), left: 100, top: 100 }])
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '37/1 46/1 30/1', GPSLongitudeRef: 'W', GPSLongitude: '122/1 25/1 9/1' } })
    .jpeg().toBuffer();
}

/** A one-page text PDF holding the given lines. */
function textPdf(lines: string[]): Buffer {
  const stream = `BT /F1 11 Tf 12 380 Td 13 TL ${lines.map((l) => `(${l}) Tj T*`).join(' ')} ET`;
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Courier>>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

const receiptsRoot = () => path.join(scratch, 'receipts');
const filesOnDisk = (): string[] => (fs.existsSync(receiptsRoot()) ? fs.readdirSync(receiptsRoot(), { recursive: true }).map(String).filter((f) => /\.[a-z]+$/.test(f)) : []);

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  const { runMigrations } = await import('../src/db/migrate.js');
  runMigrations(sqlite);
  ({ receiptQueueIdle: waitForReads } = await import('../src/services/receiptReader.js'));
  ({ setConfig } = await import('../src/services/appConfig.js'));
  const { uploadsDir } = await import('../src/services/uploads.js');
  const { authenticate } = await import('../src/middleware/auth.js');
  const { getJwtSecret } = await import('../src/utils/jwt.js');

  const addUser = sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES (?, 'x', ?, ?)");
  const grant = sqlite.prepare('INSERT INTO user_permissions (user_id, permission, granted) VALUES (?, ?, 1)');
  const roles: [string, string, string[]][] = [
    ['owner', 'owner', []], ['editor', 'member', ['transactions.edit']], ['editor2', 'member', ['transactions.edit']],
    ['viewer', 'member', []], ['delOnly', 'member', ['transactions.delete']], ['deleter', 'member', ['transactions.edit', 'transactions.delete']], ['admin', 'admin', []],
  ];
  for (const [name, role, perms] of roles) {
    users[name] = Number(addUser.run(name, name, role).lastInsertRowid);
    for (const p of perms) grant.run(users[name], p);
    tokens[name] = jwt.sign({ userId: users[name], username: name, displayName: name, role }, getJwtSecret(), { expiresIn: '1h' });
  }

  const app = express();
  app.use(express.json());
  app.use('/api', authenticate);
  app.use('/api/receipts', (await import('../src/routes/receipts.js')).default);
  app.use('/uploads', express.static(uploadsDir));
  app.use((await import('../src/middleware/errorHandler.js')).errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  const { stopOcrWorker } = await import('../src/services/receiptReader.js');
  stopOcrWorker();
  fs.rmSync(scratch, { recursive: true, force: true });
});

// Lets one test hold file preparation open to see what a disconnected phone leaves behind.
vi.setConfig({ testTimeout: 60_000 }); // real decoding of near-limit files, in a child process, on a loaded machine
const prep = vi.hoisted(() => ({ hold: null as Promise<void> | null, started: 0 }));
vi.mock('../src/services/receiptStorage.js', async (original) => {
  const real = await original<typeof import('../src/services/receiptStorage.js')>();
  return {
    ...real,
    prepareFile: async (bytes: Buffer) => {
      if (prep.hold) { prep.started++; await prep.hold; }
      return real.prepareFile(bytes);
    },
  };
});

describe('private storage', () => {
  it('keeps a photo beside the database by fingerprint, without its GPS data, and serves it only with a token', async () => {
    const input = await photoWithGps(1);
    expect((await sharp(input).metadata()).exif).toBeDefined(); // the test photo really carries location data
    const up = await post('editor', [{ name: 'IMG_0001.jpg', data: input }]);
    expect(up.status).toBe(201);
    const receipt = up.body.data.receipts[0];
    const file = receipt.files[0];
    expect(file).toMatchObject({ kind: 'jpeg', hasPreview: true, missing: false, width: 2400, height: 1800 });

    const onDisk = filesOnDisk();
    expect(onDisk.some((f) => f.endsWith('.jpg') && !f.endsWith('.preview.jpg'))).toBe(true);
    expect(onDisk.some((f) => f.endsWith('.preview.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(scratch, 'uploads')) ? fs.readdirSync(path.join(scratch, 'uploads')) : []).toEqual([]);

    const original = await call('viewer', 'GET', `/api/receipts/${receipt.id}/files/${file.id}`);
    expect(original.status).toBe(200);
    expect(original.res.headers.get('content-type')).toBe('image/jpeg');
    expect(original.res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(original.res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(original.res.headers.get('cache-control')).toBe('private, no-store');
    // Stored bytes carry no metadata; the upload did.
    const stored = fs.readFileSync(path.join(receiptsRoot(), onDisk.find((f) => f.endsWith('.jpg') && !f.endsWith('.preview.jpg'))!));
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
    expect(stored.includes(Buffer.from('Exif'))).toBe(false);

    const preview = await fetch(`${base}/api/receipts/${receipt.id}/files/${file.id}?size=preview`, { headers: { Authorization: `Bearer ${tokens.viewer}` } });
    const previewMeta = await sharp(Buffer.from(await preview.arrayBuffer())).metadata();
    expect(Math.max(previewMeta.width!, previewMeta.height!)).toBe(1600);
  });

  it('refuses the picture without a token, and the public uploads folder never serves it', async () => {
    const id = (sqlite.prepare('SELECT receipt_id AS id, id AS fid, sha256 FROM receipt_files LIMIT 1').get() as { id: number; fid: number; sha256: string });
    expect((await call(null, 'GET', `/api/receipts/${id.id}/files/${id.fid}`)).status).toBe(401);
    expect((await call(null, 'GET', `/api/receipts/${id.id}`)).status).toBe(401);
    expect((await call('viewer', 'GET', `/uploads/${id.sha256}.jpg`)).status).toBe(404);
  });

  it('answers "Picture missing" instead of failing when the file is gone, as after a restore without pictures', async () => {
    const up = await post('editor', [{ name: 'a.jpg', data: await photoWithGps(7) }]);
    const r = up.body.data.receipts[0];
    const row = sqlite.prepare('SELECT sha256 FROM receipt_files WHERE receipt_id = ?').get(r.id) as { sha256: string };
    fs.rmSync(path.join(receiptsRoot(), row.sha256.slice(0, 2)), { recursive: true, force: true });
    const detail = await call('viewer', 'GET', `/api/receipts/${r.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.files[0].missing).toBe(true);
    const pic = await call('viewer', 'GET', `/api/receipts/${r.id}/files/${r.files[0].id}`);
    expect(pic.status).toBe(404);
    expect(pic.body.error).toBe('Picture missing');
    await waitForReads(); // the reader meets the missing file too and must not crash
    expect((await call('viewer', 'GET', `/api/receipts/${r.id}`)).body.data.readStatus).toBe('unreadable');
  });
});

describe('what is accepted', () => {
  it('takes PNG, WebP, HEIC (kept as JPEG) and PDF by their contents', async () => {
    const png = await sharp({ create: { width: 300, height: 500, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const webp = await sharp({ create: { width: 300, height: 500, channels: 3, background: '#eeeeee' } }).webp().toBuffer();
    const res = await post('editor', [
      { name: 'one.png', data: png }, { name: 'two.webp', data: webp },
      { name: 'three.heic', data: fixture('sample.heic') }, { name: 'four.pdf', data: textPdf(['STORE', 'TOTAL 1.00']) },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.data.refused).toEqual([]);
    // Each file is its own receipt unless combined.
    expect(res.body.data.receipts.map((r: Detail) => r.files.map((f: Detail['files'][number]) => f.kind))).toEqual([['png'], ['webp'], ['jpeg'], ['pdf']]);
    await waitForReads();
  });

  it('decides by contents, not the name: a text file called .jpg is refused', async () => {
    const res = await post('editor', [{ name: 'receipt.jpg', data: Buffer.from('this is plainly not a picture, just words') }]);
    expect(res.status).toBe(422);
    expect(res.body.refused[0]).toMatchObject({ name: 'receipt.jpg', code: 'unsupported' });
  });

  it('refuses a damaged picture and an empty file with a plain reason', async () => {
    const damaged = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
    const res = await post('editor', [{ name: 'bad.jpg', data: damaged }, { name: 'empty.png', data: Buffer.alloc(0) }]);
    expect(res.status).toBe(422);
    expect(res.body.refused.map((r) => r.code)).toEqual(['unreadable', 'empty']);
  });

  it('refuses a file over the size limit', async () => {
    const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16 * 1024 * 1024)]);
    const res = await post('editor', [{ name: 'huge.jpg', data: huge }]);
    expect(res.status).toBe(422);
    expect(res.body.refused[0]).toMatchObject({ name: 'huge.jpg', code: 'too_large' });
  });

  it('refuses only the oversized file and keeps the valid ones around it, on both upload routes', async () => {
    const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16 * 1024 * 1024)]);
    const res = await post('editor', [{ name: 'a.jpg', data: await photoWithGps(331) }, { name: 'big.jpg', data: huge }, { name: 'c.jpg', data: await photoWithGps(332) }]);
    expect(res.status).toBe(201);
    expect(res.body.data.receipts).toHaveLength(2);
    expect(res.body.data.refused.map((r) => [r.name, r.code])).toEqual([['big.jpg', 'too_large']]);
    const id = res.body.data.receipts[0].id;
    const more = await post('editor', [{ name: 'd.jpg', data: await photoWithGps(333) }, { name: 'big2.jpg', data: huge }, { name: 'e.jpg', data: await photoWithGps(334) }], `/api/receipts/${id}/files`);
    expect(more.status).toBe(201);
    expect(more.body.data.receipts[0].files).toHaveLength(3);
    expect(more.body.data.refused.map((r) => r.code)).toEqual(['too_large']);
    await waitForReads();
  });

  it('refuses the same file twice and says which receipt has it, while taking the new files in the same request', async () => {
    const photo = await photoWithGps(21);
    const first = await post('editor', [{ name: 'x.jpg', data: photo }]);
    const again = await post('editor', [{ name: 'copy.jpg', data: photo }]);
    expect(again.status).toBe(409);
    expect(again.body.refused[0]).toMatchObject({ code: 'duplicate', existingReceiptId: first.body.data.receipts[0].id });

    const mixed = await post('editor', [{ name: 'copy2.jpg', data: photo }, { name: 'new.jpg', data: await photoWithGps(22) }]);
    expect(mixed.status).toBe(201);
    expect(mixed.body.data.receipts).toHaveLength(1);
    expect(mixed.body.data.refused).toHaveLength(1);
  });

  it('keeps pages of one receipt together: combine, add a page later, remove a page', async () => {
    const combined = await post('editor', [{ name: 'p1.jpg', data: await photoWithGps(31) }, { name: 'p2.jpg', data: await photoWithGps(32) }], '/api/receipts', { combine: 'true' });
    const r = combined.body.data.receipts;
    expect(r).toHaveLength(1);
    expect(r[0].files.map((f: Detail['files'][number]) => f.page)).toEqual([0, 1]);

    const added = await post('editor', [{ name: 'p3.jpg', data: await photoWithGps(33) }], `/api/receipts/${r[0].id}/files`);
    expect(added.status).toBe(201);
    expect(added.body.data.receipts[0].files.map((f: Detail['files'][number]) => f.page)).toEqual([0, 1, 2]);

    const removed = await call('editor', 'DELETE', `/api/receipts/${r[0].id}/files/${r[0].files[0].id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.data.files).toHaveLength(2);
    await waitForReads();
  });
});

describe('who can do what', () => {
  it('lets everyone signed in view, but adding and correcting need Edit transactions', async () => {
    const up = await post('editor', [{ name: 'v.jpg', data: await photoWithGps(41) }]);
    const id = up.body.data.receipts[0].id;
    for (const who of ['viewer', 'editor2', 'owner']) expect((await call(who, 'GET', `/api/receipts/${id}`)).status).toBe(200);
    expect((await call('viewer', 'GET', '/api/receipts')).status).toBe(200);

    expect((await post('viewer', [{ name: 'n.jpg', data: await photoWithGps(42) }])).status).toBe(403);
    expect((await post(null, [{ name: 'n.jpg', data: await photoWithGps(42) }])).status).toBe(401);
    const patch = await call('viewer', 'PATCH', `/api/receipts/${id}`, { storeName: 'Nope' });
    expect(patch.status).toBe(403);
    expect(patch.body.requiredPermission).toBe('transactions.edit');
    expect((await call('viewer', 'POST', `/api/receipts/${id}/reread`)).status).toBe(403);
    await waitForReads();
  });

  it('lets the uploader delete, and anyone else only with Delete transactions', async () => {
    const up = await post('editor', [{ name: 'd.jpg', data: await photoWithGps(51) }]);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    const row = sqlite.prepare('SELECT sha256 FROM receipt_files WHERE receipt_id = ?').get(id) as { sha256: string };
    const before = filesOnDisk().length;

    expect((await call('editor2', 'DELETE', `/api/receipts/${id}`)).status).toBe(403);
    expect((await call('viewer', 'DELETE', `/api/receipts/${id}`)).status).toBe(403);
    expect((await call('editor', 'DELETE', `/api/receipts/${id}`)).status).toBe(200);
    expect(filesOnDisk().length).toBe(before - 2); // the picture and its reduced copy
    expect(fs.existsSync(path.join(receiptsRoot(), row.sha256.slice(0, 2), `${row.sha256}.jpg`))).toBe(false);
    expect((await call('owner', 'GET', `/api/receipts/${id}`)).status).toBe(404);

    const other = await post('editor', [{ name: 'd2.jpg', data: await photoWithGps(52) }]);
    await waitForReads();
    expect((await call('deleter', 'DELETE', `/api/receipts/${other.body.data.receipts[0].id}`)).status).toBe(200);
  });

  it('refuses to set a matched receipt aside, and deleting one takes its link with it', async () => {
    const up = await post('editor', [{ name: 'm.jpg', data: await photoWithGps(61) }]);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    const acct = Number(sqlite.prepare("INSERT INTO accounts (name, type, classification, owner) VALUES ('Card', 'credit', 'liquid', 'owner')").run().lastInsertRowid);
    const txn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'TARGET', 25.7)").run(acct).lastInsertRowid);
    sqlite.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, before_json) VALUES (?, ?, '{}')").run(id, txn);
    expect((await call('editor', 'PATCH', `/api/receipts/${id}`, { state: 'aside' })).status).toBe(409);
    // Deleting the transaction frees only the link: the receipt returns to the inbox.
    sqlite.prepare('DELETE FROM transactions WHERE id = ?').run(txn);
    expect((await call('owner', 'GET', `/api/receipts/${id}`)).body.data.match).toBeNull();
    expect((await call('editor', 'DELETE', `/api/receipts/${id}`)).status).toBe(200);

    // A receipt that is still matched can be deleted too; the transaction stays.
    const again = await post('editor', [{ name: 'n.jpg', data: await photoWithGps(62) }]);
    const second = again.body.data.receipts[0].id;
    await waitForReads();
    const txn2 = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'TARGET', 25.7)").run(acct).lastInsertRowid);
    sqlite.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, before_json) VALUES (?, ?, '{}')").run(second, txn2);
    expect((await call('editor', 'DELETE', `/api/receipts/${second}`)).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transactions WHERE id = ?').get(txn2)).toEqual({ n: 1 });
  });
});

describe('the built-in reader', () => {
  it('reads the synthetic Target receipt photo with no model configured', async () => {
    const up = await post('editor', [{ name: 'target.png', data: fixture('target-clean.png') }]);
    expect(['queued', 'reading']).toContain(up.body.data.receipts[0].readStatus);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({
      readStatus: 'read', reader: 'builtin', storeName: 'TARGET', purchaseDate: '2026-12-19', total: 25.7, subtotal: 24,
      tax: 1.7, cardCharge: 25.7, cardLastFour: '7733',
    });
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.amount, i.taxed, i.categoryId])).toEqual([
      ['DOVE DEO STICK', 5, true, null], ['GG SHRD CHEDDAR', 4, false, null], ['GG 2% MILK GAL', 3, false, null], ['BLD BLOCKS SET', 12, true, null],
    ]);
    expect(r.fields.total).toMatchObject({ source: 'builtin' });
  });

  it('reads the blurred, tilted photo too, and never invents card digits it could not read', async () => {
    const up = await post('editor', [{ name: 'blur.jpg', data: fixture('target-blurred.jpg') }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', storeName: 'TARGET', purchaseDate: '2026-12-19', total: 25.7 });
    expect(r.items).toHaveLength(4);
    expect([null, '7733']).toContain(r.cardLastFour);
  });

  it('reads a text PDF directly', async () => {
    const pdf = textPdf(['WALGREENS', '12/20/2026 09:10 AM', 'VITAMIN D 3 T 8.00', 'SUBTOTAL 8.00', 'TAX 0.60', 'TOTAL 8.60', 'VISA ****4242 8.60']);
    const up = await post('editor', [{ name: 'w.pdf', data: pdf }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', reader: 'pdf', storeName: 'WALGREENS', purchaseDate: '2026-12-20', total: 8.6, cardLastFour: '4242' });
    expect(r.fields.total.source).toBe('pdf');
  });

  it('reads again, after a restart, a receipt that was still queued or mid-read when the server stopped', async () => {
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 3, background: '#ffffff' }).png().toBuffer();
    const up = await post('editor', [{ name: 'restart.png', data: copy }]);
    await waitForReads();
    const id = up.body.data.receipts[0].id;
    sqlite.prepare("UPDATE receipts SET read_status = 'reading', total = NULL, store_name = NULL WHERE id = ?").run(id);
    (await import('../src/services/receiptReader.js')).resumeReceiptReads(sqlite);
    await waitForReads();
    expect((await call('viewer', 'GET', `/api/receipts/${id}`)).body.data).toMatchObject({ readStatus: 'read', total: 25.7, storeName: 'TARGET' });
  });

  it('marks a picture with no receipt on it unreadable, lets a person type the details, and keeps them through a reread', async () => {
    const blank = await sharp({ create: { width: 800, height: 1000, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const up = await post('editor', [{ name: 'blank.png', data: blank }]);
    await waitForReads();
    const id = up.body.data.receipts[0].id;
    expect((await call('viewer', 'GET', `/api/receipts/${id}`)).body.data).toMatchObject({ readStatus: 'unreadable', total: null });

    const typed = await call('editor', 'PATCH', `/api/receipts/${id}`, { storeName: 'Corner Hardware', purchaseDate: '2026-12-21', total: 42.5, cardLastFour: '9001' });
    expect(typed.body.data).toMatchObject({ readStatus: 'typed', storeName: 'Corner Hardware', total: 42.5, cardLastFour: '9001' });
    expect(typed.body.data.fields.total.source).toBe('typed');

    await call('editor', 'POST', `/api/receipts/${id}/reread`);
    await waitForReads();
    expect((await call('viewer', 'GET', `/api/receipts/${id}`)).body.data).toMatchObject({ storeName: 'Corner Hardware', total: 42.5, cardLastFour: '9001' });
  });

  it('does not let a reread replace a corrected total or corrected items on a real receipt', async () => {
    const up = await post('editor', [{ name: 'target2.png', data: fixture('target-clean.png').subarray(0, fixture('target-clean.png').length) }]);
    // The same bytes were uploaded earlier, so it is a duplicate: use a re-encoded copy for a distinct receipt.
    expect(up.status).toBe(409);
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 6, background: '#ffffff' }).png().toBuffer();
    const second = await post('editor', [{ name: 'target3.png', data: copy }]);
    await waitForReads();
    const id = second.body.data.receipts[0].id;
    sqlite.prepare("UPDATE receipts SET store_name = 'STALE NAME' WHERE id = ?").run(id);
    await call('editor', 'PATCH', `/api/receipts/${id}`, { total: 26, items: [{ description: 'Everything', amount: 26, taxed: null }] });
    await call('editor', 'POST', `/api/receipts/${id}/reread`);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${id}`)).body.data;
    expect(r.total).toBe(26);
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['Everything']);
    expect(r.storeName).toBe('TARGET'); // an untouched field is refreshed by the reader: STALE NAME was put there above
  });
});

describe('typed corrections', () => {
  it('rejects values that are not what the field holds', async () => {
    const up = await post('editor', [{ name: 'c.jpg', data: await photoWithGps(71) }]);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    for (const bad of [{ total: 'lots' }, { purchaseDate: '12/19/2026' }, { cardLastFour: '77' }, { state: 'gone' }, { items: [{ description: '', amount: 1 }] }, { items: [{ description: 'x', amount: 1, categoryId: 99999 }] }]) {
      expect((await call('editor', 'PATCH', `/api/receipts/${id}`, bad)).status).toBe(400);
    }
  });

  it('sets a receipt aside or marks it paid in cash, and brings it back', async () => {
    const up = await post('editor', [{ name: 'e.jpg', data: await photoWithGps(81) }]);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    expect((await call('editor', 'PATCH', `/api/receipts/${id}`, { state: 'aside' })).body.data.state).toBe('aside');
    expect(((await call('viewer', 'GET', '/api/receipts?state=aside')).body.data as unknown as Detail[]).map((r) => r.id)).toContain(id);
    expect((await call('editor', 'PATCH', `/api/receipts/${id}`, { state: 'open' })).body.data.state).toBe('open');
  });
});

describe('local-only model', () => {
  it.each([
    ['http://localhost:11434', true], ['http://127.0.0.1:11434', true], ['http://192.168.1.20:11434', true], ['http://10.0.0.5:11434', true],
    ['http://172.20.0.2:11434', true], ['http://ollama:11434', true], ['http://host.docker.internal:11434', true], ['http://gpu-box.local:11434', true],
    ['https://api.openai.com', false], ['http://8.8.8.8:11434', false], ['http://172.32.0.1', false], ['https://ollama.com', false],
    ['http://user:pass@localhost:11434', false], ['ftp://localhost', false], ['not a url', false],
  ])('treats %s as local: %s', async (url, local) => {
    const { isLocalEndpoint } = await import('../src/services/receiptAi.js');
    expect(isLocalEndpoint(url)).toBe(local);
  });
});

describe('optional local vision model', () => {
  let ollama: Server;
  type Reply = { status: number; content?: string };
  let replies: ((body: { messages: { content: string; images?: string[] }[] }) => Reply)[] = [];
  const asked: unknown[] = [];
  let tagRequests = 0;
  // What the stand-in service says it runs; a hosted model is listed with a remote host.
  let installed: Record<string, unknown>[] = [{ name: 'qwen2.5vl:7b', model: 'qwen2.5vl:7b' }];
  // What it says about forwarding to its hosted service (status 404: an older server that cannot say).
  let cloud: { status: number; body?: unknown } = { status: 200, body: { cloud: { disabled: true, source: 'env' } } };
  beforeAll(async () => {
    ollama = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/status') {
        res.statusCode = cloud.status;
        res.end(JSON.stringify(cloud.body ?? {}));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/tags') {
        tagRequests++;
        res.end(JSON.stringify({ models: installed }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        asked.push(body);
        const reply = (replies.shift() ?? ((): Reply => ({ status: 500 })))(body);
        res.statusCode = reply.status;
        res.end(JSON.stringify({ message: { content: reply.content ?? '' } }));
      });
    }).listen(0);
    await new Promise((r) => ollama.once('listening', r));
    setConfig(sqlite, 'llm.base_url', `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
  });
  afterAll(() => { ollama.close(); });
  afterEach(() => {
    installed = [{ name: 'qwen2.5vl:7b', model: 'qwen2.5vl:7b' }];
    cloud = { status: 200, body: { cloud: { disabled: true, source: 'env' } } };
  });

  it('only the owner or an admin chooses the model', async () => {
    expect((await call('editor', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' })).status).toBe(403);
    expect((await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' })).body.data.visionModel).toBe('qwen2.5vl:7b');
  });

  it('adds item categories the household really has, marked AI, and ignores an invented category id', async () => {
    const groceries = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Food', 'Groceries', 'Food: Groceries', 'expense')").run().lastInsertRowid);
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 9, background: '#ffffff' }).png().toBuffer();
    replies = [(body) => {
      const itemSection = String(body.messages[1].content).split('Items:\n')[1];
      const itemKeys = [...itemSection.matchAll(/^(\d+): /gm)].map((m) => Number(m[1]));
      return { status: 200, content: JSON.stringify({ results: [{ key: itemKeys[1], categoryId: groceries }, { key: itemKeys[2], categoryId: 424242 }] }) };
    }];
    const up = await post('editor', [{ name: 't.png', data: copy }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.readStatus).toBe('read');
    expect(r.items.map((i: Detail['items'][number]) => [i.categoryId, i.categorySource])).toEqual([[null, null], [groceries, 'ai'], [null, null], [null, null]]);
  });

  it('takes an item the store already has a category for from memory and sends the model only the rest, with the household\'s past corrections', async () => {
    const supplies = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Home', 'Supplies', 'Home: Supplies', 'expense')").run().lastInsertRowid);
    const toys = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Kids', 'Toys', 'Kids: Toys', 'expense')").run().lastInsertRowid);
    sqlite.prepare("INSERT OR REPLACE INTO receipt_item_memory (store_key, item_key, category_id) VALUES ('target', 'dove deo stick', ?)").run(supplies);
    sqlite.prepare("INSERT INTO category_feedback (transaction_id, description, amount, corrected_category_id, kind) VALUES (NULL, 'PAST BOARD GAME', 9.99, ?, 'correction')").run(toys);
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 15, background: '#ffffff' }).png().toBuffer();
    let prompt = '';
    replies = [(body) => { prompt = String(body.messages[1].content); return { status: 200, content: '{"results":[]}' }; }];
    const up = await post('editor', [{ name: 'memory.png', data: copy }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(prompt.split('Items:\n')[1]).not.toContain('DOVE DEO STICK');
    expect(prompt.split('Items:\n')[1]).toContain('BLD BLOCKS SET');
    expect(prompt).toContain('PAST BOARD GAME');
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.categoryId, i.categorySource])[0]).toEqual(['DOVE DEO STICK', supplies, 'remembered']);
    sqlite.prepare("DELETE FROM receipt_item_memory WHERE store_key = 'target'").run();
  });

  it('reads a complete bill with its fee below the subtotal without a missing-lines warning, keeps the fee out of the categorization request and shares it like tax', async () => {
    const supplies = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Home', 'Cleaning', 'Home: Cleaning', 'expense')").run().lastInsertRowid);
    const food = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Food', 'Pantry', 'Food: Pantry', 'expense')").run().lastInsertRowid);
    sqlite.prepare("INSERT OR REPLACE INTO receipt_item_memory (store_key, item_key, category_id) VALUES ('fee mart', 'deodorant', ?)").run(supplies);
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' });
    let prompt = '';
    replies = [(body) => { prompt = String(body.messages[1].content); return { status: 200, content: '{"results":[]}' }; }];
    const pdf = textPdf(['FEE MART', '12/18/2026 09:10 AM', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 26.00', 'VISA ****4242 26.00']);
    const up = await post('editor', [{ name: 'fee.pdf', data: pdf }]);
    await waitForReads();
    const id = up.body.data.receipts[0].id;
    const r = (await call('viewer', 'GET', `/api/receipts/${id}`)).body.data;
    expect(r.readError).toBeNull();
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.amount])).toEqual([['DEODORANT', 5], ['GROCERIES BAG', 15], ['SERVICE FEE', 4]]);
    expect(prompt.split('Items:\n')[1]).toContain('GROCERIES BAG');
    expect(prompt.split('Items:\n')[1]).not.toContain('SERVICE FEE');
    const bag = (r.items as (Detail['items'][number] & { id: number })[]).find((i) => i.description === 'GROCERIES BAG')!;
    expect((await call('editor', 'PUT', `/api/receipts/${id}/items/${bag.id}/category`, { categoryId: food })).status).toBe(200);
    const acct = Number(sqlite.prepare("INSERT INTO accounts (name, type, classification, owner) VALUES ('Fee Card', 'credit', 'liquid', 'owner')").run().lastInsertRowid);
    const txn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 29)").run(acct).lastInsertRowid);
    expect((await call('editor', 'POST', `/api/receipts/${id}/match`, { transactionId: txn })).status).toBe(200);
    await vi.waitFor(() => expect(sqlite.prepare('SELECT category_id AS c, amount AS a FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(txn)).toEqual([{ c: supplies, a: 7.25 }, { c: food, a: 21.75 }]));
    sqlite.prepare("DELETE FROM receipt_item_memory WHERE store_key = 'fee mart'").run();
  });

  it('on a photo, asks the vision model again only when the lines really fall short of the subtotal, whichever side of it a fee is printed', async () => {
    const { readReceipt } = await import('../src/services/receiptReader.js');
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' });
    const visionRequests = () => (asked as { messages: { images?: string[] }[] }[]).filter((b) => b.messages[1]?.images?.length).length;
    // One text per picture; several pictures are combined into one receipt, read in page order.
    const readAs = async (seed: number, text: string | string[], modelReplies: typeof replies = []): Promise<{ detail: Detail; asked: number }> => {
      const texts = Array.isArray(text) ? text : [text];
      const pictures = await Promise.all(texts.map(async (_, k) => ({ name: `fees${seed}-${k}.png`, data: await sharp(fixture('target-clean.png')).extend({ top: 40 + seed + 7 * k, background: '#ffffff' }).png().toBuffer() })));
      const up = await post('editor', pictures, '/api/receipts', texts.length > 1 ? { combine: 'true' } : {});
      const id = up.body.data.receipts[0].id;
      await waitForReads();
      replies = modelReplies;
      const before = visionRequests();
      let page = 0;
      await readReceipt(sqlite, id, { ocr: async () => texts[page++] });
      return { detail: (await call('viewer', 'GET', `/api/receipts/${id}`)).body.data, asked: visionRequests() - before };
    };
    // Fees on both sides of the subtotal: 20 + 1 above it make 21, and the 4 below it is on the bill only.
    const both = await readAs(1, ['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 1.00', 'SUBTOTAL 21.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 27.00', 'VISA ****4242 27.00'].join('\n'));
    expect(both.detail.items.map((i) => i.amount)).toEqual([5, 15, 1, 4]);
    expect(both.detail.readError).toBeNull();
    expect(both.asked).toBe(0);
    // The lines read are $4 short of the $24 subtotal, and the $4 fee below it must not hide that.
    const short = await readAs(2, ['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'].join('\n'));
    expect(short.asked).toBeGreaterThan(0);
    expect(short.detail.readError).toMatch(/may be missing/);
    // The same bills with the subtotal ending the first picture and the fee, tax and total starting the second.
    const sectionsBoth = await readAs(3, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 1.00', 'SUBTOTAL 21.00'].join('\n'), ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 27.00', 'VISA ****4242 27.00'].join('\n')]);
    expect(sectionsBoth.detail.items.map((i) => [i.amount, i.afterSubtotal])).toEqual([[5, false], [15, false], [1, false], [4, true]]);
    expect(sectionsBoth.detail.readError).toBeNull();
    expect(sectionsBoth.asked).toBe(0);
    const sectionsShort = await readAs(4, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 24.00'].join('\n'), ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'].join('\n')]);
    expect(sectionsShort.asked).toBeGreaterThan(0);
    expect(sectionsShort.detail.readError).toMatch(/may be missing/);
    // A long receipt's pictures repeat their two joining lines: the repeated fee and subtotal count once.
    const overlap = await readAs(5, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'].join('\n'), ['SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'].join('\n')]);
    expect(overlap.detail.items.map((i) => [i.amount, i.afterSubtotal])).toEqual([[5, false], [15, false], [4, false]]);
    expect(overlap.detail.readError).toBeNull();
    expect(overlap.asked).toBe(0);
    // Two separate fees of one price, with only one line between the pictures in common, are both kept.
    const twoFees = await readAs(6, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00'].join('\n'), ['SERVICE FEE 4.00', 'SUBTOTAL 28.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'].join('\n')]);
    expect(twoFees.detail.items.map((i) => i.amount)).toEqual([5, 15, 4, 4]);
    expect(twoFees.detail.readError).toBeNull();
    // The model recovers the fee the second picture's text missed: it is below the subtotal the first picture printed.
    const recovered = await readAs(7, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00'].join('\n'), ['TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'].join('\n')],
      [() => ({ status: 200, content: JSON.stringify({ items: [{ description: 'SERVICE FEE', amount: 4 }] }) })]);
    expect(recovered.detail.items.map((i) => [i.amount, i.afterSubtotal])).toEqual([[5, false], [15, false], [4, true]]);
    expect(recovered.detail.readError).toBeNull();
    expect(recovered.asked).toBe(1);
    // Repeated lines on a recovered page are the receipt's once too: the model read the second picture whole, repeats included.
    const recoveredOverlap = await readAs(8, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'].join('\n'), ['SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00'].join('\n')],
      [() => ({ status: 200, content: JSON.stringify({ items: [] }) }), () => ({ status: 200, content: JSON.stringify({ total: 26, items: [{ description: 'SERVICE FEE', amount: 4 }] }) })]);
    expect(recoveredOverlap.asked).toBe(2);
    expect(recoveredOverlap.detail.items.map((i) => [i.amount, i.afterSubtotal])).toEqual([[5, false], [15, false], [4, false]]);
    expect(recoveredOverlap.detail.readError).toBeNull();
    // Two purchases of the same two items across a join, a $40 subtotal and a printed count of four fit the repeated lines, but an unread item fits as well: the lines stay as the overlap leaves them and the read says some may be missing.
    const separate = await readAs(9, [['FEE MART', 'MILK 5.00', 'CHEESE 15.00'].join('\n'), ['MILK 5.00', 'CHEESE 15.00', 'SUBTOTAL 40.00', 'TAX 2.00', 'TOTAL 42.00', 'ITEMS SOLD: 4', 'VISA ****4242 42.00'].join('\n')]);
    expect(separate.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['CHEESE', 15]]);
    expect(separate.detail.readError).toMatch(/may be missing/);
    // The same lines repeated, with a printed count of four, hide two unread $4 items as well as they fit a second purchase: the lines stay, the read says some may be missing, and no split is made.
    const ambiguous = await readAs(300, [['FEE MART', 'MILK 5.00', 'BREAD 3.00'].join('\n'), ['MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00'].join('\n')]);
    expect(ambiguous.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(ambiguous.detail.readError).toMatch(/may be missing/);
    const aisle = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Food', 'Dairy', 'Food: Dairy', 'expense')").run().lastInsertRowid);
    const bakery = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Food', 'Bakery', 'Food: Bakery', 'expense')").run().lastInsertRowid);
    const ambiguousId = (ambiguous.detail as Detail & { id: number }).id;
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'MILK'").run(aisle, ambiguousId);
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'BREAD'").run(bakery, ambiguousId);
    const acct = Number(sqlite.prepare("INSERT INTO accounts (name, type, classification, owner) VALUES ('Dup Card', 'credit', 'liquid', 'owner')").run().lastInsertRowid);
    const txn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 18)").run(acct).lastInsertRowid);
    expect((await call('editor', 'POST', `/api/receipts/${ambiguousId}/match`, { transactionId: txn })).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${ambiguousId}/split`, {})).status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(txn)).toEqual({ n: 0 });
    // With a vision model the second picture is read and the two unread $4 items come back beside the repeated lines, which are the receipt's once.
    const countPictures: string[] = [];
    const countRecovered = await readAs(500, [['FEE MART', 'MILK 5.00', 'BREAD 3.00'].join('\n'), ['MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00'].join('\n')],
      [(body) => { countPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; },
        (body) => { countPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }, { description: 'BATTERIES', amount: 4 }, { description: 'TAPE', amount: 4 }] }) }; }]);
    expect(countPictures).toHaveLength(2);
    expect(countPictures[0]).not.toBe(countPictures[1]);
    expect(countRecovered.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3], ['BATTERIES', 4], ['TAPE', 4]]);
    expect(countRecovered.detail.readError).toBeNull();
    // The model describes the repeats in other words and finds neither unread purchase: the repeats are not new lines, so the receipt stays short and no split is made.
    const renamedPictures: string[] = [];
    const renamed = await readAs(600, [['FEE MART', 'MILK 5.00', 'BREAD 3.00'].join('\n'), ['MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00'].join('\n')],
      [(body) => { renamedPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; },
        (body) => { renamedPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'WHOLE MILK', amount: 5 }, { description: 'WHITE BREAD', amount: 3 }] }) }; }]);
    expect(renamedPictures).toHaveLength(2);
    expect(renamedPictures[0]).not.toBe(renamedPictures[1]);
    expect(renamed.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(renamed.detail.readError).toMatch(/may be missing/);
    const renamedId = (renamed.detail as Detail & { id: number }).id;
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'MILK'").run(aisle, renamedId);
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'BREAD'").run(bakery, renamedId);
    const renamedTxn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 18)").run(acct).lastInsertRowid);
    expect((await call('editor', 'POST', `/api/receipts/${renamedId}/match`, { transactionId: renamedTxn })).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${renamedId}/split`, {})).status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(renamedTxn)).toEqual({ n: 0 });
    // A real purchase that shares a word and price with an exact repeat stays, whichever order the model lists them in: the exact repeat is the repeat.
    for (const [seed, order] of [[700, ['BABY FOOD', 'DOG FOOD', 'BREAD']], [800, ['DOG FOOD', 'BABY FOOD', 'BREAD']]] as const) {
      const pics: string[] = [];
      const food = await readAs(seed, [['FEE MART', 'DOG FOOD 5.00', 'BREAD 3.00'].join('\n'), ['DOG FOOD 5.00', 'BREAD 3.00', 'SUBTOTAL 13.00', 'TAX 2.00', 'TOTAL 15.00', 'VISA ****4242 15.00'].join('\n')],
        [(body) => { pics.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'DOG FOOD', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; },
          (body) => { pics.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: order.map((description) => ({ description, amount: description === 'BREAD' ? 3 : 5 })) }) }; }]);
      expect(pics).toHaveLength(2);
      expect(pics[0]).not.toBe(pics[1]);
      expect(food.detail.items.map((i) => [i.description, i.amount])).toEqual([['DOG FOOD', 5], ['BREAD', 3], ['BABY FOOD', 5]]);
      expect(food.detail.readError).toBeNull();
      const foodId = (food.detail as Detail & { id: number }).id;
      const pets = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Home', 'Pets" + seed + "', 'Home: Pets" + seed + "', 'expense')").run().lastInsertRowid);
      const kids = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Home', 'Kids" + seed + "', 'Home: Kids" + seed + "', 'expense')").run().lastInsertRowid);
      for (const [name, category] of [['DOG FOOD', pets], ['BABY FOOD', kids], ['BREAD', bakery]] as const) sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed', taxed = 0 WHERE receipt_id = ? AND description = ?").run(category, foodId, name);
      sqlite.prepare("UPDATE receipt_items SET taxed = 1 WHERE receipt_id = ? AND description = 'BABY FOOD'").run(foodId);
      const foodTxn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 15)").run(acct).lastInsertRowid);
      expect((await call('editor', 'POST', `/api/receipts/${foodId}/match`, { transactionId: foodTxn })).status).toBe(200);
      await call('editor', 'POST', `/api/receipts/${foodId}/split`, {});
      await vi.waitFor(() => expect(sqlite.prepare('SELECT category_id AS c, amount AS a FROM transaction_splits WHERE transaction_id = ? ORDER BY amount').all(foodTxn)).toEqual([{ c: bakery, a: 3 }, { c: pets, a: 5 }, { c: kids, a: 7 }]));
    }
    // Two rewordings that could each be the repeated MILK are both left out rather than one chosen by reply order. The $13 subtotal is what either one would balance, so keeping one would clear the warning.
    const competingPictures: string[] = [];
    const competing = await readAs(900, [['FEE MART', 'MILK 5.00', 'BREAD 3.00'].join('\n'), ['MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 13.00', 'TAX 2.00', 'TOTAL 15.00', 'VISA ****4242 15.00'].join('\n')],
      [(body) => { competingPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; },
        (body) => { competingPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'WHOLE MILK', amount: 5 }, { description: 'OAT MILK', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; }]);
    expect(competingPictures).toHaveLength(2);
    expect(competingPictures[0]).not.toBe(competingPictures[1]);
    expect(competing.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(competing.detail.readError).toMatch(/may be missing/);
    const competingId = (competing.detail as Detail & { id: number }).id;
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'MILK'").run(aisle, competingId);
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE receipt_id = ? AND description = 'BREAD'").run(bakery, competingId);
    const competingTxn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 15)").run(acct).lastInsertRowid);
    expect((await call('editor', 'POST', `/api/receipts/${competingId}/match`, { transactionId: competingTxn })).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${competingId}/split`, {})).status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(competingTxn)).toEqual({ n: 0 });
    // A last picture that repeats TOTAL and the card line above its card slip keeps the total boundary: the slip's lines never become items, and no picture is sent to the model for them.
    const slip = await readAs(1000, [['SLIP MART', 'MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 8.00', 'TAX 0.50', 'TOTAL 8.50', 'VISA ****4242 8.50'].join('\n'),
      ['TOTAL 8.50', 'VISA ****4242 8.50', 'APPROVED 8.50', 'AUTH CODE 123456', 'TERMINAL 00012 CHIP READ 8.50', 'CUSTOMER COPY 4.00'].join('\n')]);
    expect(slip.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(slip.detail.readError).toBeNull();
    expect(slip.asked).toBe(0);
    // The repeated lines print the amount again as approval and terminal figures, which the reader treats as a possible second payment and so keeps no card details: that stays as it was.
    const plainSlip = await readAs(1001, [['SLIP MART', 'MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 8.00', 'TAX 0.50', 'TOTAL 8.50', 'VISA ****4242 8.50'].join('\n'),
      ['TOTAL 8.50', 'VISA ****4242 8.50', 'APPROVED', 'AUTH CODE 123456', 'TERMINAL 00012', 'CUSTOMER COPY'].join('\n')]);
    expect(plainSlip.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(plainSlip.detail).toMatchObject({ cardCharge: 8.5, cardLastFour: '4242', readError: null });
    expect(plainSlip.asked).toBe(0);
    // A picture that repeats only SUBTOTAL and TAX still holds the fee the text missed below them: the bill is $4 short of the lines and tax, so that picture is asked and the fee is stored once below the subtotal, with nothing else of the card slip sent as items.
    const shortPictures: string[] = [];
    const repeatOnly = await readAs(1100, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'TAX 2.00'].join('\n'), ['SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'].join('\n')],
      [(body) => { shortPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [] }) }; },
        (body) => { shortPictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'SERVICE FEE', amount: 4 }] }) }; }]);
    expect(shortPictures).toHaveLength(2);
    expect(shortPictures[0]).not.toBe(shortPictures[1]);
    expect(repeatOnly.detail.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, true]]);
    expect(repeatOnly.detail.readError).toBeNull();
    const repeatOnlyId = (repeatOnly.detail as Detail & { id: number }).id;
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed', taxed = NULL WHERE receipt_id = ? AND description = 'DEODORANT'").run(aisle, repeatOnlyId);
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed', taxed = NULL WHERE receipt_id = ? AND description <> 'DEODORANT'").run(bakery, repeatOnlyId);
    const repeatOnlyTxn = Number(sqlite.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'FEE MART', 26)").run(acct).lastInsertRowid);
    expect((await call('editor', 'POST', `/api/receipts/${repeatOnlyId}/match`, { transactionId: repeatOnlyTxn })).status).toBe(200);
    await call('editor', 'POST', `/api/receipts/${repeatOnlyId}/split`, {});
    await vi.waitFor(() => expect(sqlite.prepare('SELECT category_id AS c, amount AS a FROM transaction_splits WHERE transaction_id = ? ORDER BY amount').all(repeatOnlyTxn)).toEqual([{ c: aisle, a: 6.5 }, { c: bakery, a: 19.5 }]));
    // A different fee of the same price is not the repeated one, whichever order the model lists them in.
    for (const order of [[{ description: 'SERVICE FEE', amount: 4 }, { description: 'DELIVERY FEE', amount: 4 }], [{ description: 'DELIVERY FEE', amount: 4 }, { description: 'SERVICE FEE', amount: 4 }]]) {
      const twoFees = await readAs(order[0].description === 'SERVICE FEE' ? 100 : 200, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'].join('\n'), ['SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00'].join('\n')],
        [() => ({ status: 200, content: JSON.stringify({ items: [] }) }), () => ({ status: 200, content: JSON.stringify({ total: 30, items: order }) })]);
      expect(twoFees.detail.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, false], ['DELIVERY FEE', 4, true]]);
      expect(twoFees.detail.readError).toBeNull();
    }
    // A printed total of $30 leaves the bill $4 short of the lines, tax and a subtotal that look complete: the pictures are asked, in order, and the new fee is stored once below the subtotal.
    const pictures: string[] = [];
    const lateFee = await readAs(400, [['FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'].join('\n'), ['SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'].join('\n')],
      [(body) => { pictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [] }) }; },
        (body) => { pictures.push(body.messages[1].images![0]); return { status: 200, content: JSON.stringify({ items: [{ description: 'SERVICE FEE', amount: 4 }, { description: 'DELIVERY FEE', amount: 4 }] }) }; }]);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(lateFee.detail.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, false], ['DELIVERY FEE', 4, true]]);
    expect(lateFee.detail.readError).toBeNull();
    // A picture that only repeats lines can still hold an item the text missed: it is asked when the receipt falls short, and its new line is kept.
    const asks: number[] = [];
    const overlapPictures: string[] = [];
    const overlapShort = await readAs(20, [['FEE MART', 'MILK 5.00', 'BREAD 3.00'].join('\n'), ['MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00'].join('\n')],
      [(body) => { asks.push(1); overlapPictures.push(body.messages[1].images![0]); expect(body.messages[1].images).toHaveLength(1); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }] }) }; },
        (body) => { asks.push(2); overlapPictures.push(body.messages[1].images![0]); expect(body.messages[1].images).toHaveLength(1); return { status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5 }, { description: 'BREAD', amount: 3 }, { description: 'PAPER TOWELS', amount: 12 }] }) }; }]);
    expect(asks).toEqual([1, 2]);
    expect(overlapPictures[0]).not.toBe(overlapPictures[1]);
    expect(overlapShort.detail.items.map((i) => [i.description, i.amount])).toEqual([['MILK', 5], ['BREAD', 3], ['PAPER TOWELS', 12]]);
    expect(overlapShort.detail.readError).toBeNull();
  });

  it('keeps the built-in result when the model fails or answers with junk', async () => {
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 12, background: '#ffffff' }).png().toBuffer();
    replies = [() => ({ status: 200, content: 'not json at all' })];
    const up = await post('editor', [{ name: 't2.png', data: copy }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', total: 25.7 });
    expect(r.items.every((i: Detail['items'][number]) => i.categoryId === null)).toBe(true);
  });

  it('asks the model to read a picture the built-in reader found no total in, and trusts only valid fields', async () => {
    const blank = await sharp({ create: { width: 700, height: 900, channels: 3, background: '#fafafa' } }).png().toBuffer();
    replies = [
      (body) => {
        expect(body.messages[1].images).toHaveLength(1);
        return { status: 200, content: JSON.stringify({ storeName: 'Bay Hardware', purchaseDate: '2026-12-22', total: 18.4, cardLastFour: 'ab12', items: [{ description: 'Screws', amount: 18.4 }] }) };
      },
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'hard.png', data: blank }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', reader: 'ollama', storeName: 'Bay Hardware', total: 18.4, cardLastFour: null });
    expect(r.fields.total.source).toBe('ai');
  });

  it('never contacts an address or model that is not local, and keeps the built-in reading', async () => {
    const before = asked.length;
    const original = sqlite.prepare("SELECT value FROM app_config WHERE key = 'llm.base_url'").get() as { value: string };
    setConfig(sqlite, 'llm.base_url', 'https://api.example.com');
    expect((await call('viewer', 'GET', '/api/receipts/reader')).body.data.visionModel).toBeNull();
    setConfig(sqlite, 'llm.base_url', original.value);
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'gpt-oss:120b-cloud' });
    expect((await call('viewer', 'GET', '/api/receipts/reader')).body.data.visionModel).toBeNull();
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' });
    expect(asked.length).toBe(before);
  });

  it('leaves the model off unless the service itself lists it as one it runs, and never when it lists it as hosted', async () => {
    const blank = await sharp({ create: { width: 640, height: 900, channels: 3, background: '#f4f4f4' } }).png().toBuffer();
    const before = asked.length;
    for (const listing of [[], [{ name: 'qwen2.5vl:7b', model: 'qwen2.5vl:7b', remote_host: 'https://ollama.com:443' }]]) {
      installed = listing;
      replies = [() => ({ status: 200, content: JSON.stringify({ total: 5 }) })];
      const copy = await sharp(blank).extend({ bottom: 30 + listing.length, background: '#f4f4f4' }).png().toBuffer();
      const up = await post('editor', [{ name: 'off.png', data: copy }]);
      await waitForReads();
      expect((await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data).toMatchObject({ readStatus: 'unreadable', total: null });
    }
    expect(asked.length).toBe(before);
    installed = [{ name: 'qwen2.5vl:7b', model: 'qwen2.5vl:7b' }];
    replies = [];
  });

  it('leaves the model off unless the service reports that it cannot forward requests to its hosted service', async () => {
    const { verifiedVision } = await import('../src/services/receiptAi.js');
    const before = asked.length;
    expect(await verifiedVision(sqlite)).toMatchObject({ model: 'qwen2.5vl:7b' });
    for (const reported of [
      { status: 200, body: { cloud: { disabled: false, source: 'none' } } },
      { status: 200, body: {} },
      { status: 404 },
      { status: 200, body: { cloud: { disabled: 'true' } } },
    ]) {
      cloud = reported;
      expect(await verifiedVision(sqlite)).toBeNull();
    }
    expect(asked.length).toBe(before);
  });

  it('sends nothing but to the address it verified, even if the name resolves elsewhere afterwards', async () => {
    const { verifiedVision, readWithVision } = await import('../src/services/receiptAi.js');
    const original = sqlite.prepare("SELECT value FROM app_config WHERE key = 'llm.base_url'").get() as { value: string };
    setConfig(sqlite, 'llm.base_url', `http://ollama:${(ollama.address() as AddressInfo).port}`);
    const resolveTo = (address: string) => vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
      if (opts.all) cb(null, [{ address, family: 4 }]); else cb(null, address, 4);
    }) as unknown as typeof dns.lookup);
    resolveTo('127.0.0.1');
    const verified = await verifiedVision(sqlite);
    expect(verified?.pin?.address).toBe('127.0.0.1');
    vi.restoreAllMocks();
    resolveTo('8.8.8.8'); // the name now points somewhere public
    const before = asked.length;
    replies = [() => ({ status: 200, content: JSON.stringify({ total: 3 }) })];
    expect(await readWithVision(verified!, await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer())).toMatchObject({ total: 3 });
    expect(asked.length).toBe(before + 1); // it still went to the verified runner
    // A configuration that was never verified has no address to send to.
    expect(await readWithVision({ ...verified!, pin: undefined }, await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer())).toBeNull();
    expect(asked.length).toBe(before + 1);
    vi.restoreAllMocks();
    setConfig(sqlite, 'llm.base_url', original.value);
  });

  it('opens a new direct connection for every request, whatever the shared agent keeps open', async () => {
    const { verifiedVision, readWithVision } = await import('../src/services/receiptAi.js');
    const shared = http.globalAgent;
    http.globalAgent = new http.Agent({ keepAlive: true }); // what a default Node install pools connections with
    let connections = 0;
    const count = () => { connections++; };
    ollama.on('connection', count);
    try {
      const verified = await verifiedVision(sqlite);
      expect(verified).not.toBeNull();
      const picture = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#fff' } }).jpeg().toBuffer();
      replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' })];
      await readWithVision(verified!, picture);
      await readWithVision(verified!, picture);
      expect(connections).toBe(4); // status, tags and two chats, each on a connection of its own
      expect(Object.keys(http.globalAgent.sockets)).toEqual([]);
      expect(Object.keys(http.globalAgent.freeSockets)).toEqual([]);
    } finally {
      ollama.off('connection', count);
      http.globalAgent.destroy();
      http.globalAgent = shared;
    }
  });

  it('tells a saved model from one that can be used right now', async () => {
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' });
    expect((await call('viewer', 'GET', '/api/receipts/reader')).body.data).toMatchObject({ visionModel: 'qwen2.5vl:7b', visionReady: true });
    cloud = { status: 404 };
    expect((await call('viewer', 'GET', '/api/receipts/reader')).body.data).toMatchObject({ visionModel: 'qwen2.5vl:7b', visionReady: false });
  });

  it('refuses a service whose name resolves to an address outside the household network', async () => {
    const { verifiedVision } = await import('../src/services/receiptAi.js');
    const original = sqlite.prepare("SELECT value FROM app_config WHERE key = 'llm.base_url'").get() as { value: string };
    const port = (ollama.address() as AddressInfo).port;
    setConfig(sqlite, 'llm.base_url', `http://ollama:${port}`);
    const resolveTo = (address: string) => vi.spyOn(dns, 'lookup').mockImplementation(((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
      if (opts.all) cb(null, [{ address, family: 4 }]); else cb(null, address, 4);
    }) as unknown as typeof dns.lookup);
    const before = tagRequests;
    resolveTo('8.8.8.8');
    expect(await verifiedVision(sqlite)).toBeNull();
    expect(tagRequests).toBe(before); // nothing was sent to the public address
    vi.restoreAllMocks();
    resolveTo('127.0.0.1');
    expect(await verifiedVision(sqlite)).toMatchObject({ model: 'qwen2.5vl:7b' });
    vi.restoreAllMocks();
    setConfig(sqlite, 'llm.base_url', original.value);
  });

  it('asks the model for the item lines when the built-in reader found a total but no items, and keeps the total', async () => {
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TOTAL 9.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ total: 1, items: [{ description: 'Model soap', amount: 9 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'noitems.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ total: 9, purchaseDate: '2026-12-21' });
    expect(r.fields.total.source).toBe('builtin');
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.amount])).toEqual([['Model soap', 9]]);
  });

  it('never lets the model fill the card amount or digits of a receipt paid by two cards, by gift card, or in cash', async () => {
    const slips: [string, string[], string][] = [
      ['twocards.png', ['TOTAL 80.00', 'VISA 50.00', 'MASTERCARD 30.00'], 'split'],
      ['gift.png', ['TOTAL 80.00', 'GIFT CARD 80.00'], 'other'],
      ['cash.png', ['TOTAL 80.00', 'CASH 100.00', 'CHANGE 20.00'], 'cash'],
      ['equalsplit.png', ['TOTAL 80.00', 'VISA 40.00', 'PAID BY DEBIT ****2222', 'AMOUNT 40.00'], 'split'],
      ['creditdebit.png', ['TOTAL 80.00', 'CREDIT ****1111 40.00', 'PAID BY DEBIT ****1111', 'AMOUNT 40.00'], 'split'],
      ['paidcard.png', ['TOTAL 80.00', 'VISA 40.00', 'PAID BY CARD ****2222', 'AMOUNT 40.00'], 'split'],
      ['twopaid.png', ['TOTAL 80.00', 'PAID BY CREDIT ****1111', 'PAID BY DEBIT ****1111', 'AMOUNT 40.00'], 'split'],
      ['twounbranded.png', ['TOTAL 80.00', 'PAID BY CARD X1111', 'PAYMENT BY CARD X2222', 'AMOUNT 40.00'], 'split'],
      ['paidcash.png', ['TOTAL 80.00', 'PAID BY CASH 80.00'], 'cash'],
      ['wrapped.png', ['TOTAL 80.00', 'CASH', 'AMOUNT 80.00'], 'cash'],
      ['pricedtwo.png', ['TOTAL 80.00', 'VISA ****1111 50.00 MASTERCARD ****2222 30.00'], 'split'],
      ['latercard.png', ['TOTAL 80.00', 'VISA ****1111', 'AMOUNT 30.00 CARD ****2222'], 'split'],
      ['twolabels.png', ['TOTAL 80.00', 'PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222', 'AMOUNT 30.00'], 'split'],
      ['nolabelamount.png', ['TOTAL 80.00', 'PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222'], 'split'],
      ['loyalcash.png', ['TOTAL 80.00', 'CASH 80.00 LOYALTY ACCOUNT ****2222'], 'cash'],
      ['singlex.png', ['TOTAL 80.00', 'VISA X1111 50.00', 'CARD X2222'], 'split'],
      ['unbranded.png', ['TOTAL 80.00', 'CARD X1111 50.00', 'CARD X2222 30.00'], 'split'],
      ['refcash.png', ['TOTAL 80.00', 'CASH 80.00 REF #1234'], 'cash'],
      ['paidcash.png', ['TOTAL 80.00', 'PAID CASH 80.00'], 'cash'],
      ['giftamount.png', ['TOTAL 80.00', 'GIFT CARD 80.00', 'AMOUNT 80.00 CARD ****1234'], 'other'],
      ['giftbrand.png', ['TOTAL 80.00', 'GIFT CARD ****1234 80.00', 'AMOUNT 80.00 VISA ****1234'], 'other'],
      ['prefixed.png', ['TOTAL 80.00', 'VISA ****1111', 'PAID BY MASTERCARD ****2222 30.00'], 'split'],
    ];
    for (const [name, tenders, tender] of slips) {
      const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', ...tenders]);
      replies = [
        () => ({ status: 200, content: JSON.stringify({ cardCharge: 50, cardLastFour: '1234', items: [{ description: 'Model soap', amount: 80 }] }) }),
        () => ({ status: 200, content: '{"results":[]}' }),
      ];
      const up = await post('editor', [{ name, data: picture }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      expect(r).toMatchObject({ total: 80, tender, cardCharge: null, cardLastFour: null });
    }
  });

  it('keeps a card payment read from a slip that never prints the purchase total, and leaves the total empty', async () => {
    // LEDG-41: the purchase total is read apart from what one card paid; a partial payment is not the total, yet the receipt can still match on it.
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 0.00']);
    replies = [
      () => ({ status: 200, content: '{}' }),
      () => ({ status: 200, content: '{}' }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'partial.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', total: null, cardCharge: 50, cardLastFour: '1111' });
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['TACO']);
  });

  it('keeps the card amount but sends a slip with any other payment cue to Needs you, while one plain card is left to attach', async () => {
    // LEDG-69: fail closed on mixed or uncertain payments; the card's tender line stays the suggested amount.
    for (const [rows, expected] of [
      [['TACO 84.00 N', 'TOTAL 84.00', 'DEBIT ****1111 84.00 CASH BACK 10.00'], { tender: 'split', stage: 'needs', reason: 'split_tender', cardCharge: 84 }],
      [['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00'], { tender: 'card', cardCharge: 84 }],
    ] as const) {
      const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', ...rows], 1300);
      replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
      const up = await post('editor', [{ name: `${expected.tender}.png`, data: picture }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      expect(r).toMatchObject(expected);
    }
  });

  it('keeps a payment out of the items when a closing total-due row follows it', async () => {
    // LEDG-41: purchased items classify the purchase; a payment line is never one, whichever way the slip closes.
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL DUE 0.00']);
    replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
    const up = await post('editor', [{ name: 'closing.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ total: null, cardCharge: 50, cardLastFour: '1111' });
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['TACO']);
  });

  it('keeps a gift payment and a payment before a closing total out of the items', async () => {
    // LEDG-41: purchased items classify the purchase; a gift or card payment line is never one.
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'GIFT CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00']);
    replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
    const up = await post('editor', [{ name: 'gift-closing.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ total: null, cardCharge: 50, cardLastFour: '1111' });
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['TACO']);
    // A gift payment printed without a card number is a payment too.
    const plain = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'PAID BY GIFT CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00']);
    replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
    const up2 = await post('editor', [{ name: 'gift-plain.png', data: plain }]);
    await waitForReads();
    const r2 = (await call('viewer', 'GET', `/api/receipts/${up2.body.data.receipts[0].id}`)).body.data;
    expect(r2).toMatchObject({ total: null, cardCharge: 50, cardLastFour: '1111' });
    expect(r2.items.map((i: Detail['items'][number]) => i.description)).toEqual(['TACO']);
    const credit = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'PAID BY STORE CREDIT 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00']);
    replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
    const up3 = await post('editor', [{ name: 'credit-plain.png', data: credit }]);
    await waitForReads();
    const r3 = (await call('viewer', 'GET', `/api/receipts/${up3.body.data.receipts[0].id}`)).body.data;
    expect(r3).toMatchObject({ total: null, cardCharge: 50, cardLastFour: '1111' });
    expect(r3.items.map((i: Detail['items'][number]) => i.description)).toEqual(['TACO']);
  });

  it('stores only purchases for fee rows, gift owners and a purchased gift card holder', async () => {
    // LEDG-41: purchased items classify the purchase; a fee, a gift payment and its card detail are never one, and a purchased gift card holder is.
    const slips: [string, string[], string[], Record<string, unknown>][] = [
      ['marked-fee', ['TACO 50.00 N', 'CARD PROCESSING FEE 2.00 N', 'TOTAL 52.00', 'VISA ****1111 52.00'], ['TACO'], { total: 52, cardCharge: 52, cardLastFour: '1111' }],
      ['gift-auth', ['TACO 80.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], ['TACO'], { total: 80, cardCharge: 50, cardLastFour: '1111' }],
      ['gift-amount-closing', ['TACO 30.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'TOTAL DUE 0.00'], ['TACO'], { total: null, tender: 'other', cardCharge: null }],
      ['standalone-fee', ['PAYMENT PROCESSING CARD ****2222 FEE 2.00', 'BREAD 50.00 N', 'TACO 5.00 N', 'VISA ****1111 55.00'], ['BREAD', 'TACO'], { cardCharge: 55, cardLastFour: '1111' }],
      ['gift-amount-digits', ['TACO 80.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], ['TACO'], { total: 80, cardCharge: 50, cardLastFour: '1111' }],
      ['holder-wrapped-card', ['BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'CARD ****1111', 'AMOUNT 50.00', 'TOTAL 50.00'], ['BREAD', 'GIFT CARD HOLDER'], { cardCharge: 50, cardLastFour: '1111' }],
      ['gift-repeated-mask-zero-due', ['TACO 30.00 N', 'GIFT CARD ****1234 30.00', 'TOTAL DUE 0.00', 'CARD ****1234 30.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-zero-due-bare-card', ['TACO 30.00 N', 'GIFT CARD 30.00', 'TOTAL DUE 0.00', 'CARD 30.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-zero-due-amount-digits', ['TACO 30.00 N', 'GIFT CARD 30.00', 'TOTAL DUE 0.00', 'AMOUNT 30.00 CARD ****1234'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-repeated-amount-bare-card', ['TACO 80.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], ['TACO'], { total: 80, cardCharge: 50, cardLastFour: '1111' }],
      ['gift-only-amount-digits', ['TACO 30.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'TOTAL 30.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-wrapped-price-zero-due', ['TACO 30.00 N', 'GIFT CARD', 'AMOUNT 30.00', 'TOTAL DUE 0.00', 'AMOUNT 30.00 CARD ****1234'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-first-mask-zero-due', ['TACO 30.00 N', 'GIFT CARD 30.00', 'TOTAL DUE 0.00', 'CARD ****1234 30.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-before-visa-then-second-card', ['TACO 100.00 N', 'GIFT CARD 20.00', 'VISA ****1111 30.00', 'TOTAL DUE 0.00', 'CARD ****2222 50.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['balance-footer-visa', ['TACO 50.00 N', 'TOTAL 50.00', 'PAID BY VISA ****1111 50.00 (STORE CREDIT BALANCE 18.00)'], ['TACO'], { cardCharge: 50, cardLastFour: '1111' }],
      ['gift-priced-mask-second-bank-payment', ['TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234 20.00', 'CARD ****2222 50.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['purchased-gift-before-item-zero-due', ['GIFT CARD 20.00', 'TACO 30.00 N', 'VISA ****1111 50.00', 'TOTAL DUE 0.00'], ['GIFT CARD', 'TACO'], { cardCharge: 50, cardLastFour: '1111' }],
      ['purchased-charge-cable-zero-due', ['GIFT CARD 20.00', 'CHARGE CABLE 30.00 N', 'VISA ****1111 50.00', 'TOTAL DUE 0.00'], ['GIFT CARD', 'CHARGE CABLE'], { cardCharge: 50, cardLastFour: '1111' }],
      ['purchased-unmarked-charge-cable', ['GIFT CARD 20.00', 'CHARGE CABLE 29.00', 'VISA ****1111 49.00', 'TOTAL DUE 0.00'], ['GIFT CARD', 'CHARGE CABLE'], { cardCharge: 49, cardLastFour: '1111' }],
      ['purchased-numbered-charge-speaker', ['GIFT CARD 20.00', 'CHARGE 6 SPEAKER 129.00', 'VISA ****1111 149.00', 'TOTAL DUE 0.00'], ['GIFT CARD', 'CHARGE 6 SPEAKER'], { cardCharge: 149, cardLastFour: '1111' }],
      ['gift-heading-past-authorization', ['TACO 100.00 N', 'VISA ****1111 36.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AUTH: 418273 APPROVED', 'AMOUNT 44.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['card-and-cash-on-one-row', ['TACO 104.00 N', 'TOTAL 104.00', 'VISA ****1111 74.00 CASH 30.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['authorization-with-card-type-word', ['TACO 75.00 N', 'TOTAL 75.00', 'VISA 75.00', 'AUTH: 418273 VISA CREDIT APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 75.00'], ['TACO'], { cardCharge: 75, cardLastFour: null }],
      ['bare-balance-is-note', ['TACO 76.00 N', 'TOTAL 76.00', 'VISA ****1111 76.00 YOUR GIFT CARD BALANCE IS $18.00'], ['TACO'], { cardCharge: 76, cardLastFour: '1111' }],
      ['card-cash-and-fee-on-one-row', ['TACO 106.00 N', 'TOTAL 106.00', 'VISA ****1111 74.00 CASH 30.00 SERVICE CHARGE 2.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['card-with-cash-back', ['TACO 84.00 N', 'TOTAL 84.00', 'DEBIT ****1111 84.00 CASH BACK 10.00'], ['TACO'], { cardCharge: 84, cardLastFour: '1111' }],
      ['gift-same-heading-other-price', ['TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AMOUNT 50.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['gift-payment-with-status-text', ['TACO 80.00 N', 'GIFT CARD 30.00', 'VISA ****1111 50.00', 'APPROVED', 'TOTAL DUE 0.00'], ['TACO'], { cardCharge: 50, cardLastFour: '1111' }],
      ['gift-wrapped-second-card', ['TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****2222', 'AMOUNT 50.00'], ['TACO'], { cardCharge: null, cardLastFour: null }],
      ['holder-parenthesized', ['BREAD 45.00 N', 'GIFT CARD (HOLIDAY) HOLDER 5.00', 'CARD ****1111', 'AMOUNT 50.00', 'TOTAL 50.00'], ['BREAD', 'GIFT CARD (HOLIDAY) HOLDER'], { cardCharge: 50, cardLastFour: '1111' }],
      ['holder-unbranded', ['BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'CARD ****1111 50.00'], ['BREAD', 'GIFT CARD HOLDER'], { cardCharge: 50, cardLastFour: '1111' }],
      ['holder', ['BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'VISA ****1111 50.00'], ['BREAD', 'GIFT CARD HOLDER'], { cardCharge: 50, cardLastFour: '1111' }],
    ];
    for (const [name, rows, items, fields] of slips) {
      const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', ...rows], Math.max(1100, 120 + 32 * Math.max(...rows.map((r) => r.length))));
      replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
      const up = await post('editor', [{ name: `${name}.png`, data: picture }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      expect(r, name).toMatchObject(fields);
      expect(r.items.map((i: Detail['items'][number]) => i.description), name).toEqual(items);
    }
  });

  it('explains a split tender with no purchase total instead of calling the receipt unreadable', async () => {
    // LEDG-41: two payments that cannot be assigned are left for a person, and the reason says so.
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/21/2026', 'TACO 80.00 N', 'PAID BY VISA ****1111 30.00', 'AMOUNT DUE 50.00', 'PAID BY MASTERCARD ****2222 50.00']);
    replies = [() => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{}' }), () => ({ status: 200, content: '{"results":[]}' })];
    const up = await post('editor', [{ name: 'split.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', total: null, tender: 'split', stage: 'needs', reason: 'split_tender' });
  });

  it('looks through later pages for what is missing, stopping once nothing is', async () => {
    const pages = await Promise.all([40, 41, 42, 43, 44].map((n) => sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 240, g: 240, b: n } } }).png().toBuffer()));
    const before = asked.length;
    replies = [
      ...[0, 1, 2, 3].map(() => () => ({ status: 200, content: '{}' })),
      () => ({ status: 200, content: JSON.stringify({ total: 12.5, items: [{ description: 'Last page item', amount: 12.5 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', pages.map((data, i) => ({ name: `long${i}.png`, data })), '/api/receipts', { combine: 'true' });
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', total: 12.5 });
    expect(asked.length - before).toBe(6); // five pages read, then the categories
  });

  it('keeps the built-in item lines and adds what the model reads from a page the built-in reader got nothing from', async () => {
    const readable = await textPicture(['CORNER SHOP', 'APPLES 10.00', 'SUBTOTAL 15.00', 'TOTAL 15.00']);
    const blank = await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 230, g: 230, b: 31 } } }).png().toBuffer();
    const before = asked.length;
    replies = [
      () => ({ status: 200, content: JSON.stringify({ total: 1, items: [{ description: 'Model page two', amount: 5 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [readable, blank].map((data, i) => ({ name: `mix${i}.png`, data })), '/api/receipts', { combine: 'true' });
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', total: 15, readError: null });
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.source])).toEqual([['APPLES', 'builtin'], ['Model page two', 'ai']]);
    expect(asked.length - before).toBe(2); // only the blank page was sent, then the categories
  });

  it('reads again a page whose item lines do not add up to the subtotal, and keeps items in page order', async () => {
    // Page one: a clear total block and two of its three lines; page two: a clear line. The subtotal is 30.00.
    const one = await textPicture(['CORNER SHOP', 'APPLES 10.00', 'SUBTOTAL 30.00', 'TOTAL 30.00']);
    const two = await textPicture(['BREAD 5.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'APPLES', amount: 10 }, { description: 'MILK', amount: 15 }] }) }),
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'BREAD', amount: 5 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [one, two].map((data, i) => ({ name: `part${i}.png`, data })), '/api/receipts', { combine: 'true' });
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['APPLES', 'MILK', 'BREAD']);
    expect(r.readError).toBeNull();
  });

  it('asks the model about a page with a total and one line but no subtotal or tax, and keeps the built-in line and its tax mark', async () => {
    const page = await textPicture(['CORNER SHOP', 'APPLES 10.00 T', 'TOTAL 25.00']);
    replies = [
      // The model reads the same line without its mark, and a second line the built-in reader missed.
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'Apples fresh', amount: 10, taxed: null }, { description: 'MILK', amount: 15, taxed: false }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'partial.png', data: page }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.taxed, i.source])).toEqual([['APPLES', true, 'builtin'], ['MILK', false, 'ai']]);
    expect(r).toMatchObject({ readStatus: 'read', total: 25, readError: null });
  });

  it('keeps only the built-in lines, and says they could not be checked, when the model adds lines that still prove nothing', async () => {
    const page = await textPicture(['CORNER STORE', 'APPLES 10.00 T', 'TOTAL 25.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'APPLES', amount: 10 }, { description: 'GUESS', amount: 3 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'unproved.png', data: page }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['APPLES']);
    expect(r.readError).toMatch(/could not be checked/);
  });

  it('attaches a model line to the built-in line it names, not to another at the same price, and leaves an unclear one alone', async () => {
    const first = await textPicture(['CORNER DELI', 'BREAD 5.00', 'MILK 5.00', 'EGGS 3.00', 'TOTAL 20.00']);
    replies = [
      // Same prices, reverse order, and one purchase the built-in reader missed.
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'Milk 2%', amount: 5, taxed: false }, { description: 'Bread loaf', amount: 5, taxed: true }, { description: 'EGGS', amount: 3, taxed: false }, { description: 'JUICE', amount: 7, taxed: false }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'same-price.png', data: first }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => [i.description, i.taxed, i.source])).toEqual([['BREAD', true, 'builtin'], ['MILK', false, 'builtin'], ['EGGS', false, 'builtin'], ['JUICE', false, 'ai']]);

    const second = await textPicture(['CORNER MART', 'BREAD 5.00', 'MILK 5.00', 'EGGS 3.00', 'TOTAL 20.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'ITEM ONE', amount: 5, taxed: true }, { description: 'ITEM TWO', amount: 5, taxed: false }, { description: 'JUICE', amount: 7, taxed: false }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const again = await post('editor', [{ name: 'unclear.png', data: second }]);
    await waitForReads();
    const u = (await call('viewer', 'GET', `/api/receipts/${again.body.data.receipts[0].id}`)).body.data;
    expect(u.items.map((i: Detail['items'][number]) => [i.description, i.taxed])).toEqual([['BREAD', null], ['MILK', null], ['EGGS', null], ['JUICE', false]]);
  });

  it('does not turn a repeated model line into a second purchase just because it makes the total balance', async () => {
    const one = await textPicture(['CORNER GROCER', 'MILK 5.00', 'SUBTOTAL 10.00', 'TOTAL 10.00']); // a second $5 item was not read
    replies = [
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 5, taxed: false }, { description: 'ORGANIC MILK', amount: 5, taxed: false }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'repeated-milk.png', data: one }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['MILK']);
    expect(r.readError).toMatch(/do not add up/);
  });

  it('does not lend a tax mark to another same-price purchase, whichever order the model lists its lines in', async () => {
    const lines = [{ description: 'WHOLE MILK', amount: 5, taxed: true }, { description: 'WHOLE MILK ORGANIC', amount: 5, taxed: true }, { description: 'EGGS', amount: 3, taxed: false }];
    const seen: unknown[][] = [];
    for (const [i, order] of [lines, [...lines].reverse()].entries()) {
      const pic = await textPicture([`MILK MART ${i}`, 'WHOLE MILK 5.00', 'OAT MILK 5.00', 'SUBTOTAL 13.00', 'TOTAL 13.00']); // EGGS was not read
      replies = [
        () => ({ status: 200, content: JSON.stringify({ items: order }) }),
        () => ({ status: 200, content: '{"results":[]}' }),
      ];
      const up = await post('editor', [{ name: `milks-${i}.png`, data: pic }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      seen.push(r.items.map((it: Detail['items'][number]) => [it.description, it.taxed]).sort());
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]).toContainEqual(['OAT MILK', null]);
    expect(seen[0]).toContainEqual(['WHOLE MILK', null]);
  });

  it('adds neither of two unsupported same-price lines when only one would balance, whichever order the model lists them in', async () => {
    // Review of the receipt reader: response order must not decide which purchase goes into the receipt.
    const lines = [{ description: 'WHOLE MILK', amount: 5, taxed: true }, { description: 'SOAP', amount: 5, taxed: false }, { description: 'EGGS', amount: 5, taxed: false }];
    const orders = [lines, [lines[1], lines[0], lines[2]], [...lines].reverse()];
    for (const [i, order] of orders.entries()) {
      const pic = await textPicture([`CORNER STORE ${i}`, 'WHOLE MILK 5.00', 'SUBTOTAL 10.00', 'TOTAL 10.00']); // one more $5 item was not read
      replies = [
        () => ({ status: 200, content: JSON.stringify({ items: order }) }),
        () => ({ status: 200, content: '{"results":[]}' }),
      ];
      const up = await post('editor', [{ name: `competing-${i}.png`, data: pic }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      expect(r.items.map((it: Detail['items'][number]) => [it.description, it.taxed, it.source])).toEqual([['WHOLE MILK', null, 'builtin']]);
      expect(r.readError).toMatch(/do not add up/);
    }
    // When the receipt itself says two purchases are missing, both are kept, in any order.
    for (const [i, order] of [lines, [...lines].reverse()].entries()) {
      const pic = await textPicture([`CORNER STORE B${i}`, 'WHOLE MILK 5.00', 'SUBTOTAL 15.00', 'TOTAL 15.00']);
      replies = [
        () => ({ status: 200, content: JSON.stringify({ items: order }) }),
        () => ({ status: 200, content: '{"results":[]}' }),
      ];
      const up = await post('editor', [{ name: `both-${i}.png`, data: pic }]);
      await waitForReads();
      const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
      expect(r.items.map((it: Detail['items'][number]) => it.description).sort()).toEqual(['EGGS', 'SOAP', 'WHOLE MILK']);
    }
  });

  it('says so, and keeps what it has, when the item lines still do not add up', async () => {
    const one = await textPicture(['CORNER SHOP', 'PEARS 10.00', 'SUBTOTAL 99.00', 'TOTAL 99.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ items: [{ description: 'PEARS', amount: 10 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'short.png', data: one }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(['PEARS']);
    expect(r).toMatchObject({ readStatus: 'read', total: 99 });
    expect(r.readError).toMatch(/do not add up/);
  });

  it('does not follow a redirect to another address', async () => {
    const elsewhere = http.createServer((_req, res) => { elsewhereHits++; res.end('{}'); }).listen(0);
    await new Promise((r) => elsewhere.once('listening', r));
    let elsewhereHits = 0;
    const redirector = http.createServer((_req, res) => {
      res.statusCode = 307;
      res.setHeader('Location', `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/api/chat`);
      res.end();
    }).listen(0);
    await new Promise((r) => redirector.once('listening', r));
    const original = sqlite.prepare("SELECT value FROM app_config WHERE key = 'llm.base_url'").get() as { value: string };
    setConfig(sqlite, 'llm.base_url', `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`);
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 18, background: '#ffffff' }).png().toBuffer();
    const up = await post('editor', [{ name: 'redir.png', data: copy }]);
    await waitForReads();
    expect((await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data).toMatchObject({ readStatus: 'read', total: 25.7 });
    expect(elsewhereHits).toBe(0);
    setConfig(sqlite, 'llm.base_url', original.value);
    redirector.close(); elsewhere.close();
  });

  it('fills only what the built-in reader missed and leaves what it read alone', async () => {
    const picture = await textPicture(['CORNER MARKET', 'DATE 12/20/2026', 'SOAP BAR 4.00']);
    replies = [
      () => ({ status: 200, content: JSON.stringify({ storeName: 'WRONG STORE', total: 4.3, tax: 0.3, items: [{ description: 'Model soap', amount: 4 }] }) }),
      () => ({ status: 200, content: '{"results":[]}' }),
    ];
    const up = await post('editor', [{ name: 'partial.png', data: picture }]);
    await waitForReads();
    const r = (await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data;
    expect(r).toMatchObject({ readStatus: 'read', reader: 'ollama', purchaseDate: '2026-12-20', total: 4.3, tax: 0.3 });
    expect(r.storeName).not.toBe('WRONG STORE');
    expect(r.fields.total.source).toBe('ai');
    expect(r.fields.purchaseDate.source).toBe('builtin');
    expect(r.items.map((i: Detail['items'][number]) => i.description)).toEqual(expect.arrayContaining([expect.stringMatching(/SOAP/i)]));
  });

  it('does nothing extra when the model is unset', async () => {
    await call('admin', 'PUT', '/api/receipts/reader', { visionModel: null });
    const before = asked.length;
    const copy = await sharp(fixture('target-clean.png')).extend({ bottom: 15, background: '#ffffff' }).png().toBuffer();
    await post('editor', [{ name: 't3.png', data: copy }]);
    await waitForReads();
    expect(asked.length).toBe(before);
  });
});

/** A picture of printed text, large enough for the built-in reader. */
async function textPicture(lines: string[], width = 1100): Promise<Buffer> {
  const text = lines.map((l, i) => `<text x="40" y="${90 + i * 80}" font-family="Courier New, monospace" font-size="52" font-weight="bold">${l}</text>`).join('');
  return sharp(Buffer.from(`<svg width="${width}" height="${150 + lines.length * 80}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/>${text}</svg>`)).png().toBuffer();
}

describe('pages and what was read from them', () => {
  const detailOf = async (id: number) => (await call('viewer', 'GET', `/api/receipts/${id}`)).body.data;

  it('forgets what was read from a removed page, keeps what a person typed, and reads the remaining pages again', async () => {
    const first = await sharp(fixture('target-clean.png')).extend({ top: 21, background: '#ffffff' }).png().toBuffer();
    const second = await textPicture(['PAGE TWO', 'NOTHING HERE']);
    const up = await post('editor', [{ name: 'p1.png', data: first }, { name: 'p2.png', data: second }], '/api/receipts', { combine: 'true' });
    expect(up.body.data.receipts).toHaveLength(1);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    expect(await detailOf(id)).toMatchObject({ readStatus: 'read', total: 25.7, cardLastFour: '7733' });
    await call('editor', 'PATCH', `/api/receipts/${id}`, { storeName: 'Typed Name' });

    const firstPage = (await detailOf(id)).files[0].id;
    sqlite.prepare('UPDATE receipt_files SET page = page + 10 WHERE id = ?').run(firstPage); // the Target picture is now the second page
    const removed = await call('editor', 'DELETE', `/api/receipts/${id}/files/${firstPage}`);
    expect(removed.status).toBe(200);
    // At once: the removed page's total, card and items are gone, the typed name stays, a fresh read is queued.
    expect(removed.body.data).toMatchObject({ total: null, cardLastFour: null, storeName: 'Typed Name', items: [] });
    expect(['queued', 'reading']).toContain(removed.body.data.readStatus);
    await waitForReads();
    expect(await detailOf(id)).toMatchObject({ readStatus: 'unreadable', total: null, cardLastFour: null, storeName: 'Typed Name' });
  });

  it('does not publish a read of pictures that changed while it ran', async () => {
    const { readReceipt } = await import('../src/services/receiptReader.js');
    const one = await sharp(fixture('target-clean.png')).extend({ top: 22, background: '#ffffff' }).png().toBuffer();
    const two = await sharp(fixture('target-clean.png')).extend({ top: 23, background: '#ffffff' }).png().toBuffer();
    const up = await post('editor', [{ name: 'a.png', data: one }, { name: 'b.png', data: two }], '/api/receipts', { combine: 'true' });
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    const pageB = (await detailOf(id)).files[1].id;

    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = async () => { await gate; return 'TARGET\nTOTAL 99.99'; };
    const reading = readReceipt(sqlite, id, { ocr: slow });
    await vi.waitFor(() => expect(sqlite.prepare('SELECT read_status FROM receipts WHERE id = ?').get(id)).toEqual({ read_status: 'reading' }));
    await call('editor', 'DELETE', `/api/receipts/${id}/files/${pageB}`); // pages change mid-read
    release();
    await reading;
    const mid = await detailOf(id);
    expect(mid.total).not.toBe(99.99);
    await waitForReads();
    expect(await detailOf(id)).toMatchObject({ readStatus: 'read', total: 25.7 });
  });

  it('keeps a list a person emptied on purpose empty through a reread', async () => {
    const copy = await sharp(fixture('target-clean.png')).extend({ top: 24, background: '#ffffff' }).png().toBuffer();
    const up = await post('editor', [{ name: 'e.png', data: copy }]);
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    expect((await detailOf(id)).items).toHaveLength(4);
    await call('editor', 'PATCH', `/api/receipts/${id}`, { items: [] });
    await call('editor', 'POST', `/api/receipts/${id}/reread`);
    await waitForReads();
    expect(await detailOf(id)).toMatchObject({ items: [], total: 25.7 });
  });

  it('gives up on a page that never finishes and still reads the next receipt', async () => {
    const { readReceipt } = await import('../src/services/receiptReader.js');
    const stuck = await post('editor', [{ name: 's.png', data: await textPicture(['STUCK ONE']) }]);
    await waitForReads();
    const stuckId = stuck.body.data.receipts[0].id;
    await readReceipt(sqlite, stuckId, { ocr: () => new Promise<string>(() => undefined), pageTimeoutMs: 50 });
    expect(await detailOf(stuckId)).toMatchObject({ readStatus: 'unreadable', total: null });

    const next = await post('editor', [{ name: 'n.png', data: await sharp(fixture('target-clean.png')).extend({ top: 25, background: '#ffffff' }).png().toBuffer() }]);
    await waitForReads();
    expect(await detailOf(next.body.data.receipts[0].id)).toMatchObject({ readStatus: 'read', total: 25.7 });
  });

  it('lets only the uploader, or someone who can delete transactions, remove a picture from a receipt', async () => {
    const up = await post('editor', [{ name: 'q1.jpg', data: await photoWithGps(321) }, { name: 'q2.jpg', data: await photoWithGps(322) }], '/api/receipts', { combine: 'true' });
    const id = up.body.data.receipts[0].id;
    await waitForReads();
    const [a, b] = (await detailOf(id)).files;
    const other = await call('editor2', 'DELETE', `/api/receipts/${id}/files/${a.id}`);
    expect(other.status).toBe(403);
    expect(other.body.requiredPermission).toBe('transactions.delete');
    expect((await detailOf(id)).files).toHaveLength(2);
    // Delete transactions alone is enough: no Edit permission is asked for on this route.
    expect((await call('delOnly', 'DELETE', `/api/receipts/${id}/files/${a.id}`)).status).toBe(200);
    expect((await call('editor', 'DELETE', `/api/receipts/${id}/files/${b.id}`)).status).toBe(409); // the last picture stays

    // An uploader whose Edit permission was taken away can still remove their own picture.
    const own = await post('editor', [{ name: 'o1.jpg', data: await photoWithGps(323) }, { name: 'o2.jpg', data: await photoWithGps(324) }], '/api/receipts', { combine: 'true' });
    const ownId = own.body.data.receipts[0].id;
    sqlite.prepare('UPDATE receipts SET uploaded_by = ? WHERE id = ?').run(users.viewer, ownId);
    const [first] = (await detailOf(ownId)).files;
    expect((await call('viewer', 'DELETE', `/api/receipts/${ownId}/files/${first.id}`)).status).toBe(200);
    await waitForReads();
  });

  it('does not keep the raw text it read', async () => {
    const columns = (sqlite.prepare('PRAGMA table_info(receipts)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain('ocr_text');
  });
});

describe('uploads that go wrong part-way', () => {
  it('keeps the good files of a batch, refuses the bad one, and says which was which', async () => {
    const good = await photoWithGps(301);
    const res = await post('editor', [
      { name: 'good.jpg', data: good },
      { name: 'notes.txt', data: Buffer.from('just some words, not a picture') },
      { name: 'good2.jpg', data: await photoWithGps(302) },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.data.refused.map((r) => [r.name, r.code])).toEqual([['notes.txt', 'unsupported']]);
    expect((res.body.data as unknown as { accepted: { name: string }[] }).accepted.map((a) => a.name)).toEqual(['good.jpg', 'good2.jpg']);
    for (const r of res.body.data.receipts) expect(['queued', 'reading', 'unreadable']).toContain(r.readStatus);
    await waitForReads();
  });

  it('removes a file whose reduced copy could not be written, and keeps going', async () => {
    const { fingerprint } = await import('../src/services/receiptFiles.js');
    const bad = await photoWithGps(311);
    const sha = fingerprint(bad);
    const blocked = path.join(receiptsRoot(), sha.slice(0, 2), `${sha}.preview.jpg`);
    fs.mkdirSync(blocked, { recursive: true }); // a folder where the reduced copy belongs
    const res = await post('editor', [{ name: 'bad.jpg', data: bad }, { name: 'ok.jpg', data: await photoWithGps(312) }]);
    expect(res.status).toBe(201);
    expect(res.body.data.refused.map((r) => [r.name, r.code])).toEqual([['bad.jpg', 'failed']]);
    expect(res.body.data.receipts).toHaveLength(1);
    expect(fs.existsSync(path.join(receiptsRoot(), sha.slice(0, 2), `${sha}.jpg`))).toBe(false);
    expect(sqlite.prepare('SELECT 1 FROM receipt_files WHERE sha256 = ?').get(sha)).toBeUndefined();
    fs.rmSync(blocked, { recursive: true });
    await waitForReads();
  });
});

describe('upload limits and file checks', () => {
  it('turns away a request that states more than the whole-request limit before reading any of it', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(base + '/api/receipts', {
        method: 'POST', headers: { Authorization: `Bearer ${tokens.editor}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': String(200 * 1024 * 1024) },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(413);
  });

  it('refuses a HEIC whose decoder-reported size is over the limit, before unpacking its pixels', async () => {
    // A real 10001 x 10001 HEIC (one pixel row over 100 million pixels in all), a few KB because it is blank.
    const res = await post('editor', [{ name: 'huge.heic', data: fixture('huge-dimensions.heic') }]);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/too large/);
  });

  it('refuses bytes that only start like a PDF, and still takes a real text PDF and one with no text layer', async () => {
    const fake = await post('editor', [{ name: 'fake.pdf', data: Buffer.from('%PDF-1.4\nthis is not a document at all') }]);
    expect(fake.status).toBe(422);
    expect(fake.body.refused[0]).toMatchObject({ code: 'unreadable' });
    const real = await post('editor', [{ name: 'real.pdf', data: textPdf(['SHOP', 'TOTAL 3.21']) }]);
    expect(real.status).toBe(201);
    // A scan has pages but no text: it is kept, and the built-in reader says it found nothing.
    const scanned = await post('editor', [{ name: 'scan.pdf', data: textPdf([]) }]);
    expect(scanned.status).toBe(201);
    await waitForReads();
    expect((await call('viewer', 'GET', `/api/receipts/${scanned.body.data.receipts[0].id}`)).body.data).toMatchObject({ readStatus: 'unreadable', total: null });
  });
});

describe('stored files that are not ordinary files, and removals that fail', () => {
  const stored = (sha: string, ext: string) => path.join(receiptsRoot(), sha.slice(0, 2), `${sha}.${ext}`);

  it('treats a link where a picture should be as a missing picture, for serving and for reading', async () => {
    const up = await post('editor', [{ name: 'link.jpg', data: await photoWithGps(341) }]);
    await waitForReads();
    const r = up.body.data.receipts[0];
    const sha = (sqlite.prepare('SELECT sha256 FROM receipt_files WHERE id = ?').get(r.files[0].id) as { sha256: string }).sha256;
    const original = stored(sha, 'jpg');
    const outside = path.join(scratch, 'outside.jpg');
    fs.copyFileSync(original, outside);
    fs.rmSync(original);
    fs.symlinkSync(outside, original);
    const pic = await call('viewer', 'GET', `/api/receipts/${r.id}/files/${r.files[0].id}`);
    expect(pic.status).toBe(404);
    expect(pic.body.error).toBe('Picture missing');
    expect((await call('viewer', 'GET', `/api/receipts/${r.id}`)).body.data.files[0].missing).toBe(true);
  });

  it('keeps the receipt, and says so, when its picture file cannot be removed', async () => {
    const up = await post('editor', [{ name: 'stuck.jpg', data: await photoWithGps(342) }]);
    await waitForReads();
    const r = up.body.data.receipts[0];
    const sha = (sqlite.prepare('SELECT sha256 FROM receipt_files WHERE id = ?').get(r.files[0].id) as { sha256: string }).sha256;
    const original = stored(sha, 'jpg');
    fs.rmSync(original);
    fs.mkdirSync(original); // unlink fails on a folder, with an error other than "already gone"
    const res = await call('editor', 'DELETE', `/api/receipts/${r.id}`);
    expect(res.status).toBe(500);
    expect((await call('viewer', 'GET', `/api/receipts/${r.id}`)).status).toBe(200);
    fs.rmSync(original, { recursive: true });
    expect((await call('editor', 'DELETE', `/api/receipts/${r.id}`)).status).toBe(200); // and a retry then succeeds
  });
});

describe('upload slots', () => {
  it('turns away a fourth upload while three are in progress, and frees a slot when one is dropped', async () => {
    const open = (): Promise<http.ClientRequest> => new Promise((resolve) => {
      const req = http.request(base + '/api/receipts', {
        method: 'POST', agent: false, headers: { Authorization: `Bearer ${tokens.editor}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '100000' },
      });
      req.on('error', () => undefined);
      req.write('--x\r\n'); // the body never completes
      setTimeout(() => resolve(req), 50);
    });
    const held = [await open(), await open(), await open()];
    const status = (): Promise<number> => new Promise((resolve) => {
      const req = http.request(base + '/api/receipts', {
        method: 'POST', agent: false, headers: { Authorization: `Bearer ${tokens.editor}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '10' },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', () => resolve(0));
      req.end('0123456789');
    });
    await vi.waitFor(async () => expect(await status()).toBe(429)); // once all three have arrived
    held[0].destroy();
    await vi.waitFor(async () => expect(await status()).not.toBe(429));
    for (const req of held) req.destroy();
  });
});

describe('what a disconnected phone leaves behind', () => {
  const sendWhole = (data: Buffer, name: string, url = '/api/receipts'): Promise<http.ClientRequest> => new Promise((resolve) => {
    const boundary = 'xyz';
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: image/jpeg\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const req = http.request(base + url, {
      method: 'POST', agent: false,
      headers: { Authorization: `Bearer ${tokens.editor}`, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(head.length + data.length + tail.length) },
    });
    req.on('error', () => undefined);
    req.end(Buffer.concat([head, data, tail]), () => resolve(req));
  });
  const fileCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_files').get() as { n: number }).n;

  it.each([['new receipts', false], ['added pages', true]])('keeps its slots while the files of %s are being prepared, finishes the work, and then frees the slots', async (_name, addPages) => {
    const target = addPages ? (await post('editor', [{ name: 'base.jpg', data: await photoWithGps(520) }])).body.data.receipts[0].id : null;
    const url = target ? `/api/receipts/${target}/files` : '/api/receipts';
    const before = fileCount();
    let release!: () => void;
    prep.hold = new Promise<void>((r) => { release = r; });
    prep.started = 0;
    try {
      const seed = addPages ? 530 : 501;
      const sent = [await sendWhole(await photoWithGps(seed), 'a.jpg', url), await sendWhole(await photoWithGps(seed + 1), 'b.jpg', url), await sendWhole(await photoWithGps(seed + 2), 'c.jpg', url)];
      await vi.waitFor(() => expect(prep.started).toBe(3)); // all three are being prepared
      for (const req of sent) req.destroy(); // the phones go away mid-work
      const during = await post('editor', [{ name: 'd.jpg', data: await photoWithGps(seed + 3) }]);
      expect(during.status).toBe(429);
    } finally {
      release();
      prep.hold = null;
    }
    await vi.waitFor(() => expect(fileCount()).toBe(before + 3));
    const after = await post('editor', [{ name: 'e.jpg', data: await photoWithGps(addPages ? 540 : 505) }]);
    expect(after.status).toBe(201);
  });

  it('takes the advertised ten pictures with the combine field, and refuses an eleventh or an extra field', async () => {
    const ten = await Promise.all(Array.from({ length: 10 }, (_, i) => photoWithGps(560 + i)));
    const ok = await post('editor', ten.map((data, i) => ({ name: `t${i}.jpg`, data })), '/api/receipts', { combine: '1' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.receipts).toHaveLength(1);
    expect(ok.body.data.receipts[0].files).toHaveLength(10);
    const eleven = await post('editor', [...ten, await photoWithGps(571)].map((data, i) => ({ name: `u${i}.jpg`, data })), '/api/receipts', { combine: '1' });
    expect(eleven.status).toBeGreaterThanOrEqual(400);
    expect(eleven.status).toBeLessThan(500);
  });

  it('takes a large phone photo next to ordinary ones in the same upload', async () => {
    // 12 megapixels of smooth gradient: a real decode and resize, but nothing for the reader to chew on for minutes.
    const gradient = Buffer.alloc(1000 * 750 * 3);
    for (let i = 0; i < gradient.length; i++) gradient[i] = (i / 3 | 0) % 1000 / 4;
    const large = await sharp(gradient, { raw: { width: 1000, height: 750, channels: 3 } }).resize(4000, 3000).jpeg({ quality: 90 }).toBuffer();
    const res = await post('editor', [{ name: 'big.jpg', data: large }, { name: 'n1.jpg', data: await photoWithGps(581) }, { name: 'n2.jpg', data: await photoWithGps(582) }]);
    expect(res.status).toBe(201);
    expect((res.body.data as unknown as { accepted: unknown[] }).accepted).toHaveLength(3);
  });

  it('refuses extra form fields instead of buffering them', async () => {
    const res = await post('editor', [{ name: 'x.jpg', data: await photoWithGps(506) }], '/api/receipts', { combine: '1', note: 'x', other: 'y' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe('a removal that fails part-way', () => {
  it('puts back every picture of a receipt when one of its pages cannot be removed', async () => {
    const up = await post('editor', [{ name: 'p1.jpg', data: await photoWithGps(511) }, { name: 'p2.jpg', data: await photoWithGps(512) }], '/api/receipts', { combine: '1' });
    await waitForReads();
    const r = up.body.data.receipts[0];
    const shas = (sqlite.prepare('SELECT sha256 FROM receipt_files WHERE receipt_id = ? ORDER BY page').all(r.id) as { sha256: string }[]).map((f) => f.sha256);
    const second = path.join(receiptsRoot(), shas[1].slice(0, 2), `${shas[1]}.jpg`);
    fs.rmSync(second);
    fs.mkdirSync(second);
    expect((await call('editor', 'DELETE', `/api/receipts/${r.id}`)).status).toBe(500);
    const first = await call('viewer', 'GET', `/api/receipts/${r.id}/files/${r.files[0].id}`);
    expect(first.status).toBe(200); // the first page was not left deleted
    expect(fs.readdirSync(path.join(receiptsRoot(), shas[0].slice(0, 2))).filter((n) => n.includes('removing'))).toEqual([]);
    fs.rmSync(second, { recursive: true });
    expect((await call('editor', 'DELETE', `/api/receipts/${r.id}`)).status).toBe(200);
  });

  it('puts the pictures back when the database refuses the deletion', async () => {
    const up = await post('editor', [{ name: 'q.jpg', data: await photoWithGps(513) }]);
    await waitForReads();
    const r = up.body.data.receipts[0];
    sqlite.exec("CREATE TRIGGER block_receipt_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    try {
      expect((await call('editor', 'DELETE', `/api/receipts/${r.id}`)).status).toBe(500);
      expect((await call('viewer', 'GET', `/api/receipts/${r.id}/files/${r.files[0].id}`)).status).toBe(200);
    } finally { sqlite.exec('DROP TRIGGER block_receipt_delete'); }
    expect((await call('editor', 'DELETE', `/api/receipts/${r.id}`)).status).toBe(200);
  });
});

describe('a PDF that is only a picture', () => {
  it('is accepted, and the built-in reader reports it found no total rather than inventing one', async () => {
    const data = fs.readFileSync(path.join(__dirname, 'fixtures/receipts/image-only.pdf'));
    const up = await post('editor', [{ name: 'scan.pdf', data }]);
    expect(up.status).toBe(201);
    await waitForReads();
    expect((await call('viewer', 'GET', `/api/receipts/${up.body.data.receipts[0].id}`)).body.data).toMatchObject({ readStatus: 'unreadable', total: null });
  });
});
